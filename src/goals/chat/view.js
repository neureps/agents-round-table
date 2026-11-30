// 프로젝트 대화 화면용 항목(역할별 보기, 접수 회신 요약, 구조화된 회신 읽기).
import { STREAM } from '../stream-log.js';
import { publicEntry } from '../../agents/providers/stream-entries.js';
import { maskSecrets, maskMessage } from '../../core/diagnostics.js';
import { check, text, id, hash, report } from '../../core/util.js';
import { parseIntakeReply } from '../intake.js';
import { isManagedCli, isSupportedProvider } from '../../agents/providers/index.js';
import { actorFrom } from '../../core/actor.js';
import { allow } from '../../core/permissions.js';
import { parseChatReply } from './actions.js';
import { relativeTo } from '../../../public/shared/tool-groups.js';
import { chatRunOf } from './binding.js';
import { m, isMsg } from '../../../public/i18n/index.js';

export const CHAT_ROLES = new Set(['coordinator', 'worker', 'reviewer']);

// 응답 본문에서 구조화된 JSON을 읽는다. 규칙은 report()와 같다: 본문 전체가 JSON이거나, 본문 어디든 라벨 없는/json 펜스가 정확히 1개일 때만
// (표준 요약 3줄 + ```json 블록 형식). 펜스가 둘 이상이면 모호하므로 읽지 않는다.
function structuredReply(text) {
  const value=String(text || '').trim();let parsed=null;
  try {parsed=JSON.parse(value);}
  catch {
    const fences=[...value.matchAll(/^```([^\r\n]*)\r?\n([\s\S]*?)^```[ \t]*$/gm)];
    if(fences.length!==1 || !['','json'].includes(fences[0][1].trim().toLowerCase()))return null;
    try {parsed=JSON.parse(fences[0][2]);} catch {return null;}
  }
  return parsed && !Array.isArray(parsed) && typeof parsed==='object'
    && (typeof parsed.verdict==='string' || typeof parsed.choice==='string' || Array.isArray(parsed.answers) || Array.isArray(parsed.items) || Array.isArray(parsed.criteria) || parsed.resultPacket && typeof parsed.resultPacket==='object' || parsed.decision && typeof parsed.decision==='object' || typeof parsed.done==='boolean' && typeof parsed.reason==='string') ? parsed : null;
}
// Historical one-round intake records have no accepted marker. Reconstruct only
// a complete, uniquely attributable result whose saved evidence still matches.
function historicalIntakeSummary(project,deliveries,d) {
  const intake=project.intake,source=intake?.sources?.outcome,questions=intake?.questions;
  if(d.kind!=='intake' || d.intakeAccepted || d.status!=='succeeded' || d.evaluated!==true || typeof d.result!=='string'
    || intake?.status!=='confirmed' || intake.round!==1 || !Array.isArray(questions)
    || (intake.attachments!==undefined && (!Array.isArray(intake.attachments) || intake.attachments.length>0))
    || deliveries.filter(x=>x.kind==='intake' && x.projectId===project.id).length!==1
    || !intake.lead?.sessionId || d.sessionId!==intake.lead.sessionId || source?.kind!=='quote' || source.attachment!==undefined
    || !source.quote || !intake.spec?.outcome || /첨부 자료\s*\d+개|\d+ attached materials?/.test(d.body || ''))return null;
  try {
    const parsed=parseIntakeReply(d.result,{...intake,questions:[]},{attachments:[]}),outcome=parsed.filled?.outcome;
    if(!outcome || outcome.value!==intake.spec.outcome || outcome.quote!==source.quote || parsed.questions.length!==questions.length
      || parsed.questions.some(q=>!questions.some(saved=>saved.id===q.id)))return null;
    return {bodyHash:hash(d.result),outcome:outcome.value,questions:parsed.questions.length};
  } catch {return null;}
}
export const validChatRole = role => CHAT_ROLES.has(role) ? role : null;
const KIND_CHAT_ROLE = new Map([['work','worker'],['nudge','worker'],['review','reviewer'],['decision','coordinator'],['intake','coordinator'],
  ['intake_suggest','coordinator'],['intake_goals','coordinator'],['quiet_lead','coordinator'],['quiet_review','reviewer'],['quiet_format','coordinator'],['autopilot_next','coordinator'],['chat_bundle','coordinator'],['chat_check','coordinator']]);
