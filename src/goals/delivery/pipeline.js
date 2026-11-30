// 전달 파이프라인(구조 개선 1번, 첫 단계): 에이전트로 가는 모든 호출이 지나는 공통 길목의 시작.
// 이 단계에서는 동작을 바꾸지 않는다: (1) 전달 종류 표, (2) 읽기 전용 세션 모양을 만드는 한 곳, (3) 읽기 전용 발송 한 곳(`sendReadOnly`)만 둔다.
// 다음 단계에서 세션 선택·재시작 표식 복귀·재시도를 이 모듈로 옮긴다(docs/STRUCTURE-2026-11-25.md 1번).

// 종류별 차이: readOnly(읽기 전용 세션으로 보냄), perRun(목표에 묶인 전달: dispatch.js가 상태를 관리), oneShot(서버가 죽으면 확인하지 못한 채 닫는 보조 전달).
// 목표에 묶인 종류의 readOnly는 dispatch가 목표 상태로 정하므로 여기서는 null(호출하는 쪽이 정한다).
export const DELIVERY_KINDS = Object.freeze({
  work: { perRun: true, readOnly: null }, review: { perRun: true, readOnly: true }, decision: { perRun: true, readOnly: true }, nudge: { perRun: true, readOnly: null },
  verify: { perRun: true, readOnly: null }, resource_plan: { perRun: true, readOnly: null }, timetable_confirm: { perRun: true, readOnly: null },
  user_chat: { perRun: false, readOnly: true }, autopilot_next: { perRun: false, readOnly: true, oneShot: true },
  handoff_summary: { perRun: false, readOnly: true, oneShot: true }, intake_suggest: { perRun: false, readOnly: true, oneShot: true },
  intake: { perRun: false, readOnly: true, oneShot: true }, intake_goals: { perRun: false, readOnly: true, oneShot: true }, title_backfill: { perRun: false, readOnly: true, oneShot: true }, card_cleanup: { perRun: false, readOnly: true, oneShot: true },
  chat_bundle: { perRun: false, readOnly: true, oneShot: true }, chat_check: { perRun: false, readOnly: true, oneShot: true }
});

// 읽기 전용으로 보낼 세션의 모양(원래 세션 행은 바꾸지 않는다).
export const readOnlyView = session => ({ ...session, mode: 'read-only' });
// 보낼 세션: readOnly이면 읽기 전용 모양, 아니면 그대로.
export const sessionForSend = (session, readOnly) => (readOnly ? readOnlyView(session) : session);
// 읽기 전용 발송 한 곳. 돌려주는 값은 engine.deliverAgent와 같다.
export const sendReadOnly = (engine, session, delivery, options) => engine.deliverAgent(readOnlyView(session), delivery, options);

// 세션 선택의 첫 걸음: 재시작 표식만 있는 세션은 되살린 뒤 최신 행을 돌려준다(결함 43). 세션이 없으면 engine.session이 던진다.
export function readySession(engine, sessionId) { engine.reviveRestarted(sessionId);return engine.session(sessionId); }
// 이미 읽어 둔 세션 행에 같은 일을 한다: 되살렸으면 최신 행을, 아니면 받은 행을 그대로 돌려준다.
export function reviveIfRestarted(engine, session) {
  if (session.state === 'disconnected' && engine.reviveRestarted?.(session.id)) return engine.session(session.id);
  return session;
}
// 여러 세션을 한꺼번에(목표 재개 때).
export const reviveAll = (engine, sessionIds) => { for (const id of sessionIds) engine.reviveRestarted(id); };

