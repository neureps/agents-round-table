// 프로젝트 대화의 보내기·대기열·배수·불확실 닫기와 총괄·실행에게 주는 요청문.
import { requestedModel } from '../../agents/model-evidence.js';
import { maskSecrets } from '../../core/diagnostics.js';
import { check, uuid, text, id, hash } from '../../core/util.js';
import { chatSessionBinding } from './binding.js';
import { wake } from '../quiet/run-policy.js';
import { isManagedCli, isSupportedProvider, canTakeReadOnlyRoles } from '../../agents/providers/index.js';
import { READ_ONLY_UNSUPPORTED } from '../../agents/providers/antigravity.js';
import { buildChatContext, recordsDirOf } from './context.js';
import { chatToolVerdict, chatToolInput } from './read-scope.js';
import { parseChatReply, unreadChatReply } from './actions.js';
import { actorFrom } from '../../core/actor.js';
import { sendReadOnly, runlessBase } from '../delivery/pipeline.js';
import { isChatResendable, isChatTargetChanged, REASON } from '../../core/reason-codes.js';
import { m, setMsg } from '../../../public/i18n/index.js';
import { projectText, storedText } from '../../core/reply-language.js';

// 묶음이 어긋난 조건의 이름(chat/binding.js)은 다시 보낼지 판정하는 값이라 글자를 바꾸지 않는다. 화면에 보이는 문장에만 키를 붙인다.
const CONDITIONS = {
  '전달에 적힌 묶음이 전달 자신과 맞는가': () => m('srvcards.chat.cond.delivery'),
  '프로젝트가 멈추지 않았다(총괄과의 대화는 멈춘 프로젝트에서도 한다)': () => m('srvcards.chat.cond.notStopped'),
  '역할을 바꾸거나 접수 총괄을 다시 묶는 중이 아니다': () => m('srvcards.chat.cond.noRebind'),
  '중지 세대가 같다': () => m('srvcards.chat.cond.stopGeneration'),
  '같은 세션·등록 세대다': () => m('srvcards.chat.cond.sameSession'),
  '앱 스레드(nativeId)가 같다': () => m('srvcards.chat.cond.sameThread'),
  '세션 설정(모드·공급자·모델·추론 강도 등)이 같다': () => m('srvcards.chat.cond.sameSettings'),
  '역할 구성이 같다': () => m('srvcards.chat.cond.sameRoles'),
  '관리 CLI 세션이다(앱 연결이 아니다)': () => m('srvcards.chat.cond.managedCli'),
  '열린 목표(없으면 없음)와 버전이 같다': () => m('srvcards.chat.cond.sameGoal'),
  '대상 에이전트를 찾을 수 없다': () => m('srvcards.chat.cond.noAgent'),
  '전달이 이미 끝났거나 중단됐다': () => m('srvcards.chat.cond.finished')
};
const conditionMsg = name => CONDITIONS[name]?.() ?? String(name);

