// 접수의 모델 호출: 회차·질문 제안·첫 목표 후보 요청과 그 실패 처리, 총괄 세션 연결, 재시작 뒤 멈춘 접수 정리.
import { runlessDelivery, reviveIfRestarted } from '../delivery/pipeline.js';
import { requestedModel } from '../../agents/model-evidence.js';
import { access } from 'node:fs/promises';
import path from 'node:path';
import { check, hash, id, jsonReply, text, uuid } from '../../core/util.js';
import { attachmentBlocks } from '../attachments.js';
import { maskSecrets } from '../../core/diagnostics.js';
import { buildMemoryContext, prepareMemoryDelivery } from '../../memory/context.js';
import { suggestionChoice } from '../plan-suggestions.js';
import { hasCandidateRequest, hasIntakeRound, hasSuggestRequest } from '../project-activity.js';
import { sessionFree } from '../session-lease.js';
import { INTAKE_LIMITS, SPEC_FIELDS, cleanGoalUnit, denialList, excerptOf, goalsPrompt, intakeProblem, intakePrompt, parseIntakeReply, readOnlyOf, sanitizeIntakeGoals, specFieldMsg, suggestPrompt } from './parse.js';
import { m, setMsg, render, isMsg } from '../../../public/i18n/index.js';
import { projectText, seatName } from '../../core/reply-language.js';

// 저장하는 이유 문장: 키가 그 문장과 맞을 때만 함께 적는다.
const kept = (row, field, message, max) => { const value = String(message).slice(0, max);row[field] = value;const msg = isMsg(message) ? message : null;if (msg && String(value) === render(msg, 'ko')) row[`${field}Msg`] = msg; else delete row[`${field}Msg`]; };
const pick = (value, msg) => (isMsg(msg) && render(msg, 'ko') === value ? msg : String(value ?? ''));
const said = msg => setMsg({}, 'text', msg);
const broken = msg => Object.assign(new Error(String(msg)), { msg });
// intakeBusyNotice의 문장(키와 값).
function busyMsg(session, again) {
  const next = again === '다시 시도하세요' ? m('srvcards.round.tryAgain') : again === '다시 누르세요' ? m('srvcards.round.pressAgain') : again;
  return m(session.state === 'disconnected' ? 'srvcards.round.disconnected' : 'srvcards.round.busy', next);
}
const diagnosticOf = result => maskSecrets(String(result?.diagnostic ?? '')).slice(0, 4000) || null;

