// 결정함 답의 적용: 항목 종류(kind)마다 하나의 처리기. decisions.js는 항목을 모으고 이 표로 넘기기만 한다.
// 처리기는 (engine, item, option, note, services, payload)를 받아 기존 엔진 메서드를 부른다. 같은 처리를 하는 종류는 같은 처리기를 가리킨다.
import { Fault, check } from '../core/util.js';
import { guardedManual, manualRequiresGate } from '../relay/manual-gate.js';
import { manualArtifacts, prepareManualArtifacts } from './manual-artifacts.js';
import { readManualReport } from './manual-report.js';
import { isBoundedFix } from './fix-suggestion.js';
import { m } from '../../public/i18n/index.js';
import { projectText } from '../core/reply-language.js';

const needJoin = services => check(services.join, m('srvcards.apply.noJoin'), 409);
const needResources = engine => check(engine.resources, m('srvcards.apply.noResources'), 409);

const confirm = async (engine, item, option, note, services, payload) => {
  const { runId } = item;
  // 방해금지의 총괄 승인(결함 47): 결정함 항목에는 사용자가 결과 화면에서 본 파일·보고서 해시가 실리지 않는다. 승인 파일이나 보고서가 있으면 이 시점의 현재 값으로 채운다(본 결과 id seen 확인은 그대로 적용).
  if (services.quietLead && option === 'approve') {
    const run = engine.run(runId), fill = {};
    try { const manifest = manualArtifacts(run);if (manifest.hash && payload?.artifactHash === undefined) fill.artifactHash = manifest.hash; } catch { /* 검증 파일이 깨졌으면 아래에서 그대로 거절한다 */ }
    try { const report = readManualReport(engine, runId);if (report?.hash && payload?.reportHash === undefined) fill.reportHash = report.hash; } catch { /* 보고서를 못 읽으면 아래에서 그대로 거절한다 */ }
    if (Object.keys(fill).length) payload = { ...(payload || {}), ...fill };
  }
  const artifactToken = option === 'approve' ? await prepareManualArtifacts(engine, runId, payload?.artifactHash) : null, by = services.quietLead ? 'quiet-lead' : null;
  return manualRequiresGate(engine.store, engine.run(runId).projectId, engine.now())
    ? guardedManual(engine, { runId, criterionId: item.criterionId, passed: option === 'approve', detail: note,
      expectedDeliveryId: payload?.seen, expectedDecisionVersion: payload?.decisionVersion, expectedReportHash: payload?.reportHash, expectedArtifactHash: payload?.artifactHash, artifactToken, by })
    : engine.manual(runId, item.criterionId, option === 'approve', note, payload?.seen, payload?.reportHash, payload?.artifactHash, artifactToken, { by });
};
// 결정함의 클릭(총괄의 대신 결정이 아닌 것)은 사람의 재개다.
const byPerson = services => (services?.quietLead ? { by: 'quiet-lead' } : { human: true });
const connectionOrRecovery = (engine, item, option, services) => (option === 'stop' ? engine.change(item.runId, 'stop') : engine.change(item.runId, 'resume', byPerson(services)));
const intake = (engine, item, option, note, services, payload) => engine.applyIntakeDecision(item, option, note, payload, services);
const lateStart = (engine, item, option) => { needResources(engine);return engine.resources.scheduler.answerLateStart(item.lateStartId, option); };
const autopilot = (engine, item, option, note, services) => engine.applyAutopilotDecision(item, option, services);