export function buildProjectChatPrompt({ project, run, targetRole, message }) {
  const say = (korean, english) => projectText(project, korean, english), stored = (row, field) => storedText(project, row, field);
  const parts = [say('[Agent Roundtable · 프로젝트 사용자 실시간 대화]', '[Agent Roundtable · Live project chat with the user]')];
  parts.push(`${say('프로젝트', 'Project')}: ${project.name || project.id}`);
  if (project.intake?.spec?.outcome) parts.push(`${say('요구사항 사양', 'Requirement specification')}: ${project.intake.spec.outcome}`);
  if (run) {
    parts.push(`${say('현재 활성 목표', 'Current active goal')}: ${run.goal}`);
    parts.push(`${say('목표 상태', 'Goal status')}: ${run.status} (${stored(run, 'reason') || say('진행 중', 'in progress')})`);
    const criteriaSummary = (run.criteria || []).map(c => {
      const lastEv = c.evidence?.at(-1);
      return `- ${stored(c, 'label') || c.id} (${c.type}): ${c.status}${lastEv ? ` [${say('근거', 'Evidence')}: ${lastEv.passed ? say('통과', 'passed') : say('실패', 'failed')} - ${stored(lastEv, 'detail')?.slice(0, 200) || ''}]` : ''}`;
    }).join('\n');
    if (criteriaSummary) parts.push(`${say('조건 및 검증 근거', 'Conditions and verification evidence')}:\n${criteriaSummary}`);
  } else {
    parts.push(say('현재 진행 중인 목표는 없습니다.', 'No goal is in progress.'));
  }
  parts.push(`\n${say('[사용자 메시지]', '[User message]')}\n${message}`);
  if (targetRole === 'coordinator') {
    parts.push(say('\n[총괄 안내]\n사용자와 실시간으로 대화하고 있습니다. 현재 프로젝트 및 목표 진행 상황을 바탕으로 한국어로 명확하고 친절하게 답변하세요. 이 대화는 읽기 전용으로 진행되며 파일 수정이나 목표 완료 판정을 변경하지 않습니다.',
      '\n[Coordinator guide]\nYou are talking with the user live. Answer clearly and kindly in English, based on the current state of the project and goal. This chat is read-only and does not edit files or change the completion judgement of a goal.'));
  } else {
    parts.push(say('\n[실행 안내]\n사용자와 실시간으로 대화하고 있습니다. 진행 중인 작업 맥락에서 한국어로 명확히 답변하세요.',
      '\n[Worker guide]\nYou are talking with the user live. Answer clearly in English, in the context of the work in progress.'));
  }
  return parts.join('\n');
}

