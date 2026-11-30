import { outsideReadsView } from '../goals/outside-files.js';
import { runTitle } from '../goals/plain-report.js';
import { connectionCapabilities } from '../agents/providers/index.js';
// Browser read models. Raw responses remain available only through explicit detail reads.
import { hash } from '../core/util.js';
import { maskSecrets } from '../core/diagnostics.js';
import { autonomyPolicySummary } from '../goals/autonomy-policy.js';
import { criterionRevision } from '../goals/criterion-revision.js';
import { actorFrom } from '../core/actor.js';
const privateKey = key => /^(?:credential(?:Hash)?|token|csrf|password|env|authorization|secret|api[_-]?key|accessToken)$/i.test(key);
const RAW = new Set(['body', 'sentBody', 'result', 'lastResult', 'diagnostic', 'commandLog', 'stdout', 'stderr',
  'raw', 'prompt', 'excerpt', 'reviewFeedback', 'leadSummary', 'credentialHash', 'token', 'csrf', 'password', 'env']);
export function overviewValue(value, key = '') {
  if (typeof value === 'string') {
    const masked = maskSecrets(value);
    return masked.slice(0, ['goal','description','requirement','notes','instructions'].includes(key) ? 16000 : 4096);
  }
  if (Array.isArray(value)) return value.map(item => overviewValue(item,key));
  if (!value || typeof value !== 'object') return value;
  return Object.fromEntries(Object.entries(value).filter(([key]) => !RAW.has(key) && !privateKey(key)).map(([key, item]) => [key, overviewValue(item,key)]));
}
const line = (value, size = 240) => maskSecrets(String(value ?? '')).replace(/\s+/g,' ').trim().slice(0,size);
export function deliverySummary(row) {
  const { _excerpt, _ssh, _networkError, _agentClaim, summary, reason, hardwareExecution, ...rest } = row;
  const excerpt = line(String(_excerpt || '').replace(/```[\s\S]*?```/g, ''), 220);
  const shaped = summary && (summary.conclusion || summary.next || summary.state)
    ? { conclusion: line(summary.conclusion), next: line(summary.next), state: line(summary.state, 40), auto: false }
    : excerpt ? { conclusion: excerpt, next: null, state: null, auto: true } : null;
  return { ...rest, hasResult: Boolean(rest.hasResult), reason: line(reason, 400), summary: shaped, overview: true,
    hardwareExecution: hardwareExecution ? { state: hardwareExecution.state, executionId: hardwareExecution.executionId } : undefined,
    networkEvidence: { sshAttempted: Boolean(_ssh), toolBlocked: Boolean(_ssh && _networkError), agentClaim: Boolean(_ssh && !_networkError && _agentClaim) } };
}
const DETAIL_FIELDS = ['id', 'runId', 'projectId', 'sessionId', 'kind', 'status', 'version', 'createdAt', 'finishedAt', 'inReplyTo',
  'reason', 'body', 'sentBody', 'result', 'summary', 'usage', 'diagnostic', 'commandLog', 'authSource', 'hardwareExecution', 'memoryContext',
  'requestedModel', 'actualModel', 'telemetry', 'resultPacket', 'resultSource'];