// 재시도 정책 하나(결함 21): 읽기 전용 전달(리뷰·결정 안내)에서 도구 하나가 거절돼 전달이 통째로 refused가 된 경우, 읽기 도구만 쓰라는 안내를 붙여 한 번 다시 보낸다.
// 돌려주는 값: 새 outcome(재시도 조건이 아니면 받은 outcome 그대로).
export const DENIED_RETRY_NOTE = '\n\n[다시 보냅니다] 앞선 시도에서 도구 요청이 거절돼 답을 받지 못했습니다. 읽기 도구(Read·Grep·Glob)만 쓰고, 실행해서 확인해야 하는 것(명령 실행·해시 계산 등)은 하지 말고 「확인 못 함」이라고 적은 뒤 원래 요청의 형식대로 답하세요.';
export const DENIED_RETRY_NOTE_EN = '\n\n[Retry] A tool request was denied in the previous attempt, so no answer arrived. Use only the read tools (Read, Grep, Glob); do not do anything that has to be run to check it (running commands, computing hashes and so on), write “not verified” for it, and answer in the form of the original request.';
export const deniedRetryNote = (engine, delivery) => {
  const projectId = delivery.projectId ?? (delivery.runId ? engine.store.get('runs', delivery.runId)?.projectId : null);
  return projectText(projectId ? engine.store.get('projects', projectId) : null, DENIED_RETRY_NOTE, DENIED_RETRY_NOTE_EN);
};
// 도구 거절로 끝났는가(재시도 정책의 단일 조건, 1g): 구조화된 denials가 있으면 그것을 따르고, denials를 내지 않는 공급자(Codex exec 등)를 위해 이유 문구도 본다. 공급자 자체 실패(providerFailed)는 거절이 아니다.
import { m } from '../../../public/i18n/index.js';
import { projectText } from '../../core/reply-language.js';
import { toolDenied } from '../../core/failure.js';      // 정의는 core/failure.js(실패 분류 한 곳)
export { DENIED_REASON, toolDenied } from '../../core/failure.js';
export async function resendAfterDenial(engine, { key, delivery, outcome, sent, session, readOnly, signal, boundaryFailure, options }) {
  if (!(['review', 'decision'].includes(delivery.kind) && outcome?.status === 'refused' && toolDenied(outcome) && !signal?.aborted && !boundaryFailure)) return outcome;
  const again = { ...sent, body: `${sent.body}${deniedRetryNote(engine, delivery)}` };
  engine.recordStream(key, { type: 'supervisor', subtype: 'tool_denied_retry', summary: m('srvcards.stream.retry'), text: String(outcome.reason || '').slice(0, 300) });
  let next;
  try { next = await engine.deliverAgent(sessionForSend(session, readOnly), again, { ...options, onEvent: event => { if (event.kind === 'stream') engine.recordStream(key, event.entry); } }); }
  catch (error) { next = { status: 'not_sent', reason: error.message }; }
  if (next?.status === 'refused' && toolDenied(next)) {      // 앞부분은 REASON.reviewToolDenied와 같은 글자다(판정은 그 글자로 한다)
    const reason = m('srvgoals.delivery.deniedAgain', String(next.reason || '').slice(0, 200));
    next = { ...next, reason: String(reason), reasonMsg: reason };
  }
  return next;
}

export const oneShotKinds = () => Object.entries(DELIVERY_KINDS).filter(([, v]) => v.oneShot).map(([k]) => k);      // one-shot.js의 ONE_SHOT_KINDS와 같아야 한다(시험이 지킨다)

// 1e: dispatch.js에 흩어져 있던 같은 판정을 단계 함수로 모은다(동작 그대로).
// 하드웨어 예약을 거치는 종류(work·review·nudge)인가. `reserving`은 목표가 예약 실행인지(states.js)다.
export const RESERVED_KINDS = Object.freeze(['work', 'review', 'nudge']);
export const reservesHardware = (reserving, run, kind) => reserving(run) && RESERVED_KINDS.includes(kind);
// 공급자를 부르기 직전에 읽기 전용으로 강제할 전달인가(계획 요청·리뷰·리뷰 역할 세션·복구 결정 안내·방해금지 강제).
export const deliveryReadOnly = ({ quietForce, delivery, session, run }) => Boolean(quietForce || delivery.kind === 'resource_plan' || delivery.kind === 'review' || session.role === 'reviewer'
  || (delivery.kind === 'decision' && run.noProgressReview?.decisionId === delivery.id));

// 1f: 목표에 묶이지 않은(runless) 읽기 전용 전달 행의 공통 모양. 접수 3종·남은 일 확인(autopilot_next)·방해금지 총괄/리뷰가 같은 필드를 손으로 만들던 것을 한 곳으로 모은다(필드와 값은 그대로).
// origin: conversationOrigin(role 등), extra: 종류별 덧붙임(quietGeneration 등, 만든 뒤 순서대로).
// 대화·번들 질문 행도 같은 바탕(runlessBase)을 쓴다: 목표 없는 전달의 공통 필드. 상태·덧붙임은 종류마다 다르다.
export const runlessBase = (engine, { id, projectId, sessionId, session, kind, status = 'running' }) => ({
  id, runId: null, projectId, version: 0, sessionId, instance: session.instance, kind, status, evaluated: true, createdAt: engine.now(), attempts: [], result: null, inReplyTo: null
});
export const runlessDelivery = (engine, { id, projectId, sessionId, session, kind, origin, body, extra = {} }) => ({
  id, runId: null, projectId, version: 0, sessionId, instance: session.instance, kind, conversationOrigin: origin, body, status: 'running',
  createdAt: engine.now(), attempts: [], result: null, inReplyTo: null, evaluated: true, ...extra
});

// 결함 63: 재시작 표식만 있는 세션은 끊긴 것이 아니라 「쓸 때 다시 연결」 상태다. 선택 목록·검사가 이를 쓸 수 있는 세션으로 보는 순수 판정(진행 중 작업 여부는 되살릴 때 따로 본다).
export const restartReady = session => Boolean(session) && session.state === 'disconnected' && session.restartRecovered === true && !session.connectionIssue && session.transport === 'managed' && session.interface !== 'app';
export const usableSession = session => Boolean(session) && (['prepared', 'idle'].includes(session.state) || restartReady(session));