export const intakeRounds = {
  // Legacy provider/model API keeps its selection behavior, but uses the same atomic allocator as explicit setup.
  async startIntake(input) {
    check(!this.draining, m('srvcards.draining'),409);
    const requirement = text(input.requirement,'요구사항',16000), folder = await this.workFolder(input.folder);
    const name = input.name === undefined ? path.basename(folder) || '프로젝트' : text(input.name,'프로젝트 이름',120);
    const project = { id:id(),name,createdAt:this.now(),...(input.name !== undefined ? {titleEdited:true} : {}),
      intake: {status:'setup',requirement,folder,lead:null,round:0,attempts:0,spec:{},sources:{},questions:[],keyword:null,
        firstGoals:[],revision:0,error:null,startedAt:this.now(),confirmedAt:null,
        ...(input.requestId !== undefined ? {legacyRequestId:input.requestId} : {})} };
    return this.intakeAllocation.startLegacy(project,input.lead);
  },
  // 접수 회차에 쓸 수 있는 세션: 놀고 있고, 열린 목표가 쓰지 않고, 열린 전달이 없다(목표의 대화에 접수 질문이 끼어들지 않게).
  // 총괄 세션을 쓸 수 없을 때의 안내: 재시작 뒤라 연결 확인이 필요한 것과 다른 일을 하는 중인 것은 할 일이 다르다.
  intakeBusyNotice(session, again) {
    return String(busyMsg(session, again));
  },
  intakeSessionFree(s, options = {}) { return sessionFree(this, s, options); },
  // 한 회차: 총괄에게 1번 묻고 회신을 사양·질문으로 바꾼다. 같은 프로젝트의 회차는 한 번에 하나만 돈다.
  intakeRound(projectId, context = null) {
    if (this.intakeJobs.has(projectId)) return this.intakeJobs.get(projectId);
    const job = this.intakeRoundNow(projectId, context).catch(error => this.intakeFail(projectId, error.msg ?? error.message, error.failure))
      .finally(() => { this.releaseIntakeLead(projectId); this.intakeJobs.delete(projectId); this.drainProjectChatQueue(); });
    this.intakeJobs.set(projectId, job);
    return job;
  },
  async intakeRoundNow(projectId, context = null) {
    let project = this.intakeOf(projectId);
    const sessionId = project.intake.lead.sessionId, session = reviveIfRestarted(this, this.session(sessionId));      // 결함 54: 되살린 뒤의 세션으로 행·지문을 만든다
    const stopGeneration = project.stopGeneration || 0;
    const sessionFingerprint = s => JSON.stringify([s.id,s.instance,s.nativeId,s.provider,s.model,s.effort,s.authMode,s.cwd,s.transport,s.interface,s.connection]);
    const expectedSession = sessionFingerprint(session);
    check(!this.draining, m('srvcards.draining'), 409);
    check(this.intakeSessionFree(session), busyMsg(session, '다시 시도하세요'), 409);
    const attached = await this.readAttachments(projectId), blocks = attachmentBlocks(attached, { project });      // 첨부는 이 회차 프롬프트에 참고 자료 블록으로 들어간다
    project = this.intakeOf(projectId);
    const currentSession = this.session(sessionId);
    check(project.intake.lead?.sessionId === sessionId && (project.stopGeneration || 0) === stopGeneration
      && sessionFingerprint(currentSession) === expectedSession && this.intakeSessionFree(currentSession,{allowQueuedChat:true}), m('srvcards.round.changed'),409);
    project.intake.status = 'asking';
    project.intake.round += 1;
    project.intake.error = null;
    if (blocks.truncated) {
      project.intake.notices = [...(project.intake.notices || []), { round: project.intake.round, at: this.now(),
        ...said(m('srvcards.round.truncated', attached.length)) }].slice(-5);
    }
    project.intake.failure = null;
    // 이 요청도 전달 기록으로 남긴다(사용량·이유 추적, 서버가 도중에 죽으면 재시작 때 abandoned로 닫힌다). 목표가 없으므로 runId는 null이다.
    const fullBody = intakePrompt(project.intake, { project, attachments: `${blocks.text || ''}${this.movedFilesBlock(project.intake, project)}` });
    const controller = new AbortController(), delivery = runlessDelivery(this, { id: id(), projectId, sessionId, session, kind: 'intake', origin: {projectId,role:'lead',runId:null,runVersion:null},
      // 기록(그리고 /api/state로 나가는 본문)에는 첨부 본문을 빼고 개수만 적는다. 총괄에게 보내는 요청에는 전체가 들어간다.
      body: intakePrompt(project.intake, { project, attachments: blocks.text ? projectText(project, `(첨부 자료 ${attached.length}개는 기록에서 뺐습니다)`, `(${attached.length} attached materials were left out of the record)`)
        : '' }) });
    delivery.requestedModel = requestedModel(session);
    if(context?.intentId)delivery.r2IntentId=context.intentId;
    const memoryContext=buildMemoryContext(this.memory,{projectId,purpose:'intake'});
    delivery.memoryContext=memoryContext.manifest;
    this.store.transaction(() => {
      if(context?.intentId){
        const allowed=context.authorize();if(allowed&&typeof allowed.then==='function')Promise.resolve(allowed).catch(()=>{});
        check(allowed===true,m('srvcards.round.grantChanged'),403);
        const key=`r2-intake-intent:${context.intentId}`,intent=this.store.get('meta',key);
        check(intent?.status==='claimed'&&intent.projectId===projectId,m('srvcards.round.checkNext'),409);
        delivery.r2Attempt=intent.attempts.length+1;
        intent.attempts.push({deliveryId:delivery.id,attempt:delivery.r2Attempt,round:project.intake.round});
        this.store.put('meta',intent);
      }
      this.store.put('projects', project);
      this.store.put('deliveries', delivery);
      this.store.event('delivery.queued', { deliveryId: delivery.id, runId: null, kind: delivery.kind }, this.now());
    });
    if(context?.intentId){const allowed=context.authorize();if(allowed&&typeof allowed.then==='function')Promise.resolve(allowed).catch(()=>{});
      if(allowed!==true){
        // A synchronous commit observer can revoke access before dispatch. No
        // model request has started, so close the persisted delivery explicitly.
        this.store.transaction(()=>{
          delivery.status='abandoned';delivery.finishedAt=this.now();setMsg(delivery,'reason',m('srvcards.round.grantNotSent'));
          this.store.put('deliveries',delivery);
          const intent=this.store.get('meta',`r2-intake-intent:${context.intentId}`);
          if(intent?.status==='claimed'){intent.status='invalidated';intent.finishedAt=this.now();this.store.put('meta',intent);}
        });
        check(false,m('srvcards.round.grantChanged'),403);
      }}
    const result = await this.oneShotSend({ delivery, sent: { ...delivery, body: fullBody+memoryContext.text }, session, controller, timeoutMs: INTAKE_LIMITS.timeoutMs,
      stream: m('srvcards.stream.intake'), bind: true, running: { runId: null, kind: 'intake', projectId },
      options: { measurementParts: { base: fullBody, memory: memoryContext.text } } });      // 보냈는지 알 수 없으면 null
    if (result?.nativeId) this.intakeBind(sessionId, result.nativeId);
    // 읽기 도구(Read·Glob·Grep)만 거절됐고 공급자 실패가 아니며 회신이 있으면 그 회신을 쓴다(총괄이 폴더 밖 파일을 못 읽고도 질문을 만들었다). 쓰기·명령 거절이 섞이면 쓰지 않는다.
    const readOnlyDenied = result?.status === 'refused' && !result.providerFailed && result.denials?.length > 0
      && readOnlyOf(result) && String(result.result ?? '').trim() !== '';
    const usable = result?.status === 'succeeded' || readOnlyDenied;
    const problem = usable ? null : intakeProblem(result);
    this.oneShotClose(delivery, { status: usable ? 'succeeded' : 'abandoned', result: maskSecrets(String(result?.result ?? '')).slice(0, 16000) || null,
      reason: problem?.reason ?? (readOnlyDenied ? String(m('srvcards.round.afterDenied', denialList(result.denials))) : null), ...(problem?.reasonMsg ? { reasonMsg: problem.reasonMsg } : !problem && readOnlyDenied ? { reasonMsg: m('srvcards.round.afterDenied', denialList(result.denials)) } : {}), usage: result?.usage ?? null,
      denials: result?.denials ?? undefined, finishedAt: this.now() }, { result, diagnostic: diagnosticOf });
    this.store.event('project.intake_round', { projectId, round: project.intake.round, status: result?.status ?? 'failed' }, this.now());
    if (!usable) {
      // 보내지 못했거나 결과가 불확실하면 다시 보내지 않는다(사용자가 결정함에서 다시 시도를 누른다). 이유와 다음 할 일은 화면에 보인다.
      throw Object.assign(new Error(problem.reason),
        { msg: problem.reasonMsg, failure: { at: this.now(), status: result?.status ?? 'failed', code: problem.code ?? null, reason: problem.reason, reasonMsg: problem.reasonMsg, hint: problem.hint, hintMsg: problem.hintMsg,
        excerpt: excerptOf(result?.result), denials: problem.denials, deniedMore: problem.deniedMore ?? 0, lead: { provider: session.provider,
          model: session.model ?? null,
          effort: session.effort ?? null } } });
    }
    project = this.intakeOf(projectId);
    let parsed;
    try {
      parsed = parseIntakeReply(result.result, project.intake, { attachments: attached });
      // 질문이 0개인데 총괄이 완료(complete)도 선언하지 않았다면 사양 확인으로 넘기지 않는다: 형식 재요청으로 빠진 칸 질문을 만들게 한다(그래도 0개면 아래 실패 화면).
      if (parsed.complete !== true && !parsed.questions.length && !project.intake.questions.some(q => q.status === 'open')) {
        const empty = Object.keys(SPEC_FIELDS).filter(key => !project.intake.spec[key] && !parsed.filled[key] && key !== 'workMode').slice(0, 6);
        const msg = m('srvcards.round.noQuestions', empty.length ? m('srvcards.comma', ...empty.map(specFieldMsg)) : m('srvcards.round.needsCheck'));
        throw Object.assign(new Error(String(msg)), { msg, noQuestions: true });
      }
    } catch (error) {
      if (project.intake.attempts < INTAKE_LIMITS.retries) {
        project.intake.attempts += 1;
        project.intake.round -= 1;      // 형식 재요청은 회차로 세지 않는다
        project.intake.requirementNote = projectText(project, `지난 회신의 형식 오류: ${error.message}`,
          `The previous reply had a format error: ${String(error.msg ? render(error.msg, 'en') : error.message).replace(/\.$/, '')}`);
        this.store.put('projects', project);
        return this.intakeRoundNow(projectId,context);
      }
      const why = m(error.noQuestions ? 'srvcards.round.cannotAsk' : 'srvcards.round.badFormat', pick(error.message, error.msg)), reason = String(why);
      const hint = m('srvcards.round.formatHint');
      throw Object.assign(new Error(reason),
        { msg: why, failure: { at: this.now(), status: 'format', reason, reasonMsg: why, excerpt: excerptOf(result.result), denials: result.denials ?? [],
        hint: String(hint), hintMsg: hint, lead: { provider: session.provider, model: session.model ?? null,
          effort: session.effort ?? null } } });
    }
    project.intake.attempts = 0;
    delete project.intake.requirementNote;
    project.intake.failure = null;
    if (readOnlyDenied) {      // 총괄이 폴더 밖 파일을 읽으려다 거절됐지만 질문은 만들었다: 그 사실을 접수 페이지에 남긴다(파일 이름만)
      const names = [...new Set(result.denials.map(d => d.target).filter(Boolean))].join(', ') || m('srvcards.round.file');
      project.intake.notices = [...(project.intake.notices || []), { round: project.intake.round, at: this.now(),
        ...said(m('srvcards.round.readNotice', names)) }].slice(-5);
      this.recordOutsideReads(project, result.denials);
    }
    // 사용자가 고쳐 달라고 한 회차: 이미 정해진 칸(사용자 답·인용·확정한 제안)도 총괄의 새 값을 「확인 필요」 제안으로 올린다. 사용자가 맞음·고치기를 눌러야 확정된다.
    const correction = project.intake.correction, corrected = new Set();
    if (correction) for (const [key, entry] of [...Object.entries(parsed.filled), ...Object.entries(parsed.proposals || {})]) {
      const source = project.intake.sources[key], value = entry.written || (entry.quote ? '' : entry.value), prior = String(project.intake.spec[key] || '');
      if (!source || source.kind === 'setup' || !value || value === prior || corrected.has(key)) continue;
      corrected.add(key);
      project.intake.spec[key] = value;
      project.intake.sources[key] = { kind: 'proposal', required: true, confirmed: false, round: project.intake.round,
        basis: projectText(project, `사용자가 고쳐 달라고 한 말에 따름. 이전 ${source.kind === 'answer' ? '내 답' : '값'}: ${prior.replace(/\s+/g, ' ').slice(0, 200)}`, `Follows your correction. Previous ${source.kind === 'answer' ? 'answer' : 'value'}: ${prior.replace(/\s+/g, ' ').slice(0, 200)}`) };
    }
    delete project.intake.correction;
    for (const [key, entry] of Object.entries(parsed.filled)) {
      if (corrected.has(key) || project.intake.sources[key]?.kind === 'answer') continue;      // 사용자 답으로 정한 칸은 총괄이 덮지 않는다
      project.intake.spec[key] = entry.value;
      const { value: ignored, written: unused, ...from } = entry;
      void ignored;void unused;
      project.intake.sources[key] = { kind: 'quote', ...from };      // 첨부에서 인용한 값은 attachment(번호·이름·호스트)가 함께 남는다
    }
    for (const [key, entry] of Object.entries(parsed.proposals || {})) {      // 총괄 제안: 사용자 답·사용자 인용·설정이 정한 칸은 덮지 않고, 이전 제안만 새 제안으로 바꾼다
      const current = project.intake.sources[key];
      if (corrected.has(key) || current?.kind && current.kind !== 'proposal') continue;
      if (current?.kind === 'proposal' && current.confirmed === true) continue;      // 이미 「맞음」으로 확정한 제안은 다음 회차가 덮지 않는다
      project.intake.spec[key] = entry.value;
      project.intake.sources[key] = { kind: 'proposal', basis: entry.basis, required: entry.required === true, confirmed: false, round: project.intake.round };
    }
    // 코드베이스 파악 결과: 총괄의 탐색 결과이며 사양 칸이나 사용자 인용과 섞지 않고 보존한다
    if (parsed.codebaseProfile) {
      project.intake.codebaseProfile = {
        ...parsed.codebaseProfile,
        source: 'codebase',
        round: project.intake.round,
        updatedAt: this.now()
      };
    }
    // 제목 초안: 사용자가 아직 고치지 않았고 총괄이 처음 제목을 준 경우에만 임시 제목을 바꾼다(고친 제목은 덮지 않는다).
    if (parsed.title && !project.titleEdited && !project.intake.titleFromLead) {
      (project.titleRevisions ||= []).push({ title: project.name, at: this.now(), by: 'lead' });
      // 앱이 임시 제목으로 만든 총괄은 새 제목을 따른다(사용자가 이름을 고친 것은 그대로).
      const auto = `${project.name} ${seatName(project, 'lead')}`;
      for (const session of this.store.all('sessions')) if (session.createdFor === project.id && session.name === auto) {
        session.name = `${parsed.title} ${seatName(project, 'lead')}`;
        this.store.put('sessions', session);
      }
      project.name = parsed.title;
      project.intake.titleFromLead = true;
    }
    for (const d of parsed.droppedFields || []) {
      project.intake.notices = [...(project.intake.notices || []), { round: project.intake.round, at: this.now(),
        ...said(m(d.reason === 'quote' ? 'srvcards.round.droppedQuote' : 'srvcards.round.droppedBasis', specFieldMsg(d.field))) }].slice(-5);
    }
    for (const d of parsed.droppedQuestions || []) {      // 버린 꼭 필요한 질문은 사유와 함께 「참고」에 남긴다
      project.intake.notices = [...(project.intake.notices || []), { round: project.intake.round, at: this.now(),
        ...said(m('srvcards.round.droppedQuestion', String(d.question).slice(0, 60), specFieldMsg(d.field))) }].slice(-5);
    }
    project.intake.questions.push(...parsed.questions.map(q => ({ ...q, round: project.intake.round })));
    if (parsed.keyword) project.intake.keyword = parsed.keyword;
    if (parsed.firstGoals.length) {
      project.intake.firstGoals = sanitizeIntakeGoals(parsed.firstGoals, project.intake, attached, project);
    }
    const open = project.intake.questions.some(q => q.status === 'open');
    // 회차 상한은 없다: 총괄이 complete=true를 주거나 더 물을 것이 없을 때까지 사용자가 답을 보낼 때마다 다음 회차로 이어진다.
    project.intake.status = open && parsed.complete !== true ? 'waiting' : 'review';
    project.intake.complete = parsed.complete === true;      // 총괄의 완료 신호(자동 진행은 이것이 있을 때만 사양을 확정한다)
    if (project.intake.status === 'review') for (const q of project.intake.questions) if (q.status === 'open') q.status = 'later';
    project.intake.keyword ??= this.intakeKeyword(project);
    this.store.transaction(() => {
      this.store.put('projects', project);
      const saved=this.store.get('deliveries',delivery.id), masked=maskSecrets(String(result.result || ''));
      if(saved?.status==='succeeded' && saved.result===masked) {
        saved.intakeAccepted={bodyHash:hash(saved.result),outcome:project.intake.spec?.outcome || null,questions:parsed.questions.length};
        this.store.put('deliveries',saved);
      }
      this.store.event('project.intake_questions', { projectId, round: project.intake.round, asked: parsed.questions.length,
        filled: Object.keys(parsed.filled).length, proposed: Object.keys(parsed.proposals || {}).length, dropped: parsed.dropped.length }, this.now());
    });
    return project;
  },
  intakeBind(sessionId, nativeId) {
    if (!uuid(nativeId)) return;
    const s = this.session(sessionId);
    if (s.nativeId === nativeId) return;
    check(!s.nativeId, m('srvcards.round.uuid'));
    check(!this.store.all('sessions').some(o => o.id !== s.id && o.provider === s.provider && o.nativeId === nativeId), m('srvcards.round.otherUuid'));
    s.nativeId = nativeId;
    this.store.put('sessions', s);
    this.store.event('session.identified', { sessionId: s.id }, this.now());
  },
  intakeFail(projectId, message, failure = null) {
    const project = this.store.get('projects', projectId);
    if (!project?.intake) return;
    project.intake.status = 'failed';
    kept(project.intake, 'error', message || m('srvcards.round.unknownError'), 500);
    const hint = m('srvcards.round.retry');
    project.intake.failure = failure ? { ...failure, at: failure.at ?? this.now() } : { at: this.now(), status: 'error', reason: project.intake.error, ...(project.intake.errorMsg ? { reasonMsg: project.intake.errorMsg } : {}),
      hint: String(hint), hintMsg: hint, excerpt: '', denials: [], lead: project.intake.lead ? { provider: project.intake.lead.provider,
        model: project.intake.lead.model ?? null,
        effort: project.intake.lead.effort ?? null } : null };
    this.store.put('projects', project);
    this.store.event('project.intake_failed', { projectId }, this.now());
  },
  // 「제안해 줘」: 그 질문 하나에 대해 총괄에게 추가 설명·제안을 한 번 더 묻는다(모델 호출 1회). 회차당 상한과 프로젝트당 동시 1건을 지킨다.
  // 결과는 질문의 suggestions에 참고로만 남는다: 사양 근거(인용)나 답이 되지 않고 사용자가 답을 고르거나 적어야 한다.
  suggestIntake(projectId, questionId) {
    check(!this.draining, m('srvcards.draining'), 409);
    const project = this.intakeOf(projectId), q = project.intake.questions.find(x => x.id === questionId);
    check(project.intake.status === 'waiting', m('srvcards.round.noSuggestNow'), 409);
    check(q && q.status === 'open', m('srvcards.state.questionDone'), 409);
    check(!q.suggesting && !this.intakeSuggestJobs.has(projectId), m('srvcards.round.otherSuggest'), 409);
    const session = reviveIfRestarted(this, this.session(project.intake.lead.sessionId));
    check(this.intakeSessionFree(session), busyMsg(session, '다시 누르세요'), 409);
    q.suggesting = { at: this.now() };
    delete q.suggestError;
    this.store.put('projects', project);
    this.store.event('project.intake_suggest', { projectId, questionId }, this.now());
    const job = this.suggestIntakeNow(projectId, questionId)
      .catch(error => this.suggestFailed(projectId, questionId, error.msg ?? error.message))
      .finally(() => { this.intakeSuggestJobs.delete(projectId); this.drainProjectChatQueue(); });
    this.intakeSuggestJobs.set(projectId, job);
    return project;
  },
  async suggestIntakeNow(projectId, questionId) {
    let project = this.intakeOf(projectId);
    const q = project.intake.questions.find(x => x.id === questionId), sessionId = project.intake.lead.sessionId, session = this.session(sessionId);
    // 이 요청도 전달 기록으로 남긴다(사용량 추적): 목표가 없으므로 runId는 null이고 보조 요청이라 결과를 확인하지 못해도 불확실이 아니라 abandoned로 닫는다.
    // 서버가 도중에 죽으면 재시작 때 abandoned로 닫힌다(인계 정리와 같은 규칙).
    const controller = new AbortController(), delivery = runlessDelivery(this, { id: id(), projectId, sessionId, session, kind: 'intake_suggest', origin: {projectId,role:'lead',runId:null,runVersion:null}, body: suggestPrompt(project.intake, q, project) });
    delivery.requestedModel = requestedModel(session);
    const memorySent=prepareMemoryDelivery(this.memory,delivery,{projectId,purpose:'intake'});
    this.store.transaction(() => {
      this.store.put('deliveries', delivery);
      this.store.event('delivery.queued', { deliveryId: delivery.id, runId: null, kind: delivery.kind }, this.now());
    });
    const result = await this.oneShotSend({ delivery, sent: memorySent, session, controller, timeoutMs: INTAKE_LIMITS.suggestTimeoutMs, stream: m('srvcards.stream.suggest'), bind: true,
      running: { runId: null, kind: 'intake_suggest', projectId } });
    this.oneShotClose(delivery, { status: result?.status === 'succeeded' ? 'succeeded' : 'abandoned', result: result?.result?.slice(0, 4000) || null,
      reason: result?.reason || (result?.status === 'succeeded' ? null : '제안 결과를 확인하지 못했습니다.'), ...(result?.reason ? (result.reasonMsg ? { reasonMsg: result.reasonMsg } : {}) : result?.status === 'succeeded' ? {} : { reasonMsg: m('srvcards.round.noSuggestResult') }), usage: result?.usage || null, finishedAt: this.now() }, { result, diagnostic: diagnosticOf });
    if (!result) throw broken(m('srvcards.round.noReply'));
    if (result.nativeId) this.intakeBind(sessionId, result.nativeId);
    if (result.status !== 'succeeded') {
      throw broken(result.status === 'not_sent' ? m('srvcards.problem.notSent', result.reason ? pick(result.reason, result.reasonMsg) : m('srvcards.problem.unknownCause')) : m('srvcards.round.noReply'));
    }
    const body = String(result.result ?? '').trim().slice(0, INTAKE_LIMITS.suggestChars);
    check(body, m('srvcards.round.emptySuggest'));
    project = this.intakeOf(projectId);
    const target = project.intake.questions.find(x => x.id === questionId);
    if (!target) return project;
    delete target.suggesting;
    target.suggestions = [...(target.suggestions || []), { id: id(), text: body, at: this.now(),
      round: project.intake.round }].slice(-INTAKE_LIMITS.suggestKeep);
    this.store.transaction(() => {
      this.store.put('projects', project);
      this.store.event('project.intake_suggested', { projectId, questionId }, this.now());
    });
    return project;
  },
  suggestFailed(projectId, questionId, message) {
    const project = this.store.get('projects', projectId), q = project?.intake?.questions.find(x => x.id === questionId);
    if (!q) return;
    delete q.suggesting;
    kept(q, 'suggestError', message || m('srvcards.round.unknownError'), 300);
    this.store.put('projects', project);
    this.store.event('project.intake_suggest_failed', { projectId, questionId }, this.now());
  },
  // 확정 뒤 첫 목표 후보가 하나도 없고 이 접수로 시작한 목표도 없을 때 총괄에게 후보를 요청한다(모델 호출 1회, 전달 기록 kind intake_goals).
  requestFirstGoals(projectId) {
    check(!this.draining, m('srvcards.draining'), 409);
    const project = this.intakeOf(projectId), intake = project.intake;
    check(intake.status === 'confirmed', m('srvcards.round.confirmFirst'), 409);
    check(!(intake.firstGoals || []).length && !(intake.goalChoices || []).length, m('srvcards.round.hasCandidates'), 409);
    check(!this.store.all('runs').some(r => r.projectId === projectId), m('srvcards.round.hasGoals'), 409);
    check(!intake.goalsRequest && !hasCandidateRequest(this, projectId), m('srvcards.round.requesting'), 409);
    const session = reviveIfRestarted(this, this.session(intake.lead.sessionId));
    check(this.intakeSessionFree(session), busyMsg(session, '다시 누르세요'), 409);
    intake.goalsRequest = { at: this.now() };
    delete intake.goalsError;
    this.store.put('projects', project);
    this.store.event('project.intake_goals_requested', { projectId }, this.now());
    const job = this.requestFirstGoalsNow(projectId).catch(error => this.firstGoalsFailed(projectId, error.msg ?? error.message))
      .finally(() => { this.intakeCandidateJobs.delete(projectId); this.drainProjectChatQueue(); });
    this.intakeCandidateJobs.set(projectId, job);
    return project;
  },
  async requestFirstGoalsNow(projectId) {
    let project = this.intakeOf(projectId);
    const sessionId = project.intake.lead.sessionId, session = this.session(sessionId);
    const controller = new AbortController(), delivery = runlessDelivery(this, { id: id(), projectId, sessionId, session, kind: 'intake_goals', origin: {projectId,role:'lead',runId:null,runVersion:null}, body: goalsPrompt(project.intake, project) });
    delivery.requestedModel = requestedModel(session);
    const memorySent=prepareMemoryDelivery(this.memory,delivery,{projectId,purpose:'intake'});
    this.store.transaction(() => {
      this.store.put('deliveries', delivery);
      this.store.event('delivery.queued', { deliveryId: delivery.id, runId: null, kind: delivery.kind }, this.now());
    });
    const result = await this.oneShotSend({ delivery, sent: memorySent, session, controller, timeoutMs: INTAKE_LIMITS.suggestTimeoutMs, stream: m('srvcards.stream.firstGoals'), bind: true,
      running: { runId: null, kind: 'intake_goals', projectId } });
    if (result?.nativeId) this.intakeBind(sessionId, result.nativeId);
    const readOnlyDenied = result?.status === 'refused' && !result.providerFailed && result.denials?.length > 0
      && readOnlyOf(result)
      && String(result.result ?? '').trim() !== '';
    const usable = result?.status === 'succeeded' || readOnlyDenied;
    this.oneShotClose(delivery, { status: usable ? 'succeeded' : 'abandoned', result: maskSecrets(String(result?.result ?? '')).slice(0, 16000) || null,
      reason: usable ? null : intakeProblem(result, { timeoutMs: INTAKE_LIMITS.suggestTimeoutMs }).reason, ...(usable ? {} : { reasonMsg: intakeProblem(result, { timeoutMs: INTAKE_LIMITS.suggestTimeoutMs }).reasonMsg }), usage: result?.usage ?? null,
      finishedAt: this.now() }, { result, diagnostic: diagnosticOf });
    if (!usable) throw broken(intakeProblem(result, { timeoutMs: INTAKE_LIMITS.suggestTimeoutMs }).reasonMsg);
    const data = jsonReply(result.result), goals = Array.isArray(data?.firstGoals) ? data.firstGoals : null;
    check(goals, m('srvcards.round.goalFormat'));
    const clean = goals.slice(0, INTAKE_LIMITS.goals).map(cleanGoalUnit).filter(Boolean);
    check(clean.length, m('srvcards.round.noGoals'));
    const attached = project.intake.attachments?.length
      ? await this.readAttachments(projectId) : [];
    project = this.intakeOf(projectId);
    const sanitized = sanitizeIntakeGoals(clean, project.intake, attached, project);
    project.intake.firstGoals = sanitized;
    project.intake.goalChoices = sanitized.map((g, index) => ({
      id: id(),
      index,
      status: 'proposed',
      ...suggestionChoice(g, project.intake),
      ...(project.intake.planApprovalRequired === true && g.verifyCommand && !g.fromAttachment ? { verifyCommand: g.verifyCommand } : {})
    }));
    delete project.intake.goalsRequest;
    this.store.transaction(() => {
      this.store.put('projects', project);
      this.store.event('project.intake_goals_ready', { projectId, count: clean.length }, this.now());
    });
    return project;
  },
  firstGoalsFailed(projectId, message) {
    const project = this.store.get('projects', projectId);
    if (!project?.intake) return;
    delete project.intake.goalsRequest;
    kept(project.intake, 'goalsError', message || m('srvcards.round.unknownError'), 300);
    this.store.put('projects', project);
    this.store.event('project.intake_goals_failed', { projectId }, this.now());
  },
  intakeContinue(projectId) {
    this.intakeRound(projectId);
    return this.store.get('projects', projectId);
  },
  // 실패한 회차를 다시 시도한다(사용자가 누른 것). 보낸 적 없는 회차만 다시 보내므로 자동 재전송이 아니다.
  retryIntake(projectId) {
    check(!this.draining, m('srvcards.draining'), 409);
    check(!hasIntakeRound(this, projectId), m('srvcards.round.preparing'), 409);
    check(!this.intakeRebinding?.has(projectId), m('srvcards.round.saving'), 409);
    const project = this.intakeOf(projectId);
    check(project.intake.status === 'failed', m('srvcards.round.notFailed'), 409);
    project.intake.round = Math.max(0, project.intake.round - 1);
    project.intake.attempts = 0;
    this.store.put('projects', project);
    this.intakeRound(projectId);
    return this.store.get('projects', projectId);
  },
  // 확정 도중 서버가 죽으면 confirming으로 남아 결정함에서 사라지고 확정·고치기 모두 거절된다. 진행 중인 확정이 없으면 사양 확인 단계로 되돌린다.
  intakeRecoverStale() {
    for (const project of this.store.peekAll('projects')) {
      // 첫 목표 후보를 요청하던 중 서버가 죽으면 요청 표시가 남는다: 진행 중인 요청이 없으면 중단으로 표시한다(「다시 요청」으로 이어 간다).
      if (project.intake?.goalsRequest && !hasCandidateRequest(this, project.id)) this.firstGoalsFailed(project.id, m('srvcards.round.goalsInterrupted'));
      // 제안을 받던 중 서버가 죽으면 suggesting이 남는다: 진행 중인 제안이 없으면 중단으로 표시한다(받은 횟수는 그대로 센다).
      if (!hasSuggestRequest(this, project.id)) {
        for (const q of project.intake?.questions || []) if (q.suggesting) this.suggestFailed(project.id, q.id, m('srvcards.round.suggestInterrupted'));
      }
      if (project.intake?.status !== 'confirming' || this.intakeConfirming?.has(project.id)) continue;
      const fresh = this.store.get('projects', project.id);      // 고칠 때만 최신 복사를 읽는다(위 판단은 공유 행)
      fresh.intake.status = 'review';
      this.store.put('projects', fresh);
      this.store.event('project.intake_confirm_recovered', { projectId: project.id }, this.now());
    }
  },
};