const cleanText = value => {
  if (typeof value === 'string') return maskSecrets(value);
  if (Array.isArray(value)) return value.map(cleanText);
  if (!value || typeof value !== 'object') return value;
  return Object.fromEntries(Object.entries(value).filter(([key]) => !privateKey(key))
    .map(([key,item]) => [key,cleanText(item)]));
};
export function deliveryDetail(delivery, options = {}) {
  const redact = actorFrom(options).redact;
  const fields = DETAIL_FIELDS.flatMap(key => [key, `${key}Msg`]).filter(key => !redact || !['diagnostic','commandLog','authSource','telemetry','resultPacket','resultSource'].includes(key));
  const out = Object.fromEntries(fields.filter(key => delivery[key] !== undefined).map(key => [key, cleanText(delivery[key])]));
  if(redact&&delivery.handoffManifest) delete out.sentBody;
  if (delivery.hardwareExecution) out.hardwareExecution = Object.fromEntries(['state','executionId','bindingId','reservationId','startedAt','finishedAt','exitCode']
    .filter(key => delivery.hardwareExecution[key] !== undefined).map(key => [key, cleanText(delivery.hardwareExecution[key])]));
  if (delivery.summary) out.summary = Object.fromEntries(['conclusion','next','state'].filter(key => delivery.summary[key] !== undefined)
    .map(key => [key,line(delivery.summary[key],key === 'state' ? 40 : 240)]));
  return { ...out, detailVersion: hash(JSON.stringify(delivery)), attempts: (delivery.attempts || []).map(a => ({ at: a.at, status: a.status })) };
}
// Entity allowlists are the primary projection; raw-key removal is a second defence for nested legacy metadata.
// 문장 칸에는 키 칸(<필드>Msg·Msgs, docs/I18N.md)이 따라 나간다.
const pick = (value, fields) => overviewValue(Object.fromEntries(fields.flatMap(key => [key, `${key}Msg`, `${key}Msgs`]).filter(key => value?.[key] !== undefined).map(key => [key,value[key]])));
export { criterionRevision };      // 정의는 goals/criterion-revision.js(목표 쪽 규칙이라 goals가 가진다)
const RUN = ['id','version','goal','description','workMode','projectId','sessionId','coordinatorId','reviewerId','workerId','workerNativeId','workerHostId',
  'cwd','status','reason','quietActive','createdAt','startedAt','pausedAt','pausedMs','waitSince','userWaitMs','folderWaitSince','folderWaitMs','seq','iteration','messages','noProgress','limits','nudge','autoContinue','delegateDecisions',
  'decisionFlow','decisionNotice','decisionRequested','reviewedIteration','askApprovals','lastDeliveryId','changedFiles','connectionCheck','waitingOn','handoffIssue','requiresReservation',
  'reservationSkipped','accessNarrowed','revisionPending','quietDeciding','resourcePlan','rolesAuto','pauseCheckpoint','projectPause','restartRecovery','handoff','evidenceSeq','reviewPolicy','reviewPending'];
export function runSummary(run) {
  const out = pick(run, RUN);
  out.title = runTitle(run);      // 사용자용 짧은 제목(총괄이 준 제목, 없으면 원문에서 번호·약어를 걷어 낸 임시 제목). 원문 목표(goal)는 그대로 둔다
  if(run.noProgressReview) out.noProgressReview=pick(run.noProgressReview,['stage','reviewStatus','reviewVerdict','followupStatus','finalReviewStatus']);
  out.criteria = (run.criteria || []).map(c => ({ ...pick(c,['id','label','type','status','required','evaluator', ...(c.type === 'file' ? ['path'] : [])]), detailVersion: criterionRevision(c), evidenceCount: (c.evidence || []).length,
    evidence: (c.evidence || []).slice(-8).map(e => ({ ...pick(e,['source','at','version','passed','hash','deliveryId','path']), detail: line(e.detail,320) })) }));
  return out;
}
const PROJECT = ['userPause','id','name','language','createdAt','updatedAt','lastActivityAt','quietTransition','titleEdited','titleRevisions','roles','roleChange','roleChanges','autopilot','paused','access',
  'continuation','completion','completionProposal','completionHistory','userGuidance'];
const INTAKE = ['status','requirement','folder','lead','round','attempts','revision','confirmedAt','startedAt','keyword','spec','sources','questions','files',
  'firstGoals','goalChoices','error','goalsError','goalsRequest','notices','planDeferred','planApproval','planApprovalRequired','attachmentOnly',
  'attachments','attachmentErrors','attachmentUploads','requirementRevisions','codebaseProfile'];