// 방해금지 대신 결정·검토 답의 결론 한 줄: 「총괄: 승인으로 판단」「리뷰: 동의」.
const LEAD_CHOICES = new Set(['approve', 'reject', 'later', 'pause', 'resume', 'stop', 'fix', 'recheck', 'exclude']);
function quietConclusion(d, structured) {
  if (!structured) return null;
  if (d.kind === 'quiet_review' && ['pass', 'fail'].includes(structured.verdict)) {
    const other = Array.isArray(structured.alternatives) ? maskSecrets(String(structured.alternatives[0] ?? '')).replace(/\s+/g, ' ').trim().slice(0, 160) : '';
    return structured.verdict === 'pass' ? m('srvcards.chat.reviewAgree') : m('srvcards.chat.reviewObject', other);
  }
  if (d.kind === 'quiet_lead' && structured.hardStop) return m('srvcards.chat.leadHard');
  if (d.kind === 'quiet_lead' && Array.isArray(structured.answers) && structured.answers.length) return m('srvcards.chat.leadAnswered', structured.answers.length);
  if (d.kind === 'quiet_lead' && typeof structured.choice === 'string') return m(`srvcards.chat.lead.${LEAD_CHOICES.has(structured.choice) ? structured.choice : 'other'}`);
  return null;
}
export const chatDeliveryRole = (d, legacyLinked) => validChatRole(d.roleSnapshot?.role) || validChatRole(d.targetRole)
  || (d.kind === 'user_chat' && (d.conversationOrigin?.role === 'lead' || legacyLinked) ? 'coordinator' : null) || KIND_CHAT_ROLE.get(d.kind)
  || (d.kind === 'resource_plan' ? (d.plannedKind === 'work' ? 'worker' : d.plannedKind === 'review' ? 'reviewer' : null) : null);