// 시간 상한 때문에 막힌 목표: 30분을 더한 뒤 같은 「다시 시도」 경로로 재개한다(결함 72).
const retryExtended = (engine, runId, services) => {
  const run = engine.run(runId);
  engine.addRunTime(runId, { expectedVersion: run.version, expectedDuration: run.limits.durationMs });
  if (!services?.quietLead) engine.clearAccessBlock(engine.run(runId));      // 사람의 재개: 막힘 보고·무진척도 함께 비운다(결함 74)
  return engine.change(runId, 'resume', byPerson(services));
};
export const DECISION_APPLY = Object.freeze({
  accessneed: (engine, item, option, note, services, payload) => (option === 'deny' ? engine.denyNeeds(item.projectId, item.quietRecordId) : option === 'ack' ? engine.denyNeeds(item.projectId, item.quietRecordId, 'needs_acknowledged') : option === 'asklead' ? engine.askLeadAboutAccess(item, services) : engine.addNeedsAndRestart(item.projectId, item.quietRecordId, services, { picks: Array.isArray(payload?.ids) ? payload.ids : null, writes: Array.isArray(payload?.writes) ? payload.writes : [] })),      // 거절은 정책을 바꾸지 않고 카드만 닫는다(결함 60)
  continuationitem: (engine, item, option, note, services, payload) => engine.decideContinuationItem(item, option, payload, note, services),
  confirm,
  chataction: (engine, item, option, note, services) => engine.answerChatActionItem(item, option, services),      // 결함 56: 대화의 같은 카드와 같은 함수
  cardcleanup: (engine, item, option, note, services) => engine.answerCardCleanup(item, option, services),      // 쌓인 카드 정리 제안: 모두 닫기 또는 그대로 두기
  chatfail: (engine, item, option) => engine.answerChatFail(item, option),      // 적용하지 못한 사용자 지시: 다시 시도 또는 버림
  // fix: 방해금지 중 총괄이 권장안·선택지로 정한 수정 지시를 목표에 덧붙여 진행한다
  decision: (engine, item, option, note, services) => (option === 'fix' ? engine.applyDecisionFix(item.runId, note, services) : engine.change(item.runId, option, services.quietLead ? { by: 'quiet-lead' } : { human: true })),
  connection: (engine, item, option, note, services) => connectionOrRecovery(engine, item, option, services),
  recovery: (engine, item, option, note, services) => {
    if (option === 'resume' && item.lostDeliveries?.length) {      // 결과를 모르는 요청을 닫는 것은 사람의 클릭만(결함 98)
      check(!services?.quietLead, m('srvcards.apply.userCloses'), 403);
      for (const key of item.lostDeliveries) {
        if (engine.store.get('deliveries', key)?.status !== 'uncertain') continue;
        const note = projectText(engine.store.get('projects', engine.store.get('runs', item.runId)?.projectId ?? item.projectId), '서버가 꺼져 결과를 받지 못한 요청을 사용자가 닫고 이어 가기로 했습니다.', 'The server stopped before the result arrived; the user closed this request and chose to continue.');
        const closed = engine.reconcile(key, 'abandon', note);
        engine.store.put('deliveries', { ...closed, interrupted: true });
      }
    }
    return connectionOrRecovery(engine, item, option, services);
  },
  blocked: (engine, item, option, note, services) => (option === 'review_recovery' ? (services?.quietLead || engine.markStartedByUser(item.runId), engine.startNoProgressReview(item.runId)) : option === 'fix'
    ? engine.fixGoal(item.runId, note, { consumeBoundedFix: isBoundedFix(note?.trim()), explicit: !services?.quietLead })
    : option === 'retry_extend' ? retryExtended(engine, item.runId, services)
    : (option !== 'stop' && !services?.quietLead && engine.clearAccessBlock(engine.run(item.runId)), engine.change(item.runId, option === 'stop' ? 'stop' : 'resume', byPerson(services)))),
  limit: (engine, item) => engine.extend(item.runId),
  uncertain: (engine, item, option, note) => (option === 'recover' ? engine.recoverReply(item.deliveryId) : engine.reconcile(item.deliveryId, option, note)),
  approvalgroup: (engine, item, option, note, services, payload) => engine.answerApprovalGroup(item, option, payload, services),
  hardstop: (engine, item, option, note, services) => (option === 'drop' ? engine.dropHardStop(item.runId, { at: item.stopAt }, services) : engine.allowHardStopOnce(item.runId, { at: item.stopAt }, services)),
  approvalexpired: (engine, item) => { engine.approvals.dismissExpired(item.approvalId);return { dismissed: true }; },
  approval: (engine, item, option, note, services) => {
    if (option === 'always') return engine.approveAlways(item.approvalId, services);      // 그 프로젝트의 정확히 같은 명령만(WO-12)
    engine.approvals.answer(item.approvalId, option);      // 이미 끝난 요청이면 409 "이미 처리됐습니다."
    return { accepted: option === 'accept' };
  },
  certificate: (engine, item, option, note, services) => {
    needJoin(services);
    const address = typeof item.certificateAddress === 'string' && item.certificateAddress ? { address: item.certificateAddress } : {};
    return services.join.host.setupHost(address, { force: true });      // 사용자가 결정함에서 누른 것이 확인이다
  },
  appcontext: (engine, item) => engine.reconnect(item.sessionId),      // 앱 연결을 읽기 전용으로 다시 확인한다(모델을 부르지 않는다). 아직 낡았으면 같은 안내와 함께 오류가 난다.
  reconnect: (engine, item, option, note, services) => { needJoin(services);return services.join.client.retryNow(); },
  release: (engine, item) => { needResources(engine);return engine.resources.timetable.releaseReservation(item.releaseId); },
  latestart: lateStart,
  busyhold: lateStart,
  intake, intakesetup: intake, intakeround: intake, intakespec: intake, intakefail: intake, intakegoal: intake, intakenogoals: intake, intakeplan: intake,
  rolechange: (engine, item, option) => engine.applyRoleChangeDecision(item, option),
  autocontinue: autopilot,
  autonight: autopilot,
  access: (engine, item, option, note, services) => engine.decideAccess(item.projectId, item.grantId, option, services),
  join: (engine, item, option, note, services) => {
    needJoin(services);
    return option === 'approve' ? services.join.host.approve(item.requestId) : services.join.host.reject(item.requestId);
  }
});

// 항목 하나의 답을 적용한다. 처리기가 없는 종류는 여기서 답할 수 없다(409).
export function applyDecisionItem(engine, item, option, note, services, payload) {
  const handler = Object.hasOwn(DECISION_APPLY, item.kind) ? DECISION_APPLY[item.kind] : null;
  if (!handler) throw new Fault(m('srvcards.apply.notHere'), 409);
  return handler(engine, item, option, note, services, payload);
}