export function projectSummary(project) {
  const out = pick(project,PROJECT);
  out.autonomyPolicy = autonomyPolicySummary(project);      // revision과 항목 수만(본문은 내지 않는다)
  if (project.quietLoop?.itemId && project.quietMode?.enabled===true && project.quietMode.state==='running' && project.quietLoop.generation===project.quietMode.generation) out.quietLoop=pick(project.quietLoop,['kind','stage','round','since','title']);      // 지금 처리 중인 대신 결정(화면의 진행 표시용, 본문 없음)
  if (project.quietRecord) out.quietRecord=pick(project.quietRecord,['resumeOpen','confirmOpen']);      // 방해금지 기록의 미처리 개수(본문은 내지 않는다)
  if (project.quietStall?.shown === true && project.quietMode?.enabled === true) out.quietStall=pick(project.quietStall,['since','reason','kind']);      // 보류된 계획만 남아 멈춘 것으로 보일 때(10분 넘게)
  if (project.quietMode) out.quietMode=pick(project.quietMode,['enabled','policyRevision','startedAt','endedAt','state','idleReason','generation']);
  if (project.roles) out.roleConfigVersion = hash(JSON.stringify([project.roles, project.intake?.lead, project.intake?.revision]));
  if (project.intake) {
    out.intake = pick(project.intake,INTAKE);
    if (project.intake.outsideReads?.length) out.intake.outsideReads = outsideReadsView(project.intake);      // 원본 경로는 내지 않는다
    if (project.intake.failure) out.intake.failure = { ...pick(project.intake.failure,['at','round','attempt','kind','status','code','reason','hint','lead','denials','deniedMore']),
      excerpt: line(project.intake.failure.excerpt,220) };
  }
  return out;
}
const SESSION = ['id','name','provider','role','instructions','model','effort','mode','cwd','interface','transport','connection','state','nativeId','instance',
  'connectionCapabilities','revision','createdAt',
  'createdFor','updatedAt','capability','connectionIssue','identitySource','authMode','registration','terminalSince','appUrl','appHostId','requestedId','removedAt','restartRecovered','archivedAt','chatFor'];
export function sessionSummary(session) {
  const out = { ...pick(session,SESSION), connectionCapabilities: connectionCapabilities(session) };
  if (session.connectionTest) {
    out.connectionTest = pick(session.connectionTest,['id','status','phase','forRun','modelCalls','startedAt','finishedAt','reason','checkpoint','interrupted']);
    const readiness = session.connectionTest.readiness;
    if (readiness) out.connectionTest.readiness = { ...pick(readiness,['provider','canTest','checkedAt']),
      checks: (readiness.checks || []).map(c => ({ ...pick(c,['id','label','status']), detail: line(c.detail,400), ...(c.detailMsg ? { detailMsg: overviewValue(c.detailMsg) } : {}) })) };
  }
  return out;
}
const SERVER_BUILD = Date.now();      // 이 서버 프로세스가 뜬 때: 열려 있는 화면이 서버가 새로 배포됐는지 알아보는 표지
export function stateOverview(state) {
  const out = pick(state,['journalStorage','journal','runInfo','progress','capacity','pauses','cursor','events','adapters','observation','resources','resourceHost',
    'runtimeContext','lifecycle','lastStop','platform','defaultCwd','helperPath','home','disabledProviders']);
  if (out.resources?.executions) out.resources.executions = state.resources.executions.map(e => ({
    ...pick(e,['executionId','executorId','reservationId','state']), hasVerification: Boolean(e.verification) }));
  return { ...out, serverBuild: SERVER_BUILD, decisionSnapshot:state.decisionSnapshot, projection: 'summary', runs: state.runs.map(runSummary), projects: state.projects.map(projectSummary),
    sessions: state.sessions.map(sessionSummary), archivedSessions: state.archivedSessions.map(sessionSummary), deliveries: state.deliveries };
}
export function criterionDetail(criterion) {
  const fields = ['id','type','label','status','required','evaluator','path','contains','pattern','min','max','command','args','cwd','timeoutMs','sha256','target','operator','unit','evidence'];
  return cleanText(Object.fromEntries(fields.filter(key => criterion[key] !== undefined).map(key => [key,criterion[key]])));
}