export const chatView = {

  // 통합 대화 조회: 참가자 정보, 활성 목표, 대기 중인 채팅 수, 최근 전달 및 스트림 항목
  projectChatView(projectId, options = {}) {
    const { role = 'all', limit = 25 } = options, redact = actorFrom(options).redact, hideDetail = !allow(actorFrom(options), 'streamDetail');
    const project = this.store.get('projects', projectId);
    check(project, m('srvcards.chat.noProject'), 404);

    const runs = this.store.all('runs').filter(r => r.projectId === projectId);
    const runIds = new Set(runs.map(r => r.id));
    const liveRun = chatRunOf(runs);
    const activeRun = liveRun ? { id: liveRun.id, version: liveRun.version, goal: liveRun.goal, status: liveRun.status, reason: liveRun.reason || null } : null;

    const target = role => { try { return this.resolveProjectChatTarget(projectId,role).sessionId; } catch { return null; } };
    const coordinatorSessionId=target('coordinator'), workerSessionId=target('worker');
    const reviewerSessionId=liveRun?.reviewerId || (!liveRun ? project.roles?.reviewerSessionId : null) || null;

    const isBusy = (sessionId) => {
      if (!sessionId) return false;
      return Boolean(this.running.has(sessionId) || this.intakeLeadClaims?.has(sessionId) || this.chatSessionPreparing(sessionId)
        || this.store.where('deliveries', 'sessionId', sessionId).some(d => ['claimed', 'running'].includes(d.status)));
    };

    const participantInfo = (sessionId) => {
      if (!sessionId) return null;
      const s = this.store.get('sessions', sessionId);
      if (!s) return null;
      return {
        id: s.id,
        name: s.name,
        provider: s.provider,
        model: s.model || null,
        state: s.state,
        busy: isBusy(s.id), availability: this.store.where('deliveries', 'sessionId', s.id).some(d => d.status === 'uncertain') || s.state === 'unknown' ? 'uncertain'
          : ['disconnected', 'terminal'].includes(s.state) ? 'disconnected' : isBusy(s.id) ? 'working' : 'idle', chatSupported: isManagedCli(s)
          && isSupportedProvider(s.provider)
      };
    };

    // 필터 이름의 공급자는 프로젝트 역할(project.roles·접수 총괄)의 세션이 정한다. 지금 목표에 다른 에이전트가 붙어 있으면(goalProvider) 따로 보여 준다.
    const roleSessionId = { coordinator: project.intake?.lead?.sessionId || project.roles?.leadSessionId || null, worker: project.roles?.workerSessionId || project.roles?.agentSessionId || null,
      reviewer: project.roles?.reviewerSessionId || null };
    const withRole = (role, info) => {
      if (!info) return info;
      const roleProvider = this.store.get('sessions', roleSessionId[role])?.provider || null;
      return roleProvider ? { ...info, provider: roleProvider, ...(roleProvider !== info.provider ? { goalProvider: info.provider } : {}) } : info;
    };
    const participants = {
      coordinator: withRole('coordinator', participantInfo(coordinatorSessionId)),
      worker: withRole('worker', participantInfo(workerSessionId)),
      reviewer: withRole('reviewer', participantInfo(reviewerSessionId))
    };

    const legacy = this.store.all('meta').filter(row => row.kind === 'conversation-message' && row.projectId === projectId);
    const fromProject = this.store.where('deliveries', 'projectId', projectId);
    const fromRuns = this.store.where('deliveries', 'runId', [...runIds]);
    const seen = new Set();
    const allDeliveries = [];
    for (const d of [...fromProject, ...fromRuns]) {
      if (!seen.has(d.id)) { seen.add(d.id); allDeliveries.push(d); }
    }
    for (const row of legacy) if (!row.deliveryId || !seen.has(row.deliveryId)) {
      const id = row.deliveryId || `legacy:${row.messageId}`;
      allDeliveries.push({id, kind:'legacy_conversation', projectId, sessionId:row.sessionId, targetRole:'coordinator', status:row.status, createdAt:row.createdAt, legacyRow:row});
    }
    const projectDeliveries = allDeliveries.filter(d => d.projectId === projectId || runIds.has(d.runId));
    const queuedCount = projectDeliveries.filter(d => d.kind === 'user_chat' && d.status === 'queued').length;

    // Role is a property of the historical delivery, never of today's participant binding.
    const legacyDeliveryIds = new Set(legacy.map(row => row.deliveryId).filter(Boolean));
    const filtered = projectDeliveries.map(d => ({...d, chatRole:chatDeliveryRole(d,legacyDeliveryIds.has(d.id))}))
      .filter(d => !role || role === 'all' || d.chatRole === role);
    filtered.sort((a, b) => (b.createdAt || 0) - (a.createdAt || 0));
    const sliced = filtered.slice(0, Math.max(1, Math.min(Number(limit) || 25, 100)));
    sliced.sort((a, b) => (a.createdAt || 0) - (b.createdAt || 0));

    const deliveries = sliced.map(d => {
      const rows = this.store.streamSince(d.id, 0, STREAM.readLimit);
      const old = d.legacyRow || legacy.find(row => row.deliveryId === d.id);
      if (old && !rows.some(row => row.entry?.type === 'user')) rows.unshift({seq:0,at:old.createdAt,entry:{type:'user',text:maskSecrets(old.message || ''),targetRole:d.chatRole}});
      const structured=d.status==='succeeded' ? structuredReply(d.result || '') : null,parsed=d.kind==='decision' ? structured?.decision : null;
      const decisionSummary=typeof parsed?.summary==='string' && parsed.summary.trim() ? maskSecrets(parsed.summary.trim()).slice(0,1000) : null;
      const field=(value,max)=>typeof value==='string' && value.trim()?maskSecrets(value.trim()).slice(0,max):null;
      const validPacket=d.resultPacket?.kind==='model_claim' && d.resultPacket?.source?.deliveryId===d.id
        && d.resultPacket.source.bodyHash===hash(d.result || '') && d.resultPacket.source.truncated===false ? d.resultPacket.claim : null;
      const checks=Array.isArray(structured?.criteria) ? structured.criteria.filter(x=>x && typeof x.passed==='boolean' && typeof x.reason==='string').slice(0,8) : [];
      const acceptedIntake=d.kind==='intake' && d.status==='succeeded' && d.intakeAccepted?.bodyHash===hash(d.result || '') && Number.isSafeInteger(d.intakeAccepted.questions) ? d.intakeAccepted : historicalIntakeSummary(project,projectDeliveries,d);
      const intakeMsg=acceptedIntake ? m('srvcards.dot',...[field(acceptedIntake.outcome,800),m('srvcards.chat.questions',acceptedIntake.questions)].filter(Boolean)) : null,intakeSummary=intakeMsg ? String(intakeMsg) : null;
      const checkMsg=checks.length?m('srvcards.chat.modelReport',checks.length,checks.filter(x=>x.passed).length):null;
      // 앱이 보낸 「남은 일 확인」의 답(done·reason JSON)은 한 줄로 보이고 원문은 접는다(결함 119).
      const doneText=d.kind!=='user_chat' && typeof structured?.done==='boolean' ? field(structured.reason,800) : null;
      const doneMsg=doneText ? m(structured.done ? 'srvcards.chat.workDone' : 'srvcards.chat.workLeft', doneText) : null;
      const quietMsg=quietConclusion(d,structured);
      const conclusion=(quietMsg?String(quietMsg):null) || decisionSummary || intakeSummary || field(d.summary?.conclusion,1000) || field(validPacket?.decisions?.[0],1000)
        || (doneMsg?String(doneMsg):null) || (checkMsg?String(checkMsg):null);
      const conclusionMsg=[quietMsg,intakeMsg,doneMsg,checkMsg].find(x=>x && String(x)===conclusion) ?? null;
      const publicConclusion=field(d.summary?.conclusion,400) || field(decisionSummary,400);
      const decisionCard=redact ? (publicConclusion?{conclusion:publicConclusion,nextAction:field(d.summary?.next,400)}:null)
        : conclusion?{conclusion,...(conclusionMsg?{conclusionMsg}:{}),reason:field(parsed?.reason,4000) || field(validPacket?.verification?.join(' · '),4000)
          || field(checks.map(x=>x.reason).join(' · '),4000),nextAction:field(parsed?.nextAction,2000) || field(d.summary?.next,2000)}:null;
      const rawDecision=typeof d.result==='string' ? maskSecrets(d.result).trim() : '';
      const entries = rows.map(r => {
        const entry=hideDetail ? publicEntry(r.entry) : r.entry;      // 실행 상세는 권한 표(streamDetail)가 정한다
        const base=hideDetail ? {seq:r.seq,at:r.at,entry} : {...r,entry};
        if(entry?.type==='tool' && typeof entry.target==='string' && !hideDetail) {      // 작업 폴더 안 경로는 짧게 보인다
          const cwd=runs.find(run=>run.id===d.runId)?.cwd || project.intake?.folder, short=relativeTo(entry.target,cwd);
          if(short!==entry.target)return {...base,entry:{...entry,target:short}};
        }
        if(!entry || entry.type!=='text' || typeof entry.text!=='string')return base;
        if(d.kind==='user_chat' && d.chatRole==='coordinator'){      // 총괄 대화의 회신은 {reply, actions} 형식이다(C5): 화면에는 reply 글만 보인다
          const parsed=parseChatReply(entry.text);
          if(parsed.reply!==entry.text)return {...base,entry:{...entry,text:parsed.reply}};
        }
        const text=entry.text.trim(),looksJson=d.kind!=='user_chat' && (d.kind!=='intake' || Boolean(acceptedIntake))      // 접수 답은 확인된 것만 접는다
          && (/^(?:\{\s*(?:"|$)|```json\s*\{)/i.test(text) || d.kind==='decision' && /^\{/.test(text) || /```json\s*\{/i.test(text));
        if(!looksJson)return base;
        const complete=Boolean(structuredReply(text) || (acceptedIntake && text===rawDecision));
        const same=Boolean(rawDecision && rawDecision===text),prefix=Boolean(rawDecision && text.length>=8 && rawDecision.startsWith(text) && rawDecision!==text);
        if(!same && !prefix)return base;
        const partial=entry.truncated===true || prefix;
        return {...base,entry:{...entry,decisionJson:true,...(partial?{rawIncomplete:true}:!complete?{rawUnknown:true}:{})}};
      });
      return {
        id: d.id,
        kind: d.kind,
        targetRole: d.chatRole,
        roleSnapshot: d.roleSnapshot ? {...d.roleSnapshot,role:validChatRole(d.roleSnapshot.role)} : null,
        sessionId: d.sessionId,
        runId: d.runId || null,
        status: d.status,
        ...(['not_sent', 'failed', 'held'].includes(d.status) && typeof d.reason === 'string' && d.reason.trim() ? { reason: maskSecrets(d.reason).replace(/\s+/g, ' ').trim().slice(0, 240), ...(isMsg(d.reasonMsg) ? { reasonMsg: maskMessage(d.reasonMsg) } : {}) } : {}),      // 보내지 못한 이유는 보낸 쪽 화면에 보인다(조용히 사라지지 않게)
        confirmedAt: d.uncertainConfirmedAt || old?.confirmedAt || null,
        createdAt: d.createdAt,
        finishedAt: d.finishedAt || null,
        summary: d.summary || null,
        decisionSummary,
        decisionCard,
        ...(d.chatUnread ? { unread: true } : {}),
        chatActions: d.kind === 'user_chat' ? this.chatActionsOf(d.id) : [],      // 총괄 대화가 낸 지시와 적용 결과(C5)
        entries
      };
    });

    return {
      project: { id: project.id, name: project.name || project.id },
      participants,
      activeRun,
      queuedCount,
      deliveries,
      bundles: this.chatBundlesOf(project.id),      // 총괄이 먼저 쓴 결정 묶음(C6)
      notes: this.chatNotesOf(project.id)      // 화면에서 직접 한 일(후보 제외): 대화 전달 없이 남은 줄
    };
  }
};