export const chatSend = {
  // 대화 전용 총괄의 스트림 항목 하나를 본다: 읽기 도구가 아니거나 허용 범위 밖·비밀 경로면 대화를 중단하고 기록한다(C4). 중단한 판정 {tool, why}를 돌려준다.
  chatStreamCheck(delivery, controller, entry) {
    if (delivery.targetRole !== 'coordinator' || !entry || entry.type !== 'tool') return null;
    const project = this.store.get('projects', delivery.projectId), session = this.store.get('sessions', delivery.sessionId);
    if (!project || !session?.chatFor) return null;
    const scope = this.chatReadScope(project, session), tool = String(entry.tool || '');
    const verdict = chatToolVerdict({ tool, input: chatToolInput(entry), cwd: scope.cwd, readRoots: scope.readRoots });
    if (verdict.allow) return null;
    this.recordStream(delivery.id, { type: 'supervisor', subtype: 'chat_tool_denied', summary: m('srvcards.stream.chatDenied'), text: `${tool.slice(0, 40)}: ${verdict.why}` });
    this.store.event('chat.tool_denied', { projectId: delivery.projectId, deliveryId: delivery.id, tool: tool.slice(0, 80), why: verdict.why.slice(0, 200) }, this.now());
    controller.abort();
    return { tool, why: verdict.why, whyMsg: verdict.whyMsg };
  },

  // 메시지 전송 및 동급 대기열 등록 (0ms 지연 스트림 기록 및 유휴 여부에 따른 즉시 실행/대기열 유지)
  async sendProjectChat(projectId, input = {}, options = {}) {
    check(!this.draining, m('srvcards.draining'), 409);
    check(uuid(input.requestId), m('srvcards.chat.requestId'));
    const metaKey = `project-chat:${input.requestId}`, targetRole = input.targetRole || 'coordinator';
    const message = text(input.text, '메시지', 8000), requestHash = hash(JSON.stringify([projectId,targetRole,message]));
    const previous = this.store.get('meta', metaKey);
    if (previous) {
      check(previous.requestHash === requestHash && previous.projectId === projectId, m('srvcards.chat.sameRequest'), 409);
      return previous.response;
    }
    if (targetRole === 'coordinator') await this.ensureChatSession(projectId);      // 대화 전용 세션(없으면 만든다, C4)
    const { project, activeRun, sessionId, session } = this.resolveProjectChatTarget(projectId, targetRole, { revive: true });      // 결함 63: 재시작 표식만 있는 세션은 보낼 때 되살린다
    check(isManagedCli(session)
      && isSupportedProvider(session.provider), m('srvcards.chat.noChat'), 409);
    check(canTakeReadOnlyRoles(session.provider), READ_ONLY_UNSUPPORTED, 409);      // 대화는 읽기 전용 전달이다
    check(['prepared','idle','working'].includes(session.state), m('srvcards.chat.checkAgent'), 409);
    check((targetRole === 'coordinator' || (!project.paused && !project.autopilot?.stopped)) && !this.roleChangeBusy(projectId) && !this.intakeRebinding?.has(projectId),
      m('srvcards.chat.busyProject'), 409);      // 총괄과의 대화는 멈춘 프로젝트에서도 한다(C4)
    const pending = this.store.where('deliveries','projectId',projectId).filter(d => d.kind === 'user_chat'
      && ['queued','claimed','running','uncertain','waiting_for_binding'].includes(d.status));
    check(pending.length < 5, m('srvcards.chat.tooMany'), 409);
    const delivery = { ...runlessBase(this,{id:id(),projectId,sessionId,session,kind:'user_chat',status:'queued'}),targetRole,
      binding:{projectId,runId:activeRun?.id ?? null,runVersion:activeRun?.version ?? null,sessionId,instance:session.instance,
        nativeId:session.nativeId || null,stopGeneration:project.stopGeneration || 0,targetRole,sessionFingerprint:chatSessionBinding(session),
        roleFingerprint:this.chatRoleFingerprint(project,targetRole)}, roleSnapshot:{role:targetRole,name:session.name || '',provider:session.provider},
      userText:message.slice(0, 2000),actor:{role:'user',channel:actorFrom(options).channel},
      body:targetRole === 'coordinator' ? buildChatContext(this, { project, run: activeRun, message, recordsDir: recordsDirOf(this, projectId) }).text : buildProjectChatPrompt({ project,run:activeRun,targetRole,message }) };
    const response = {deliveryId:delivery.id,status:'queued',queued:true,targetRole,sessionId};
    this.store.transaction(() => { this.store.put('deliveries',delivery); this.store.put('meta',{id:metaKey,projectId,requestHash,response,createdAt:this.now()});
      this.store.event('delivery.queued',{deliveryId:delivery.id,runId:null,projectId,kind:'user_chat'},this.now()); });
    this.recordStream(delivery.id,{type:'user',text:message,targetRole});
    wake(this, projectId, 'chat');      // 쉬는 방해금지는 사용자 메시지로 깨어난다(Q2-5). 전달을 먼저 저장한 뒤에 깨운다(결함 50: 깨움이 먼저 일어나고 전달 생성이 실패하면 흔적 없이 사라졌다)
    this.drainProjectChatQueue();
    const current = this.store.get('deliveries',delivery.id);
    const accepted={...response,status:current.status,queued:current.status === 'queued'};
    const saved=this.store.get('meta',metaKey);saved.response=accepted;this.store.put('meta',saved);return accepted;
  },
  // 보내지 못한 대화를 지금의 대상으로 한 번만 다시 대기열에 넣는다. 새 대상을 찾지 못하면 false(그대로 보내지 못함으로 끝난다).
  chatAutoResend(deliveryId) {
    const delivery = this.store.get('deliveries', deliveryId);
    if (!delivery || delivery.autoResent) return false;
    // 사용자의 중지·일시정지·역할 바꾸기·목표 변화로 어긋난 것은 다시 보내지 않는다. 연결·설정이 새로워졌을 뿐인 어긋남만 대상이다.
    const failure = this.chatBindingFailure(delivery);
    if (!failure || !isChatResendable(failure)) return false;
    let target;try { target = this.resolveProjectChatTarget(delivery.projectId, delivery.targetRole, { revive: true }); } catch { return false; }
    const { project, activeRun, sessionId, session } = target;
    if (!isManagedCli(session) || !isSupportedProvider(session.provider)) return false;
    Object.assign(delivery, { status: 'queued', autoResent: true, reason: null, sessionId, instance: session.instance, startedAt: null,
      binding: { projectId: project.id, runId: activeRun?.id ?? null, runVersion: activeRun?.version ?? null, sessionId, instance: session.instance, nativeId: session.nativeId || null,
        stopGeneration: project.stopGeneration || 0, targetRole: delivery.targetRole, sessionFingerprint: chatSessionBinding(session), roleFingerprint: this.chatRoleFingerprint(project, delivery.targetRole) },
      roleSnapshot: { role: delivery.targetRole, name: session.name || '', provider: session.provider } });
    this.store.put('deliveries', delivery);
    this.store.event('delivery.queued', { deliveryId, runId: null, projectId: delivery.projectId, kind: 'user_chat' }, this.now());
    this.drainProjectChatQueue();
    return true;
  },
  async dispatchProjectChat(deliveryId) {
    const delivery=this.store.get('deliveries',deliveryId);
    if (!delivery || delivery.kind !== 'user_chat' || delivery.status !== 'queued' || this.closed || this.draining) return;
    if (!this.chatBindingCurrent(delivery)) {
      if (this.chatAutoResend(deliveryId)) return;      // 대상이 바뀌었으면 지금 대상으로 한 번 자동으로 다시 맞춰 보낸다
      delivery.status='held';setMsg(delivery,'reason',m('srvcards.chat.heldTarget',conditionMsg(this.chatBindingFailure(delivery))));this.store.put('deliveries',delivery);
      this.store.event('delivery.held',{projectId:delivery.projectId,deliveryId},this.now());return;
    }
    const session=this.store.get('sessions',delivery.sessionId);
    if (this.running.has(session.id) || this.intakeLeadClaims?.has(session.id) || this.chatSessionPreparing(session.id)
      || this.store.where('deliveries','sessionId',session.id).some(d=>d.id!==delivery.id && (['claimed','running','uncertain','waiting_for_binding'].includes(d.status) || (d.kind !== 'user_chat' && d.status === 'queued')))) return;
    const controller=new AbortController(),job={controller,promise:null,runId:null,sessionId:session.id,deliveryId,kind:'user_chat',projectId:delivery.projectId};
    // Claim synchronously before provider authentication or any other await.
    this.running.set(session.id,job);
    delivery.status='running';delivery.startedAt=this.now();delivery.requestedModel=requestedModel(session);
    this.store.put('deliveries',delivery);this.store.event('delivery.started',{deliveryId,projectId:delivery.projectId,runId:null,kind:'user_chat'},this.now());
    const beforeDispatch=()=>{ const current=this.store.get('deliveries',deliveryId);
      check(!controller.signal.aborted && !this.draining && this.running.get(session.id)===job && current?.status==='running'
        && this.chatBindingCurrent(current),m('srvcards.chat.notSentTarget',conditionMsg(this.chatBindingFailure(current) ?? '전달이 이미 끝났거나 중단됐다')),409); };
    let outcome,denied=null;
    try {
      beforeDispatch();
      const scope=this.chatReadScope(this.store.get('projects',delivery.projectId),session);
      const sent=sendReadOnly(this,session,delivery,{signal:controller.signal,timeoutMs:120000,beforeDispatch,readDirs:scope.readRoots,
        onEvent:event=>{if(event.kind==='stream'){this.recordStream(deliveryId,event.entry);denied ||= this.chatStreamCheck(delivery,controller,event.entry);}
          if(event.kind==='identity' && this.running.get(session.id)===job && this.chatBindingCurrent(this.store.get('deliveries',deliveryId))) this.intakeBind(session.id,event.nativeId);}});
      job.promise=sent.catch(()=>{});outcome=await sent;
      if(outcome?.nativeId && this.running.get(session.id)===job && this.chatBindingCurrent(this.store.get('deliveries',deliveryId))) this.intakeBind(session.id,outcome.nativeId);
    } catch(error) { outcome={status:error.status===409?'not_sent':'uncertain',reason:error.message,...(error.msg?{reasonMsg:error.msg}:{})}; }
    finally { if(this.running.get(session.id)===job)this.running.delete(session.id); }
    if(!this.store.get('deliveries',deliveryId))return;
    if(denied)outcome=setMsg({status:'not_sent'},'reason',m('srvcards.chat.stopped',denied.whyMsg || denied.why));      // 허용되지 않은 도구 요청(C4)
    if (outcome?.status==='not_sent' && isChatTargetChanged(outcome.reason) && this.chatAutoResend(deliveryId)) return;      // 대상이 바뀐 것으로 보내지 못했으면 지금 대상으로 한 번 자동으로 다시 보낸다(방해금지 중에는 사용자가 다시 보내기를 누르지 못한다)
    const status=outcome?.status==='succeeded'?'succeeded':outcome?.status==='not_sent'?'not_sent':'uncertain';
    let shown=outcome?.result,actions=[],unread=false;
    if(status==='succeeded' && delivery.targetRole==='coordinator'){const parsed=parseChatReply(outcome?.result);shown=parsed.reply;actions=parsed.actions;      // 총괄의 지시(C5)
      unread=unreadChatReply(outcome?.result);}
    this.oneShotClose(delivery,{status,result:status==='succeeded'?maskSecrets(String(shown || '')).slice(0,16000)||null:null,
      reason:status==='succeeded'?null:(outcome?.reason || '대화 전달 결과를 확인하세요.'),...(status==='succeeded'?{}:outcome?.reason?(outcome.reasonMsg?{reasonMsg:outcome.reasonMsg}:{}):{reasonMsg:m('srvcards.chat.checkResult')}),usage:outcome?.usage ?? null,finishedAt:this.now(),...(status==='succeeded' || !outcome?.diagnostic ? {} : {diagnostic:String(outcome.diagnostic).slice(0,1000)})},{result:outcome,drain:false});
    if(unread){      // 지시를 읽지 못했으면 말없이 지나가지 않는다: 대화에 표시하고 원문 앞부분을 기록에 남긴다
      this.store.update('deliveries',deliveryId,row=>{row.chatUnread={excerpt:maskSecrets(String(outcome.result||'')).slice(0,500)};});
      this.store.event('chat.reply_unread',{projectId:delivery.projectId,deliveryId},this.now());
    }
    this.store.event('delivery.finished',{deliveryId,projectId:delivery.projectId,runId:null,status},this.now());
    if(actions.length)await this.registerChatActions(this.store.get('deliveries',deliveryId),actions).catch(error=>this.store.event('chat.actions_failed',{projectId:delivery.projectId,deliveryId,message:String(error.message).slice(0,200)},this.now()));
    this.drainProjectChatQueue();
    const after = this.store.get('projects', delivery.projectId);
    if (after?.chatDeferred) {      // 이 대화 때문에 미뤄 둔 「남은 일 확인」을 대화가 끝난 뒤 다시 한다(쉬는 중이면 깨운다)
      delete after.chatDeferred;this.store.put('projects', after);wake(this, delivery.projectId, 'chat-done');
    }
    if (!this.running.has(session.id)
      && this.store.where('deliveries', 'sessionId', session.id).some(d => d.kind !== 'user_chat' && d.status === 'queued')) {
      await this.tick().catch(() => {});
    }
  },
  drainProjectChatQueue() {
    if(this.closed || this.draining)return;
    for(const d of this.store.where('deliveries','status','queued').filter(d=>d.kind==='user_chat').sort((a,b)=>(a.createdAt||0)-(b.createdAt||0)))
      if(!this.running.has(d.sessionId)) this.dispatchProjectChat(d.id).catch(()=>{});
  },
  closeProjectChatUncertain(projectId, deliveryId) {
    return this.store.transaction(()=>{
      const d=this.store.get('deliveries',deliveryId);check(d?.kind==='user_chat' && d.projectId===projectId,m('srvcards.chat.noRecord'),404);
      if(d.status==='abandoned' && d.uncertainConfirmedAt)return {deliveryId,status:'abandoned'};
      check(d.status==='uncertain' && !this.running.has(d.sessionId),m('srvcards.chat.stillRunning'),409);
      d.status='abandoned';d.uncertainConfirmedAt=this.now();this.store.put('deliveries',d);
      for(const row of this.store.all('meta').filter(x=>x.kind==='conversation-message' && x.projectId===projectId && x.deliveryId===deliveryId)) {
        check(row.status==='uncertain',m('srvcards.chat.stateChanged'),409);row.status='closed';row.confirmedAt=this.now();this.store.put('meta',row);
      }
      this.store.event('delivery.chat_confirmed',{projectId,deliveryId},this.now());return {deliveryId,status:'abandoned'};
    });
  },
};
