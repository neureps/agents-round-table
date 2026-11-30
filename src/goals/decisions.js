import { deniedWords } from '../../public/shared/denied-words.js';
import { allowableStop } from './hard-stop-pass.js';
import { needsGap } from './quiet/needs.js';
import { executionEnded } from './states.js';
import { applyQuietNotificationPolicy } from './quiet-notifications.js';
import { prepareManualArtifacts } from './manual-artifacts.js';
// 결정함: 사용자가 답해야 하는 일을 서버가 한 곳에서 계산한다(WO-4 ①).
// 화면·알림이 같은 목록을 쓰고, 답은 POST /api/decisions/answer 하나로 받아 기존 엔진 메서드를 부른다.
// decisionItems는 입력만 읽는 순수 함수이고 목표·전달을 한 번씩만 훑는다(O(목표+전달)). 알림 문구는 kind 문구와 개수만 쓴다.
import { Fault, check, text } from '../core/util.js';
import { guardedManual,manualReceipt,manualRequiresGate } from '../relay/manual-gate.js';
import { maskSecrets } from '../core/diagnostics.js';
import { recoveryCandidate, scopeHash } from './no-progress-review.js';
import { terminal, referencesReleased } from './states.js';
import { decisionSession, runSessionIds } from './run-sessions.js';
import { APP_MISSING, SERVICE_RESTART } from '../agents/providers/codex-desktop.js';
import { Timetable } from '../hardware/timetable.js';
import { APPROVAL_POLICY } from './agent-approvals.js';
import { planOf } from '../hardware/honor/lifecycle.js';
import { settings as timetableSettings } from '../hardware/shared-hardware.js';
import { pendingDecision } from '../../public/shared/decision-pending.js';
import { BOUNDED_FIX, BOUNDED_FIX_EN, isBoundedFix, boundedFixUsed, currentRecoveryQuestion } from './fix-suggestion.js';
import { oneLine, firstLine as firstLineOf } from '../core/text.js';
import { transition } from './run-state.js';
import { applyDecisionItem } from './decision-apply.js';
import { plainItem, numberedTitle } from './plain-report.js';
import { addQuietOptions, lockQuietItems, heldByLoop } from './quiet/run-policy.js';
import { hasAppReplyRecovery } from '../agents/providers/index.js';
import { actorFrom } from '../core/actor.js';
import { autoRecoverable } from './restart-policy.js';
import { require as requirePermission, allow } from '../core/permissions.js';
import { isNoProgressStop, isTimeLimitPause } from '../core/reason-codes.js';
import { m, setMsg, render, isMsg } from '../../public/i18n/index.js';
import { clipKeep } from '../core/clip-msg.js';
import { inEnglish, projectText } from '../core/reply-language.js';
import { canAutoResume, autoStartHeld, pausedByUser, heldFault } from './run-lifecycle.js';

// 알림에 쓰는 종류별 문구. 목표 제목·문장·경로·명령은 넣지 않는다(WO-4 (b)).
// 이 목표의 마지막 성공 전달 결과의 첫 줄(120자). 결정함 요약에 쓴다.
const oneLineText = text => oneLine(text, 120);
const firstLine = text => firstLineOf(text, 120);
const recoveryText = (value, limit) => maskSecrets(String(value ?? '')).slice(0,limit);
const recoveryAdvice = notice => ({ recommendation:recoveryText(notice?.recommendation,2000) || null, nextAction:recoveryText(notice?.nextAction,2000) || null,
  alternatives:(Array.isArray(notice?.options) ? notice.options : []).slice(0,6).map(o=>({label:recoveryText(o?.label,200),impact:recoveryText(o?.impact,1000)})) });
// 화면 언어(docs/I18N.md 3절): say는 앱이 만든 문장, carry는 다른 곳의 문장(키가 그 문장과 맞을 때만 함께), pick은 그 문장을 다른 문장의 값으로 넣을 때.
const say = (field, msg) => setMsg({}, field, msg);
const matches = (value, msg) => isMsg(msg) && render(msg, 'ko') === value;
const carry = (field, value, msg) => ({ [field]: value, ...(matches(value, msg) ? { [`${field}Msg`]: msg } : {}) });
const pick = (value, msg) => (matches(value, msg) ? msg : String(value ?? ''));
// 잘라 쓰는 문장: 잘려도 화면 언어로 읽히게 키를 함께 보낸다(core/clip-msg.js).
const cut = (field, msg, max) => { const shown = clipKeep(String(msg).slice(0, max), msg);return isMsg(shown) ? say(field, shown) : { [field]: shown }; };
// 한 줄 요약에 넣는 명령: 잘렸으면(길거나 여러 줄) 「…」를 붙인다.
const shortCommand = value => { const text = String(value || ''), first = text.split('\n')[0];return first.length > 60 || text.includes('\n') ? `${first.slice(0, 60)}…` : first; };
const narrowed = run => (run.accessNarrowed?.commands?.length ? setMsg({}, 'narrowed', m('srvcards.card.narrowed', m('srvcards.comma', ...deniedWords(run.accessNarrowed).map(([key, value]) => m(key, value))))) : {});

export const KIND_PHRASE = {
  confirm: '확인할 결과가 있습니다', approval: '실행 허가를 기다리는 요청이 있습니다', approvalgroup: '실행 허가를 기다리는 요청이 있습니다', approvalexpired: '답이 없어 거절한 허가 요청이 있습니다', hardstop: '허용을 기다리며 멈춘 목표가 있습니다',
  decision: '결정할 일이 있습니다', uncertain: '확인할 전달이 있습니다', connection: '연결 확인이 필요합니다',
  blocked: '막힌 목표가 있습니다', limit: '한도에 도달한 목표가 있습니다', permission: '앱에서 권한 확인이 필요합니다', release: '반납 확인이 필요합니다', latestart: '시작하지 않은 예약을 확인해야 합니다',
  busyhold: '사용 중으로 보이는 예약에 답이 없습니다',
  join: '합류 요청이 있습니다', appcontext: '앱 연결을 새로 해야 합니다', reconnect: '주관 기기에 다시 연결하지 못했습니다', certificate: '주관 기기 인증서가 곧 만료됩니다',
  recovery: '복구 대기 중인 목표가 있습니다', followup: '후속 목표가 없습니다', remote: '다른 기기에서 확인할 일이 있습니다',
  access: '이 프로젝트에 접근을 허용할지 정하세요', 
  intakesetup: '새 프로젝트의 총괄과 폴더를 정하세요', intake: '새 프로젝트에 답할 질문이 있습니다', intakeround: '새 프로젝트 질문을 정리할 수 있습니다', intakespec: '새 프로젝트 사양을 확정할 수 있습니다',
  intakefail: '새 프로젝트 질문 만들기가 멈췄습니다', intakenogoals: '새 프로젝트의 첫 목표 후보가 없습니다', intakegoal: '새 프로젝트의 첫 목표를 승인할 수 있습니다',
  chatfail: '적용하지 못한 지시가 있습니다', cardcleanup: '더 할 일이 없어 보이는 카드가 있습니다', chataction: '대화로 맡긴 지시를 눌러 적용할 수 있습니다', rolechange: '프로젝트 역할 바꾸기를 확인해야 합니다', autocontinue: '자동 진행이 예산에서 멈췄습니다', autonight: '밤 동안 자동 진행을 쉬고 있습니다'
};
const ORDER = Object.keys(KIND_PHRASE);
// 결정함 한 줄 요약에 쓰는 같은 문구의 키(KIND_PHRASE는 알림이 그대로 쓴다).
const KIND_MSG = {
  confirm: () => m('srvcards.kind.confirm'), approval: () => m('srvcards.kind.approval'), approvalgroup: () => m('srvcards.kind.approval'), approvalexpired: () => m('srvcards.kind.approvalexpired'), hardstop: () => m('srvcards.kind.hardstop'),
  decision: () => m('srvcards.kind.decision'), uncertain: () => m('srvcards.kind.uncertain'), connection: () => m('srvcards.kind.connection'),
  blocked: () => m('srvcards.kind.blocked'), limit: () => m('srvcards.kind.limit'), permission: () => m('srvcards.kind.permission'), release: () => m('srvcards.kind.release'), latestart: () => m('srvcards.kind.latestart'),
  busyhold: () => m('srvcards.kind.busyhold'), join: () => m('srvcards.kind.join'), appcontext: () => m('srvcards.kind.appcontext'), reconnect: () => m('srvcards.kind.reconnect'), certificate: () => m('srvcards.kind.certificate'),
  recovery: () => m('srvcards.kind.recovery'), followup: () => m('srvcards.kind.followup'), remote: () => m('srvcards.kind.remote'), access: () => m('srvcards.kind.access'),
  intakesetup: () => m('srvcards.kind.intakesetup'), intake: () => m('srvcards.kind.intake'), intakeround: () => m('srvcards.kind.intakeround'), intakespec: () => m('srvcards.kind.intakespec'),
  intakefail: () => m('srvcards.kind.intakefail'), intakenogoals: () => m('srvcards.kind.intakenogoals'), intakegoal: () => m('srvcards.kind.intakegoal'),
  chatfail: () => m('srvcards.kind.chatfail'), cardcleanup: () => m('srvcards.kind.cardcleanup'), chataction: () => m('srvcards.kind.chataction'), rolechange: () => m('srvcards.kind.rolechange'), autocontinue: () => m('srvcards.kind.autocontinue'), autonight: () => m('srvcards.kind.autonight')
};
const LIMIT_LABEL = { time: () => m('srvcards.limit.time'), iterations: () => m('srvcards.limit.iterations'), messages: () => m('srvcards.limit.messages') };
// 한도를 늘릴 때 한 번에 더하는 양과 목표 등록 때와 같은 상한(src/goals/goals.js createRun의 integer 범위).
export const EXTEND = {
  time: { step: 60 * 60000, cap: 1440 * 60000, label: '시간 상한' },
  iterations: { step: 10, cap: 100, label: '반복 상한' },
  messages: { step: 30, cap: 300, label: '전체 요청 수 상한' }
};
const LIMIT_KEY = { time: 'durationMs', iterations: 'iterations', messages: 'messages' };

// 이 목표가 실제로 도달한 한도 종류(시간·반복·요청 수). 도달하지 않은 한도는 늘리지 않는다.
export function reachedLimits(run, elapsed) {
  const out = [];
  if (run.startedAt !== null && elapsed >= run.limits.durationMs) out.push('time');
  if (run.iteration >= run.limits.iterations) out.push('iterations');
  if (run.messages >= run.limits.messages) out.push('messages');
  return out;
}
const amount = (kind, value) => kind === 'time' ? m('srvcards.limit.minutes', Math.round(value / 60000)) : m('srvcards.limit.times', value);
const grownList = (kinds, before, after) => m('srvcards.comma', ...kinds.map(kind => m('srvcards.limit.grow', LIMIT_LABEL[kind](), amount(kind, before[LIMIT_KEY[kind]]), amount(kind, after[LIMIT_KEY[kind]]))));

const choice = (id, label, textMode = 'none', confirm = false) => ({ id, ...say('label', label), text: textMode, ...(confirm ? { confirm: true } : {}) });
const STOP = choice('stop', m('srvcards.option.stop'), 'none', true);      // 되돌릴 수 없어 화면이 한 번 더 확인한다
const CONTINUE_BLOCKED_MSG = m('srvcards.limit.agentBusy'), CONTINUE_BLOCKED = String(CONTINUE_BLOCKED_MSG);

// 반납 확인(사용자 확인)이 필요한 약속 기반 예약. public/views/render-releases.js의 needsRelease와 같은 판정이다(동등성 테스트가 지킨다).
export function needsRelease(entry, readOnly = false) {
  if (readOnly || entry?.type !== 'agent' || entry.mode !== 'honor') return false;
  return entry.phase === 'unconfirmed' || entry.status === 'uncertain' || (entry.warnings || []).some(w => w.code === 'overrun');
}
// 시작 통보가 없어 사용자에게 묻는 약속 기반 예약(주관 기기). 질의 종류: start("정말 쓸까요?"), busy(하드웨어가 사용 중으로 보임).
// 같은 계획(묶음)의 질의는 한 건으로 묶는다(공유 하드웨어가 둘인 계획도 결정함에는 한 건): 대표 예약의 id로 답하면 묶음 전체에 적용된다.
// 대표는 보류 → 사용 중 질문 → 일반 질문 순으로 급한 것이다.
export function lateStartWaits(snapshot) {
  const hardware = id => (snapshot.resources || []).find(r => r.id === id);
  const rank = r => r.honor.startQuery.held === true ? 0 : r.honor.startQuery.kind === 'busy' ? 1 : 2;
  const plans = new Map();
  for (const r of snapshot.reservations || []) {
    if (r.mode !== 'honor' || !r.honor?.startQuery || !['reserved', 'running', 'uncertain'].includes(r.status)) continue;
    const key = `${r.taskId}\0${planOf(r)}`;
    plans.set(key, [...(plans.get(key) || []), r]);
  }
  return [...plans.values()].map(rows => {
    const head = [...rows].sort((a, b) => rank(a) - rank(b))[0];
    return { id: head.id, taskId: head.taskId ?? null, plan: `${head.taskId}:${planOf(head)}`, ids: rows.map(r => r.id), kind: head.honor.startQuery.kind,
      purpose: head.request?.purpose || '',
      hardware: [...new Set(rows.map(r => hardware(r.resourceId)?.name || ''))].filter(Boolean).join(', '),
      canDefer: rows.every(r => !r.honor.deferred), held: head.honor.startQuery.held === true };
  });
}
export function releaseReason(entry) {
  if (entry.status === 'uncertain') return '서버가 다시 시작돼 사용 상태를 확인하지 못했습니다. 하드웨어를 직접 확인하고 반납됐으면 확인하세요.';
  if ((entry.warnings || []).some(w => w.code === 'overrun')) return '약속한 구간이 끝났는데 반납이 없습니다. 다음 예약은 반납 확인까지 기다립니다.';
  return '에이전트가 끝났다고 했지만 반납을 확인하지 못했습니다. 하드웨어가 비었는지 확인하고 반납됐으면 확인하세요.';
}
// releaseReason의 문장(화면의 render-releases.js와 같은 글자)에 붙이는 키.
const releaseReasonMsg = reason => [m('srvcards.release.uncertain'), m('srvcards.release.overrun'), m('srvcards.release.unconfirmed')].find(msg => String(msg) === reason) ?? reason;
export function releaseWaits(view) {
  if (!view || view.readOnly) return [];
  return (view.hardware || []).flatMap(hardware => (hardware.entries || []).filter(entry => needsRelease(entry, view.readOnly))
    .map(entry => ({ id: entry.id, taskId: entry.taskId ?? null, purpose: entry.purpose || '', hardware: hardware.name || '', reason: releaseReason(entry) })));
}

// 열려 있는(종료되지 않은) 목표가 쓰는 에이전트: 에이전트 id → [{ id: 목표 id, as: 'coordinator' | 'worker' }]. 총괄·실행만 센다
// (리뷰는 여러 목표가 함께 쓸 수 있다).
export function usageOf(runs) {
  const usedBy = new Map();
  usedBy.reviewers = new Map();
  for (const run of runs) {
    if (terminal.has(run.status)) continue;
    if (run.reviewerId) (usedBy.reviewers.get(run.reviewerId)
      || usedBy.reviewers.set(run.reviewerId, []).get(run.reviewerId)).push(run.id);
    const roles = run.coordinatorId ? [[run.sessionId, 'worker'], [run.coordinatorId, 'pair-coordinator']]
      : [[run.sessionId, 'coordinator'], [run.workerId, 'worker']];
    for (const [key, as] of roles) {
      if (key) (usedBy.get(key) || usedBy.set(key, []).get(key)).push({ id: run.id, as });
    }
  }
  return usedBy;
}
// 목표(만들 목표 또는 이어 갈 목표)가 쓰려는 에이전트의 충돌 하나를 코드로 돌려준다(없으면 null). createRun과 extend가 이 한 함수를 쓴다.
// 에이전트(총괄·실행·리뷰)가 모두 있고 수정 중이 아니어야 하며, 총괄은 다른 열린 목표의 총괄·실행이 아니어야 하고,
// 실행은 다른 열린 목표가 쓰고 있지 않아야 한다(리뷰는 공유 가능). 검사 순서가 코드의 우선순위다.
export function agentConflict(run, { has, usedBy, editing = new Set() }) {
  for (const key of runSessionIds(run)) if (key && !has(key)) return 'missing';
  for (const key of runSessionIds(run)) if (key && editing.has(key)) return 'editing';
  const others = key => (key ? (usedBy.get(key) ?? []).filter(use => use.id !== run.id) : []);
  if (run.coordinatorId && runSessionIds(run).some(key => others(key).length
    || (usedBy.reviewers?.get(key) || []).some(id => id !== run.id))) return 'coordinator-used';
  if (others(run.reviewerId).some(use => use.as === 'pair-coordinator')) return 'coordinator-used';
  if (others(run.sessionId).some(use => ['coordinator', 'pair-coordinator'].includes(use.as))) return 'coordinator-used';
  if (others(run.sessionId).some(use => use.as === 'worker')) return 'coordinator-is-worker';
  if (others(run.workerId).length) return 'worker-used';
  return null;
}
// 이어 갈 수 없으면 이유 문구를, 있으면 null을 돌려준다(extend와 결정함 카드가 쓴다).
export function continueBlock(run, context) {
  return agentConflict(run, context) ? CONTINUE_BLOCKED : null;
}
// 한도를 늘리는 계획(순수): 도달한 한도 종류, 늘리기 전·후 한도. 늘릴 수 없거나 늘려도 여전히 한도면 error에 이유를 돌려준다.
// elapsed는 도달 시각 기준의 경과 시간이다. 결정함 카드와 extend가 같은 판정을 쓴다.
export function extendPlan(run, elapsed) {
  const reached = reachedLimits(run, elapsed);
  const fail = msg => ({ error: String(msg), errorMsg: msg });
  if (!reached.length) return fail(m('srvcards.limit.unknownReached'));
  const before = { ...run.limits }, after = { ...run.limits };
  for (const kind of reached) {
    const field = LIMIT_KEY[kind], rule = EXTEND[kind];
    if (before[field] >= rule.cap) return fail(m('srvcards.limit.atMax', LIMIT_LABEL[kind](), amount(kind, rule.cap)));
    after[field] = Math.min(rule.cap, before[field] + rule.step);
  }
  // 늘려도 여전히 한도라면(옛 데이터에서 멈춘 시간이 기록되지 않은 경우 등) 되살릴 수 없는 일시정지가 되므로 미리 거절한다.
  if ((run.startedAt !== null && elapsed >= after.durationMs) || run.iteration >= after.iterations || run.messages >= after.messages) {
    return fail(m('srvcards.limit.stillOver'));
  }
  return { reached, before, after };
}

// 입력: { runs, deliveries, sessions, elapsed(run), editing(Set), releases: [{id,purpose,hardware,reason}],
//        joinRequests: [{id,name}], peers: [{name, snapshot}] }
export function decisionItems({ runs, deliveries, sessions, elapsed, editing = new Set(), releases = [], lateStarts = [], joinRequests = [], peers = [],
  approvals = [],
  expiredApprovals = [],
  certificate = null, reconnect = null, redact = false, trusted = !redact, now = Date.now(), onError = () => {} }) {
  const items = [], errors = new Set(), sessionById = new Map(sessions.map(s => [s.id, s])), usedBy = usageOf(runs);
  const nameOf = run => sessionById.get(decisionSession(run))?.name || '총괄';
  const whoOf = run => (sessionById.get(decisionSession(run))?.name ? { who: nameOf(run) } : say('who', m('srvcards.who.lead')));
  const runById = new Map();
  for (const run of runs) {
    runById.set(run.id, run);
  }
  const uncertainOf = new Map(), deliveryById = new Map(deliveries.map(d => [d.id, d])), closedByRecovery = new Set();
  for (const delivery of deliveries) {
    if (delivery.status !== 'uncertain' || delivery.kind === 'handoff_summary') continue;      // 인계 정리는 보조 요청이라 결정함에 올리지 않는다
    if (!uncertainOf.has(delivery.runId)) uncertainOf.set(delivery.runId, []);
    uncertainOf.get(delivery.runId).push(delivery);
  }
  const add = item => {
    const failed = item.runId ? runById.get(item.runId)?.quietApplyFailed : null;      // 방해금지 총괄이 정한 답을 적용하지 못했다: 카드 맨 앞에 사유를 보여 아무도 모르게 열려 있지 않게 한다
    items.push({ here: true, notify: true, info: false, options: [], ...item, ...(failed && ['confirm', 'decision', 'blocked'].includes(item.kind) ? { ...say('detail', m('srvcards.card.applyFailed', pick(failed.message, failed.messageMsg), item.detail ? pick(item.detail, item.detailMsg) : '')), applyFailed: true } : {}) });
  };
  const selfRecovers = run => runSessionIds(run).every(key => autoRecoverable(sessionById.get(key)));      // CLI 세션은 서버가 다시 시작돼도 스스로 이어 가지 못한다
  const forRun = run => {
    const base = { runId: run.id, title: numberedTitle(run).slice(0, 120), ...whoOf(run) }, tag = `${run.id}:v${run.version}`;
    if (run.waitingOn) {
      add({ ...base, id: `permission:${tag}:${run.waitingOn.at || run.iteration}`, kind: 'permission', ...(run.waitingOn.reason ? carry('detail', run.waitingOn.reason, run.waitingOn.reasonMsg) : carry('detail', run.reason, run.reasonMsg)),
        here: false, ...say('where', m('srvcards.where.agentApp')) });
    }
    if (run.status === 'awaiting_user' && !pendingDecision(run,deliveries)) {
      const pending = run.criteria.filter(c => c.type === 'manual' && c.status !== 'passed');
      const shown = deliveryById.get(run.lastDeliveryId);      // 이 목표의 이 버전에서 정상 수집된 결과만 요약에 쓴다
      const own = shown && shown.runId === run.id && shown.version === run.version && shown.status === 'succeeded' ? shown : null;
      const rp = own?.resultPacket;
      const packetSummary = rp && (rp.changes?.length || rp.verification?.length || rp.unresolved?.length)
        ? {
            changes: (rp.changes || []).map(x => maskSecrets(String(x ?? '')).slice(0, 400)),
            verification: (rp.verification || []).map(x => maskSecrets(String(x ?? '')).slice(0, 400)),
            unresolved: (rp.unresolved || []).map(x => maskSecrets(String(x ?? '')).slice(0, 400))
          } : null;
      const notice = run.decisionNotice, resultLine = own?.summary?.conclusion ? oneLineText(own.summary.conclusion) : firstLine(own?.result);
      const recoveryDecision = run.noProgressReview?.stage === 'decision' || (run.noProgressReview?.stage === 'done' && !run.noProgressReview.followupId);
      const confirmItem = c => ({
            ...base, id: `confirm:${tag}:i${run.iteration}:${c.id}`, kind: 'confirm', criterionId: c.id, label: c.label,
            pageOnly: true, page: 'run', resultId: run.lastDeliveryId ?? null, replySummary: own?.summary ?? null, packetSummary, ...narrowed(run),
            ...say('summary', m('srvcards.card.confirm', resultLine ? `: ${resultLine}` : '.')),
            ...(notice?.summary ? { detail: `${notice.summary}${notice.reason ? `\n${notice.reason}` : ''}` } : carry('detail', run.reason, run.reasonMsg)),
            recommendation: notice?.recommendation || null, nextAction: notice?.nextAction || null,
            alternatives: (notice?.options || []).map(o => ({ label: o.label, impact: o.impact })),
            options: [choice('approve', m('srvcards.option.approve'), 'optional'), choice('reject', m('srvcards.option.requestChanges'), 'required')]
          });
      if (recoveryDecision) {
        // 사용자 확인(수동 조건)이 남았으면 복구 판단 카드와 함께 「결과 보고 결정」(확인하고 완료·수정 요청) 카드도 낸다: 카드가 글로 보여 주는 「지금 상태로 완료」를 누를 버튼이 있어야 한다.
        for (const c of pending) add({ ...confirmItem(c), extraConfirm: true });
        add({ ...base, id: `decision:${tag}:i${run.iteration}`, kind: 'decision',
          ...(notice?.status === 'pending' ? say('summary', m('srvcards.card.recoveryCheck')) : recoveryText(notice?.summary,1000) ? { summary: recoveryText(notice?.summary,1000) } : say('summary', m('srvcards.card.recoveryThinking'))),
          ...carry('detail', recoveryText(notice?.status === 'pending' ? run.reason : notice?.reason || run.reason,4000), run.reasonMsg),
          ...recoveryAdvice(notice), options: [choice('pause', m('srvcards.option.pause')), STOP] });
      } else if (pending.length) {
        for (const c of pending) {
          add({
            ...base, id: `confirm:${tag}:i${run.iteration}:${c.id}`, kind: 'confirm', criterionId: c.id, label: c.label,
            // 결정함에는 결과 한 줄 요약과 「결과 보고 결정」만 둔다(승인은 결과를 본 뒤 목표 화면에서). 선택지는 음성·알림용 데이터.
            pageOnly: true, page: 'run', resultId: run.lastDeliveryId ?? null, replySummary: own?.summary ?? null, packetSummary, ...narrowed(run),      // 승인 답은 본 결과의 id(seen)가 이것과 같아야 받는다
            ...say('summary', m('srvcards.card.confirm', resultLine ? `: ${resultLine}` : '.')),
            ...(notice?.summary ? { detail: `${notice.summary}${notice.reason ? `\n${notice.reason}` : ''}` } : carry('detail', run.reason, run.reasonMsg)),
            recommendation: notice?.recommendation || null, nextAction: notice?.nextAction || null,
            alternatives: (notice?.options || []).map(o => ({ label: o.label, impact: o.impact })),
            options: [choice('approve', m('srvcards.option.approve'), 'optional'), choice('reject', m('srvcards.option.requestChanges'), 'required')]
          });
        }
      } else {
        add({ ...base, id: `decision:${tag}:i${run.iteration}`, kind: 'decision', ...carry('detail', run.reason, run.reasonMsg),
          options: [choice('pause', m('srvcards.option.pause')),
          STOP] });
      }
    }
    if (run.status === 'blocked') {
      const tests = [run.workerId || run.sessionId, run.reviewerId].map(key => sessionById.get(key)?.connectionTest?.status);
      // 불확실한 전달이 남아 있으면 재개도 목표 고치기도 거절되므로 먼저 그 전달을 처리하게 하고 종료만 남긴다.
      const unsure = uncertainOf.has(run.id);
      if (run.connectionCheck === 'failed') {
        add({ ...base, id: `connection:${tag}:i${run.iteration}:${run.connectionFailedId || ''}`, kind: 'connection', ...carry('detail', run.reason, run.reasonMsg),
          options: [...(tests.includes('uncertain') || unsure ? [] : [choice('retry', m('srvcards.option.retry'))]), STOP] });
      } else {
        const question=currentRecoveryQuestion(run,deliveryById.get(run.decisionNotice?.deliveryId)) ? run.decisionNotice : null;
        const previous=deliveryById.get(run.lastDeliveryId);
        add({ ...base, id: `blocked:${tag}:i${run.iteration}${question ? `:q${question.id || question.deliveryId}` : ''}`, kind: 'blocked', ...(run.noProgressReview?.stage==='done'
            ? say('detail', m('srvcards.card.reviewed', pick(recoveryText(run.reason,4000), run.reasonMsg), run.noProgressReview.reviewStatus==='succeeded' ? m('srvcards.card.reviewDone') : m('srvcards.card.reviewNotDone'),
              run.noProgressReview.reviewVerdict==='failed' ? m('srvcards.card.reviewFailed') : '', question?.reason ? m('srvcards.card.judgedWhy', recoveryText(question.reason,4000)) : ''))
            : carry('detail', run.reason, run.reasonMsg)),
          replySummary: previous?.runId===run.id && previous.version===run.version && previous.status==='succeeded' ? previous.summary ?? null : null,
          ...(question ? {question:{summary:recoveryText(question.summary,1000),reason:recoveryText(question.reason,4000),
            options:(question.options || []).map(o=>({label:recoveryText(o.label,200),impact:recoveryText(o.impact,1000)}))}} : {}),
          ...(question ? { summary:recoveryText(question.summary,1000) || undefined, ...recoveryAdvice(question) } : {}),
          options: unsure ? [STOP] : [...(isNoProgressStop(run.reason) && deliveryById.get(run.lastDeliveryId)?.evaluated === true && recoveryCandidate(run,deliveryById.get(run.lastDeliveryId),sessionById) && !reachedLimits(run,elapsed(run)).length ? [choice('review_recovery', m('srvcards.option.reviewRecovery'))] : []), choice('retry', m('srvcards.option.retry')),
            ...(reachedLimits(run,elapsed(run)).includes('time') && run.limits.durationMs + EXTEND.time.step <= EXTEND.time.cap ? [choice('retry_extend', m('srvcards.option.retryExtend'))] : []),
            { ...choice('fix', m('srvcards.option.fixGoal'), 'required'), ...(question && run.noProgressReview.reviewStatus === 'succeeded'
              && question.nextActionKind==='bounded_fix' && !boundedFixUsed(run) ? { suggestion: projectText(run.projectId && this.store.get('projects', run.projectId), BOUNDED_FIX, BOUNDED_FIX_EN) } : {}),
              ...(question && run.noProgressReview.reviewStatus==='succeeded' && question.nextActionKind==='scope_decision'
                && Array.isArray(question.options) && question.options.length>=2 ? {suggestionOptions:question.options.map(o=>({
                  label:recoveryText(o.label,200),impact:recoveryText(o.impact,1000)})).filter(o=>o.label && o.impact)} : {}) }, STOP] });
      }
    }
    // 새 목표가 같은 에이전트를 쓰거나 에이전트가 없어졌거나 수정 중이면 이어 갈 수 없으므로 목록에서 뺀다(extend와 같은 판정).
    if (run.status === 'limit_reached' && !continueBlock(run, { has: key => sessionById.has(key), usedBy, editing })) {
      const plan = extendPlan(run, elapsed(run));
      add({ ...base, id: `limit:${tag}:i${run.iteration}:x${run.extensions || 0}`, kind: 'limit',
        ...say('detail', m('srvcards.concat', pick(String(run.reason), run.reasonMsg), plan.reached?.length ? m('srvcards.limit.ifRaised', grownList(plan.reached, plan.before, plan.after)) : '', plan.error ? m('srvcards.concat', ' · ', pick(plan.error, plan.errorMsg)) : '')),
        options: plan.error ? [] : [choice('extend', m('srvcards.option.extend'))] });
    }
    if (run.status === 'paused' && run.restartRecovery) {
      // 결함 98: 자동 복구가 없는 에이전트의 작업이 서버 종료로 끊기면 「지금 재개」는 결과를 모르는 요청 때문에 거절됐다. 한 카드에서 닫고 이어 가게 한다(자동 재전송은 하지 않는다).
      const lost = selfRecovers(run) ? [] : (uncertainOf.get(run.id) || []).filter(d => typeof d.result !== 'string');
      for (const d of lost) closedByRecovery.add(d.id);
      add({ ...base, id: `recovery:${tag}:${run.restartRecovery.id || run.restartRecovery.at || 0}`, kind: 'recovery', notify: !selfRecovers(run),
        ...(lost.length ? { lostDeliveries: lost.map(d => d.id) } : {}),
        ...say('detail', selfRecovers(run) ? m('srvcards.card.autoRecovery')
          : lost.length ? m('srvcards.card.lostWork')
          : m('srvcards.card.noAutoRecovery')),
        options: [lost.length ? choice('resume', m('srvcards.option.closeAndContinue'), 'none', true) : choice('resume', m('srvcards.option.resumeNow')), STOP] });
    }
    for (const delivery of uncertainOf.get(run.id) || []) {
      if (closedByRecovery.has(delivery.id)) continue;      // 위 복구 카드가 함께 닫는다
      const session = sessionById.get(delivery.sessionId);
      const recover = hasAppReplyRecovery(session);
      add({ ...base, id: `uncertain:${delivery.id}`, kind: 'uncertain', deliveryId: delivery.id,
        ...(delivery.reason ? carry('detail', delivery.reason, delivery.reasonMsg) : say('detail', m('srvcards.card.uncertain'))),
        options: [...(recover ? [choice('recover', m('srvcards.option.recover'))] : []),
          ...(typeof delivery.result === 'string' ? [choice('accept', m('srvcards.option.acceptResult'), 'required')] : []), choice('abandon', m('srvcards.option.abandon'), 'required')] });
    }
  };
  for (const run of runs) {
    try {
      forRun(run);
    } catch (error) {
      errors.add('run');      // 한 목표의 항목을 만들지 못해도 나머지는 보여 준다
      onError(run.id, String(error?.message || error).slice(0, 200));
    }
  }
  // 같은 전달에서 대기 중인 도구 요청이 2건 이상이면 카드 하나로 묶는다(WO-12d). 카드 ID에 요청 ID가 들어 있어 그 사이 요청이 늘거나 줄면 이전 카드의 답은 409가 된다.
  const grouped = new Map();
  for (const request of approvals) {
    if (request.kind === 'tool' && request.deliveryId) grouped.set(request.deliveryId, [...(grouped.get(request.deliveryId) || []), request]);
  }
  const bundled = new Set();
  for (const [deliveryId, requests] of grouped) {
    if (requests.length < 2) continue;
    const first = requests[0], run = runById.get(first.runId), agent = sessionById.get(first.sessionId)?.name;
    const left = Math.max(1, Math.ceil((Math.min(...requests.map(r => r.expiresAt)) - now) / 60000));
    for (const r of requests) bundled.add(r.id);
    add({ id: `approvalgroup:${deliveryId}:${requests.map(r => r.id).join('.')}`, kind: 'approvalgroup', deliveryId, runId: first.runId,
      title: run ? numberedTitle(run).slice(0, 120) : '', ...(run ? whoOf(run) : { who: '' }),
      ...say('summary', m('srvcards.approval.groupSummary', agent || m('srvcards.approval.agent'), requests.length)),
      ...say('detail', m('srvcards.approval.groupDetail', left)),
      cwd: first.cwd, requests: requests.map(r => ({ id: r.id, tool: r.tool, command: r.command, always: r.always === true && !r.redacted })),
      ...(redact && !APPROVAL_POLICY.publicMayAnswer ? { here: false, ...say('where', m('srvcards.where.thisHost')) } : {}),
      options: [choice('accept_selected', m('srvcards.option.allowSelected')), choice('accept_all', m('srvcards.option.allowAll')), choice('decline_all', m('srvcards.option.denyAll'))] });
  }
  for (const request of approvals) {
    if (bundled.has(request.id)) continue;
    const run = runById.get(request.runId);
    const minutes = Math.max(1, Math.ceil((request.expiresAt - request.createdAt) / 60000));
    const what = request.kind === 'file' ? m('srvcards.approval.file', request.grantRoot ? m('srvcards.approval.fileUnder', request.grantRoot) : '')
      : request.kind === 'tool' ? m('srvcards.approval.tool', request.tool ?? m('srvcards.approval.noTool')) : m('srvcards.approval.command', request.command ?? m('srvcards.approval.noCommand'));
    // 도구 요청의 명령 원문은 item.command로 따로 낸다(알림 문구에 섞이지 않게). 폴더는 이름만 보인다.
    const folder = request.kind === 'tool' ? request.cwd?.split('/').filter(Boolean).at(-1) || '/' : request.cwd;
    const agent = sessionById.get(request.sessionId)?.name, left = Math.max(1, Math.ceil((request.expiresAt - now) / 60000));
    add({ id: `approval:${request.id}`, kind: 'approval', approvalId: request.id, runId: request.runId, title: run ? numberedTitle(run).slice(0, 120) : '',
      ...(run ? whoOf(run) : { who: '' }),
      ...say('detail', m('srvcards.lines', ...[agent ? m('srvcards.approval.agentLine', agent) : '', what, request.cwd ? m('srvcards.approval.folderLine', folder) : '',
        request.reason ? m('srvcards.approval.reasonLine', request.reason) : '',
        m('srvcards.approval.onceLine', left, minutes)].filter(Boolean))),
      ...(request.kind === 'tool' ? { tool: request.tool, command: request.command, cwd: request.cwd } : {}),
      ...say('summary', request.kind === 'tool' ? (request.always === true
        ? m('srvcards.approval.wantsRun', agent || m('srvcards.approval.agent'), shortCommand(request.command))
        : m('srvcards.approval.wantsTool', agent || m('srvcards.approval.agent'), request.tool ?? m('srvcards.approval.toolWord')))
        : m('srvcards.approval.waits', agent || m('srvcards.approval.agent'))),
      // 공개 주소에서 답할 수 있는지는 정책 한 곳(APPROVAL_POLICY)에서 정한다.
      ...(redact && request.kind === 'tool' && !APPROVAL_POLICY.publicMayAnswer ? { here: false, ...say('where', m('srvcards.where.thisHost')) } : {}),
      options: [choice('accept', m('srvcards.option.allowOnce')),
        ...(request.kind === 'tool' && request.always === true && !request.redacted ? [choice('always', m('srvcards.option.always'), 'none', true)] : []),
        choice('decline', m('srvcards.option.deny'))] });
  }
  // 반드시 멈출 일로 선 목표(사람이 이번 한 번만 허용할 수 있는 것). 총괄의 대신 결정은 이 카드를 집지 않는다.
  for (const run of runs) {
    if (run.status !== 'stopped_hard' || !allowableStop(run.hardStop)) continue;
    const stop = run.hardStop, action = stop.key ? stop.key.replace(/^(cmd|file):/, '') : '';
    add({ id: `hardstop:${run.id}:${stop.at}`, kind: 'hardstop', runId: run.id, projectId: run.projectId, stopAt: stop.at, title: numberedTitle(run).slice(0, 120), ...whoOf(run),
      ...cut('summary', m('srvcards.hard.summary', numberedTitle(run).slice(0, 70), trusted ? pick(stop.why, stop.whyMsg) : m('srvcards.hard.word')), 160),      // 결함 108: 같은 모양의 카드를 번호·이름으로 가른다
      ...say('detail', m('srvcards.lines', trusted ? m('srvcards.hard.why', pick(stop.why, stop.whyMsg)) : m('srvcards.hard.untrusted'), ...(action && trusted ? [m('srvcards.hard.action', action.slice(0, 400))] : []),
        stop.judged ? m('srvcards.hard.judged') : m('srvcards.hard.exact'), m('srvcards.hard.stays'))),
      ...(trusted ? {} : { here: false, ...say('where', m('srvcards.where.thisComputer')) }),      // 결함 110: 접근을 넓히는 다른 일과 같은 기준(permissions widenPolicy)
      options: [choice('allowonce', stop.judged ? m('srvcards.option.continueJudged') : m('srvcards.option.allowOnceContinue'), 'none', true),      // 결함 111: 총괄·리뷰 판단의 멈춤에는 열 명령이 아직 없다
         choice('drop', m('srvcards.option.dropWork'), 'none', true)] });
  }
  // 답이 없어 거절한 허가 요청(결함 88): 조용히 사라지지 않게 목표가 끝나기 전까지 남긴다.
  for (const gone of expiredApprovals) {
    const run = runById.get(gone.runId);
    if (!run || executionEnded(run.status)) continue;
    const asked = shortCommand(gone.command || gone.tool || ''), what = asked || m('srvcards.approval.run');
    add({ id: `approvalexpired:${gone.id}`, kind: 'approvalexpired', approvalId: gone.id, runId: gone.runId, projectId: run.projectId, title: numberedTitle(run).slice(0, 120), ...whoOf(run),
      ...say('summary', redact ? m('srvcards.expired.redacted') : m('srvcards.expired.summary', what)),
      ...say('detail', m('srvcards.lines', m('srvcards.expired.situation'), ...(redact || !gone.command ? [] : [m('srvcards.expired.asked', what)]), m('srvcards.expired.retry'))),
      options: [choice('ack', m('srvcards.option.ack'), 'none')] });
  }
  // 시간표 항목의 소유 프로젝트: 예약(taskId=목표 id) → 목표 → 프로젝트. 알 수 없으면 붙이지 않는다(사용자 몫). 방해금지 루프가 소유 프로젝트의 것만 집게 한다.
  const ownerOf = taskId => { const run = taskId ? runs.find(r => r.id === taskId) : null;return run ? { runId: run.id, ...(run.projectId ? { projectId: run.projectId } : {}) } : {}; };
  for (const wait of releases) {
    add({ ...ownerOf(wait.taskId), id: `release:${wait.id}`, kind: 'release', releaseId: wait.id, title: wait.hardware, who: '',
      ...say('detail', m('srvcards.concat', wait.purpose ? `${wait.purpose} · ` : '', releaseReasonMsg(wait.reason))), options: [choice('release', m('srvcards.option.release'))] });
  }
  for (const wait of lateStarts) {
    const what = wait.purpose ? `${wait.purpose} · ` : '';
    if (wait.held) {
      // 사용 중으로 보이는데 답이 없다: 예약은 그대로 유지하고(다음 차례로 넘기지 않는다) 사용자의 기록·회수만 기다린다. 푸시도 이 종류로 따로 나간다.
      add({ ...ownerOf(wait.taskId), id: `latestart:plan:${wait.plan}:held`, kind: 'busyhold', lateStartId: wait.id, title: wait.hardware, who: '',
        ...say('detail', m('srvcards.late.held', what)),
        options: [choice('record', m('srvcards.option.record')), choice('no', m('srvcards.option.takeBack'))] });
      continue;
    }
    const options = wait.kind === 'busy'
      ? [choice('record', m('srvcards.option.record')), choice('no', m('srvcards.option.notUsing'))]
      : [...(wait.canDefer ? [choice('later15', m('srvcards.option.later', 15)), choice('later30', m('srvcards.option.later', 30)), choice('later60', m('srvcards.option.later', 60))] : []), choice('no', m('srvcards.option.notUsing'))];
    add({ ...ownerOf(wait.taskId), id: `latestart:plan:${wait.plan}`, kind: 'latestart', lateStartId: wait.id, title: wait.hardware, who: '',
      ...say('detail', wait.kind === 'busy' ? m('srvcards.late.busy', what) : m('srvcards.late.start', what)),
      options });
  }
  if (certificate?.broken) {
    add({ id: 'certificate:broken', kind: 'certificate', certificateAddress: certificate.address, ...say('title', m('srvcards.cert.title')), who: '',
      ...say('detail', m('srvcards.cert.broken')),
      options: redact ? [] : [choice('renew', m('srvcards.option.renew'))], ...(redact ? { here: false, ...say('where', m('srvcards.where.host')) } : {}) });
  } else if (certificate?.soon) {
    const days = Math.max(0, Math.ceil((certificate.notAfter - now) / 86400000));
    // 주관 기기의 네트워크 설정은 그 기기 앞에서만 바꾼다: 외부 주소에서는 안내만 보여 주고 버튼을 두지 않는다.
    add({ id: `certificate:${certificate.notAfter}`, kind: 'certificate', certificateAddress: certificate.address, ...say('title', m('srvcards.cert.title')), who: '',
      ...say('detail', m('srvcards.cert.soon', days, certificate.devices)),
      options: certificate.address && !redact ? [choice('renew', m('srvcards.option.renew'))] : [],
      ...(redact ? { here: false, ...say('where', m('srvcards.where.host')) } : {}) });
  }
  // Codex 앱 연결: 실제 연결이 실패했을 때만(앱 도구 파이프 없음·앱 도구 호출 실패) 알린다. 보관한 연결 정보를 다시 쓰다가 낡았음이 드러난 경우도 여기에 걸린다.
  // 셸 세션에 묶인 값이 낡아 refresh로 고칠 수 없는 경우(service-restart)는 "서비스 재시작 필요"로 따로 알리고 버튼을 두지 않는다.
  for (const session of sessions) {
    const issue = session.connectionIssue;
    if (!['stale-app-context', 'service-restart', 'app-missing'].includes(issue?.code)) continue;
    // 외부 주소(폰)에서 보면 이 안내를 실행할 곳이 Codex 앱이 있는 주관 기기임을 덧붙인다.
    const where = redact ? m('srvcards.app.onHost') : '';
    const view = {
      'service-restart': () => ({ ...say('title', m('srvcards.app.restartTitle')), ...say('detail', m('srvcards.concat', SERVICE_RESTART, where)), options: [] }),
      'app-missing': () => ({ ...say('title', m('srvcards.app.missingTitle')), ...say('detail', m('srvcards.concat', APP_MISSING, where)), options: [] }),
      'stale-app-context': () => ({ ...say('title', m('srvcards.app.staleTitle')), ...say('detail', m('srvcards.app.stale', session.name || m('srvcards.app.agent'), where)), options: [choice('recheck', m('srvcards.option.recheck'))] })
    }[issue.code]();
    add({ id: `appcontext:${session.id}:${issue.at}`, kind: 'appcontext', sessionId: session.id, who: '', ...view });
  }
  if (reconnect) {
    // 참여 기기: 자동 재연결이 오래 이어서 실패했다. 새 신뢰를 만들지 않는다(이미 합류해 받은 연결 정보를 다시 쓴다).
    const minutes = Math.max(1, Math.round((now - reconnect.since) / 60000));
    add({ id: `reconnect:${reconnect.hostNodeId}:${reconnect.joinedAt}`, kind: 'reconnect', ...(reconnect.name ? { title: reconnect.name } : say('title', m('srvcards.where.host'))), who: '',
      ...say('detail', m('srvcards.reconnect.detail', minutes)),
      options: [choice('retry', m('srvcards.option.reconnect'))] });
  }
  for (const request of joinRequests) {
    // invited는 요청이 스스로 밝힌 nodeId가 내보낸 기기의 것과 같다는 뜻일 뿐 신뢰 근거가 아니다(승인은 양쪽 코드 확인으로만 한다).
    const again = request.invited ? m('srvcards.join.again') : '';
    add({ id: `join:${request.id}`, kind: 'join', requestId: request.id, ...(request.name ? { title: request.name } : say('title', m('srvcards.join.newDevice'))), who: '',
      ...say('detail', m('srvcards.join.detail', again)), options: [choice('approve', m('srvcards.option.approve')), choice('reject', m('srvcards.option.reject'))] });
  }
  for (const peer of peers) {
    for (const project of peer.snapshot?.projects || []) for (const run of project.runs || []) {
      if (!['awaiting_user', 'blocked', 'limit_reached'].includes(run.status)) continue;
      add({ id: `remote:${peer.id}:${run.id}:v${run.version}:${run.status}`, kind: 'remote', runId: null, ...(peer.name ? { who: peer.name } : say('who', m('srvcards.where.otherDevice'))),
        title: numberedTitle(run).slice(0, 120), ...carry('detail', run.reason || '', run.reasonMsg), here: false, notify: false, ...(peer.name ? { where: peer.name } : say('where', m('srvcards.where.thatDevice'))) });
    }
  }
  items.sort((a, b) => ORDER.indexOf(a.kind) - ORDER.indexOf(b.kind));
  const counts = { total: 0, here: 0, notify: 0, byKind: {} };
  for (const item of items) {
    if (item.info) continue;
    counts.total++;
    counts.byKind[item.kind] = (counts.byKind[item.kind] || 0) + 1;
    if (item.here) counts.here++;
    if (item.here && item.notify) counts.notify++;
  }
  return { items, counts, errors: [...errors] };
}

export const decisions = {
  // 목록 계산. 호스트 쪽 입력(반납 대기·합류 요청·다른 기기 목표)은 services에서 읽고, 없으면 그 종류만 비어 있다.
  // 공급원 하나가 실패해도 나머지는 그대로 돌려주고, 실패한 종류는 errors에 적는다(화면은 "일부를 불러오지 못했습니다"를 보인다).
  // 결정 항목을 모은다(잠금·배지 계산 전): 화면용 목록과 방해금지 루프가 같은 항목을 본다. 루프의 tick은 이것만 부르고 decisions()를 부르지 않는다(순환 끊기).
  collectDecisions(services = {}) {
    const { join = null, observer = null } = services, redact = actorFrom(services).redact;
    const resources = this.resources, errors = new Set(), problems = [];
    const source = (kind, read, fallback) => {
      try {
        return read();
      } catch {
        errors.add(kind);
        return fallback;
      }
    };
    const releases = source('release', () => {
      if (!(resources?.config?.().enabled && resources.config().hostNodeId === resources.nodeId)) return [];
      const now = this.now() + (resources.scheduler.clockOffset?.() || 0);
      return releaseWaits({ ...Timetable.view(resources.scheduler.snapshot(), now, { staleMs: timetableSettings(this.store).staleMs }), readOnly: false });
    }, []);
    const lateStarts = source('latestart', () => {
      if (!(resources?.config?.().enabled && resources.config().hostNodeId === resources.nodeId)) return [];
      return lateStartWaits(resources.scheduler.snapshot());
    }, []);
    const joinRequests = source('join', () => (join?.host?.status?.().requests || []).filter(r => r.status === 'pending'), []);
    const peers = source('remote', () => observer?.status?.().peers || [], []);
    const certificate = source('certificate', () => join?.host?.certificateStatus?.() ?? null, null);
    const reconnect = source('reconnect', () => join?.client?.reconnectNotice?.() ?? null, null);
    // 필요한 전달(불확실·진행 중)만 인덱스로 읽는다.
    const deliveries = this.store.where('deliveries', 'status', ['uncertain', 'queued', 'claimed', 'running']);
    const runs = this.store.all('runs');
    const have = new Set(deliveries.map(d => d.id));
    for (const run of runs) {                                    // 확인 대기 목표의 마지막 결과(요약용)
      const id = ['awaiting_user','blocked'].includes(run.status) && !have.has(run.lastDeliveryId) ? run.lastDeliveryId : null;
      const last = id ? this.store.peek('deliveries', id) : null;      // 읽기만 한다: 공유 행(복사·해석 없음)
      if (last) deliveries.push(last);
      const decisionId=run.decisionNotice?.deliveryId;
      if(decisionId && !have.has(decisionId)) {const d=this.store.peek('deliveries',decisionId);if(d){deliveries.push(d);have.add(decisionId);}}
    }
    const { items, counts, errors: own } = decisionItems({ runs, deliveries, sessions: this.store.all('sessions'),
      elapsed: run => (run.status === 'limit_reached' ? this.limitElapsed(run) : this.elapsed(run)),
      editing: this.editingSessions, releases, lateStarts, joinRequests, peers,
      approvals: this.approvals.list(), expiredApprovals: (this.approvals.expiredList?.() ?? []).filter(e => this.store.peek('projects', runs.find(r => r.id === e.runId)?.projectId)?.quietMode?.enabled !== true), certificate, reconnect, redact, trusted: allow(actorFrom(services), 'widenPolicy'), now: this.now(),
      onError: (runId, message) => problems.push({ runId, message }) });
    // 프로젝트 접수(WO-10b)의 질문·회차·사양 확정 항목. 접수 항목도 같은 수 세기 규칙을 따른다.
    for (const item of [...source('intake', () => this.intakeItems(services), []), ...source('rolechange', () => this.roleChangeItems(), []), ...source('chatfail', () => this.chatFailItems(), []), ...source('chataction', () => this.chatActionItems(), []),
      ...source('access', () => this.accessItems(services), [])]) {
      items.push(item);
      if (item.info) continue;
      counts.total++;
      counts.byKind[item.kind] = (counts.byKind[item.kind] || 0) + 1;
      if (item.here) counts.here++;
      if (item.here && item.notify) counts.notify++;
    }
    for (const item of source('cardcleanup', () => this.cardCleanupItems(items), [])) {      // 쌓인 카드 정리 제안(위에서 모은 항목을 보고 만든다)
      items.push(item);
      counts.total++;counts.byKind[item.kind] = (counts.byKind[item.kind] || 0) + 1;
      if (item.here) counts.here++;
      if (item.here && item.notify) counts.notify++;
    }
    for (const item of items) plainItem(item);      // 사용자에게 보이는 글에서 문서·절 번호와 id 모양을 걷어 낸다(쉬운 말 규칙)
    applyQuietNotificationPolicy(items,{ projects:this.store.peekAll('projects'), runs, sessions:this.store.peekAll('sessions') });
    // Applied coordinator history is informational and never enters notification counts.
    for(const row of this.store.where('meta','kind','decision-record').filter(x=>x.decisionKind==='coordinator_action')) {
      const project=this.store.get('projects',row.projectId);if(!project)continue;
      const detail=row.details || {},history=redact ? {summary:oneLineText(detail.summary)} : {summary:detail.summary,reason:detail.reason,nextAction:detail.nextAction,
        workId:detail.workId,workHash:detail.workHash,reviewId:detail.reviewId,reviewHash:detail.reviewHash,
        reviewed:Boolean(detail.reviewId),evidence:(Array.isArray(detail.evidence)?detail.evidence:[]).map(e=>({criterionId:e.criterionId,status:e.status,source:e.source,deliveryId:e.deliveryId,hash:e.hash}))};
      items.push({id:row.id,kind:'coordinatorhistory',projectId:row.projectId,runId:row.runId,version:row.version,title:project.name,
        ...say('who', m('srvcards.who.lead')),here:true,info:true,notify:false,options:[],at:row.at,action:row.action,history});
    }
    counts.total=0;counts.here=0;counts.notify=0;counts.byKind={};
    for(const item of items) if(!item.info) {counts.total++;counts.byKind[item.kind]=(counts.byKind[item.kind]||0)+1;if(item.here)counts.here++;if(item.here && item.notify)counts.notify++;}
    // 읽어 줄 수 있는 한 줄 요약(summary): 항목이 따로 주지 않았으면 종류 문구와 제목 첫 줄로 채운다(음성·알림용, 선택지 id는 바뀌지 않는다).
    for (const item of items) {
      if (item.summary === undefined || item.summary === null) {
        const heading = item.title ? String(item.title).split('\n')[0].slice(0, 80) : '';
        setMsg(item, 'summary', m('srvcards.concat', KIND_MSG[item.kind]?.() ?? m('srvcards.kind.other'), item.title ? m('srvcards.concat', ': ', pick(heading, item.titleMsg)) : ''));
      }
    }
    addQuietOptions(this, items);
    return { items, counts, errors: [...new Set([...errors, ...own])], problems };
  },
  // 사용자에게 보이는 결정함: 모은 항목에 방해금지 잠금(루프가 집을 항목)을 입히고 종 배지·알림 수를 다시 센다.
  decisions(services = {}) {
    const { items, counts, errors, problems } = this.collectDecisions(services);
    lockQuietItems(this, items);
    // 방해금지 중 총괄이 처리하는(잠긴) 항목은 사람이 답할 것이 아니므로 종 배지와 알림 수에서 뺀다(항목 자체는 목록에 남는다).
    counts.total = 0;counts.here = 0;counts.notify = 0;counts.byKind = {};
    for (const item of items) if (!item.info && !item.quietLock) { counts.total++;counts.byKind[item.kind] = (counts.byKind[item.kind] || 0) + 1;if (item.here) counts.here++;if (item.here && item.notify) counts.notify++; }
    return { items, counts, errors, problems, generatedAt: this.now() };
  },
  // 홈 카드용 목표별 값: 경과 시간(일시정지·정지·복구 구간 제외 규칙 그대로)과 마지막 소식 한 줄(비밀을 가리고 한 줄로 자른다).
  // 열린 목표 전부와 최근에 끝난 목표 10개만 낸다.
  runInfo() {
    const runs = this.store.all('runs');
    const recent = runs.filter(r => referencesReleased(r.status)).sort((a, b) => (b.createdAt || 0) - (a.createdAt || 0)).slice(0, 10);
    const keep = [...runs.filter(r => !referencesReleased(r.status)), ...recent];
    const elapsed = run => (run.status === 'limit_reached' ? this.limitElapsed(run) : this.elapsed(run));
    return Object.fromEntries(keep.map(run => {
      return [run.id, {
      elapsedMs: run.startedAt === null || run.startedAt === undefined ? 0 : Math.max(0, elapsed(run)),
      news: maskSecrets(run.reason || '').replace(/[\r\n\x00-\x1f\x7f]+/g, ' ').trim().slice(0, 120),
    }];}));
  },
  addRunTime(key, {expectedVersion, expectedDuration} = {}) {
    check(!this.draining && !this.holdingNew, m('srvcards.draining'), 409);
    return this.store.transaction(() => {
      const run=this.run(key), before=run.limits?.durationMs;
      check(Number.isSafeInteger(expectedVersion) && Number.isSafeInteger(expectedDuration), m('srvcards.time.checkInput'), 400);
      check(run.version===expectedVersion && before===expectedDuration, m('srvcards.time.changed'), 409);
      check(['ready','waiting_result','evaluating','waiting_review','monitoring','awaiting_user','paused','blocked','limit_reached'].includes(run.status), m('srvcards.time.notNow'), 409);
      if(run.status==='limit_reached') {
        check(!continueBlock(run, {has:id=>Boolean(this.store.get('sessions',id)),usedBy:usageOf(this.store.all('runs')),editing:this.editingSessions}), CONTINUE_BLOCKED_MSG,409);
        this.limitPause(run);
      }
      const elapsed=run.startedAt == null ? 0 : Math.max(0,this.elapsed(run));
      const base=Math.max(before,elapsed), added=30*60000, cap=24*60*60000;
      check(Number.isFinite(base) && base+added<=cap, m('srvcards.time.dayCap'),409);
      let bound=false;
      try { bound=Boolean(run.noProgressReview && this.noProgressBinding(run,{allowNewWork:run.noProgressReview.stage==='final_review'})); } catch { /* Invalid prior binding stays invalid. */ }
      run.limits={...run.limits,durationMs:base+added};
      if(bound)run.noProgressReview.scopeHash=scopeHash(run);
      if(run.status==='limit_reached' && !reachedLimits(run,elapsed).length) {
        transition(run, 'paused');setMsg(run,'reason',m('srvcards.time.added'));
      }
      else if(run.status==='limit_reached') setMsg(run,'reason',m('srvcards.time.otherLimit'));
      else if(run.status==='paused' && isTimeLimitPause(run.reason))
        setMsg(run,'reason',m('srvcards.time.added30'));
      this.store.put('runs',run);
      this.store.event('run.time_added',{runId:key,version:run.version,before,elapsed,adjustment:base-before,added,after:run.limits.durationMs},this.now());
      return {runId:key,version:run.version,before,elapsed,adjustment:base-before,added,after:run.limits.durationMs,status:run.status};
    });
  },
  // 한도에 도달한 목표를 되살리는 유일한 경로: 실제로 도달한 한도만 늘리고(상한 안에서) 같은 버전으로 일시정지 상태가 된 뒤 일반 재개 규칙으로 이어 간다.
  extend(key) {
    check(!this.draining, m('srvcards.draining'), 409);
    const paused = this.store.transaction(() => {
      const run = this.run(key);
      check(run.status === 'limit_reached', m('srvcards.limit.onlyReached'), 409);
      // 종료된 목표라 새 목표가 같은 에이전트를 쓰고 있을 수 있다: createRun과 같은 규칙으로 막고 아무것도 바꾸지 않는다.
      check(!continueBlock(run, { has: id => Boolean(this.store.get('sessions', id)), usedBy: usageOf(this.store.all('runs')), editing: this.editingSessions }),
        CONTINUE_BLOCKED_MSG, 409);
      this.limitPause(run);
      const plan = extendPlan(run, this.elapsed(run));
      check(!plan.error, plan.errorMsg ?? plan.error, 409);
      const { reached, before, after } = plan;
      run.limits = after;
      run.extensions = (run.extensions || 0) + 1;
      transition(run, 'paused');
      setMsg(run, 'reason', m('srvcards.limit.raised', grownList(reached, before, after)));
      // 프로젝트가 실제로 일시정지 중이면 일시정지로 두고 프로젝트를 재개할 때 함께 이어 간다. 아니면 남은 낡은 표식은 지우고 바로 재개한다.
      const heldBy = run.projectId ? this.store.all('runs').find(r => r.id !== run.id && r.projectId === run.projectId && r.projectPause
        && ['pausing', 'paused'].includes(r.status)) : null;
      if (heldBy) run.projectPause = { ...(run.projectPause || { id: heldBy.projectPause.id, at: this.now(), priorStatus: 'ready' }), resumeAs: 'resume' };
      else this.clearProjectPause(run);
      this.store.put('runs', run);
      this.store.event('run.extended', { runId: key, version: run.version, kinds: reached, before, after }, this.now());
      return Boolean(run.projectPause);
    });
    if (paused) return { run: this.run(key), resumed: false, ...say('reason', m('srvcards.limit.projectPaused')) };
    return this.resumeAfter(key, m('srvcards.limit.raisedShort'), { person: true });      // 한도 늘리기는 사람의 선택이다
  },
  // 일반 재개 규칙(세션·주관 기기 준비)을 그대로 따르고, 안 되면 일시정지로 둔 채 이유를 남긴다.
  resumeAfter(key, prefix, { person = false } = {}) {
    let reason = null, reasonMsg = null;
    try {
      this.change(key, 'resume', { person });
    } catch (error) {
      reason = error.message;reasonMsg = error.msg ?? null;
      const run = this.run(key);
      if (run.status === 'paused') {
        setMsg(run, 'reason', m('srvcards.limit.resumeFailed', prefix, reasonMsg ?? reason));
        this.store.put('runs', run);
      }
    }
    return { run: this.run(key), resumed: reason === null, ...(reason ? { reason, ...(reasonMsg ? { reasonMsg } : {}) } : {}) };
  },
  // 사람이 아닌 쪽(방해금지·대화 총괄)이 멈춰 둔 목표를 고쳐 시작하려 하면, 풀릴 때까지 기다리게 한다.
  assertAutoResume(run) {
    const project = run.projectId ? this.store.get('projects', run.projectId) : null;
    if (canAutoResume(project, run)) return;
    if (pausedByUser(run) && !autoStartHeld(project)) throw heldFault(m('srvcards.action.afterGoalResume'), 'goal-pause');
    throw heldFault(m('srvcards.action.afterResume'), 'user-pause');
  },
  // 목표 고치기: 지시를 설명 끝에 덧붙이고 완료 조건은 그대로 둔 채 새 버전으로 만든 뒤 재개한다.
  async fixGoal(key, note, {consumeBoundedFix=false, explicit=false, person=explicit} = {}) {
    if (!person) this.assertAutoResume(this.run(key));
    if (explicit) this.clearAccessBlock(this.run(key));      // 사람이 시킨 고치기는 명시적 재개다: 연속 무진척·막힘 보고를 비운다(총괄이 대신한 것은 한도를 그대로 지킨다)
    const instruction = text(note, '수정 지시', 4000), run = this.run(key);
    // 영어 프로젝트의 표지·보완 문장은 영어다(「이미 한 번 씀」은 fix-suggestion.js가 두 언어의 표지로 알아본다).
    const project = run.projectId ? this.store.get('projects', run.projectId) : null;
    const mark = `\n\n${projectText(project, '[수정 지시]', '[Fix instruction]')} ${isBoundedFix(instruction) ? projectText(project, BOUNDED_FIX, BOUNDED_FIX_EN) : instruction}`;
    await this.revise(key, run.workMode ? { goal: run.goal, description: `${run.description}${mark}`, keepCriteria: true }
      : { goal: `${run.goal}${mark}`, criteria: run.criteria, keepCriteria: true }, {markFix:true,consumeBoundedFix});
    return this.resumeAfter(key, m('srvcards.limit.goalFixed'), { person });
  },
  // 답 하나. 목록에 없는 ID(이미 처리됨·버전 변경)는 409와 현재 목록을 돌려줘 화면이 바로 새로 고쳐진다.
  // 한 tick 안에서 방해금지 루프·멈춘 항목 점검이 같은 결정 목록을 각각 만들던 것을 한 번으로 모은다: DB에 쓰기가 없고 5초 안이면 앞서 만든 목록을 다시 쓴다(쓰기가 있으면 새로 만든다).
  collectDecisionsShared() {
    const memo = this.decisionsMemo, writes = this.store.writeCount;
    if (memo && memo.writes === writes && this.now() - memo.at < 5000) return memo.value;
    const value = this.collectDecisions();
    this.decisionsMemo = { writes: this.store.writeCount, at: this.now(), value };
    return value;
  },
  async answerDecision(input, services = {}) {
    check(typeof input.id === 'string' && typeof input.option === 'string', m('srvcards.answer.checkInput'));
    check(!heldByLoop(this, input.id, services), m('srvcards.answer.held'), 409);
    const confirm=input.id.match(/^confirm:([0-9a-f-]{36}):v\d+:i\d+:([A-Za-z0-9_-]{1,40})$/i);
    if(confirm&&['approve','reject'].includes(input.option)){
      const request={runId:confirm[1],criterionId:confirm[2],passed:input.option==='approve',detail:input.text,
        expectedDeliveryId:input.seen,expectedDecisionVersion:input.decisionVersion};
      if(manualReceipt(this.store,request))return {result:this.run(confirm[1]),decisions:this.decisions(services)};
    }
    const priorRecovery=input.id.match(/^blocked:([0-9a-f-]{36}):v(\d+):i(\d+)$/i);
    if(priorRecovery && input.option==='review_recovery') {
      const run=this.store.get('runs',priorRecovery[1]), rec=run?.noProgressReview;
      if(rec?.explicit && rec.version===Number(priorRecovery[2]) && rec.iteration===Number(priorRecovery[3]) && this.noProgressBinding(run))
        return {result:run,decisions:this.decisions(services)};
    }
    const list = this.decisions(services), item = list.items.find(x => x.id === input.id);
    if (!item) throw Object.assign(new Fault(m('srvcards.answer.done'), 409), { data: { decisions: list } });
    if (item.kind === 'certificate') requirePermission(actorFrom(services), 'certificate');
    check(item.here, m('srvcards.answer.elsewhere', pick(String(item.where), item.whereMsg)), 409);
    const option = item.options.find(o => o.id === input.option);
    check(option, m('srvcards.answer.checkOption'));
    const note = typeof input.text === 'string' ? input.text : undefined;
    check(option.text !== 'required' || (note && note.trim()), m('srvcards.answer.needNote'));
    const result = await this.applyDecision(item, option.id, note, services, input);
    this.recordDecision(item, option.id, { by: services.quietLead ? 'quiet-lead' : services.viaChat ? `${actorFrom(services).channel}(대화)` : actorFrom(services).channel, note });      // 사본 기록(실패해도 답은 이미 처리됐다)
    return { result, decisions: this.decisions(services) };
  },
  // 묶음 승인(WO-12d): 선택 허용(고른 것만 허용, 나머지 거절)·모두 허용·모두 거절. always는 '항상 허용'으로 저장할 요청 ID(그 요청은 허용도 된다).
  async answerApprovalGroup(item, option, payload, services) {
    const known = new Map(item.requests.map(r => [r.id, r]));
    const list = value => (Array.isArray(value) ? [...new Set(value.filter(v => typeof v === 'string'))] : []);
    const always = list(payload?.always), picked = option === 'accept_all' ? [...known.keys()] : option === 'accept_selected' ? list(payload?.ids) : [];
    check([...always, ...picked].every(key => known.has(key)), m('srvcards.answer.checkPicked'), 409);
    check(always.every(key => known.get(key).always), m('srvcards.answer.onceOnly'), 409);
    check(option !== 'accept_selected' || picked.length || always.length, m('srvcards.answer.pickRequest'));
    const accepted = new Set([...picked, ...always]);
    // 저장(비동기)을 모두 끝낸 뒤, 아직 모두 대기 중인지 확인하고 곧바로(사이에 기다림 없이) 답한다: 일부만 처리돼 사라졌으면 아무 요청에도 답하지 않고 409.
    for (const key of always) await this.persistAlways(key, services);
    check([...known.keys()].every(key => this.approvals.peek(key)), m('srvcards.answer.done'), 409);
    for (const key of known.keys()) this.approvals.answer(key, accepted.has(key) ? 'accept' : 'decline');
    return { accepted: accepted.size, declined: known.size - accepted.size, always: always.length };
  },
  // 수정 지시 적용은 한 번에 끝나거나 아무것도 바꾸지 않는다: 먼저 수정할 수 있는지(역할 변경 중·실행 중인 세션·진행 중이거나 불확실한 전달) 확인하고,
  // 결정 대기 중인 목표는 일시정지한 뒤 고치되, 고치기가 실패하면 일시정지를 되돌려 원래 상태·사유로 복원한다. 방해금지가 건 일시정지의 사유는 사용자가 한 것처럼 남기지 않는다.
  async applyDecisionFix(runId, note, services = {}) {
    const run0 = this.run(runId), transient = message => Object.assign(new Fault(message, 409), { transient: true });
    check(!this.roleChangeBusy(run0.projectId), m('srvcards.answer.roleChange'), 409);
    const person = !services.quietLead && !services.viaChat;      // 사람이 결정함에서 직접 누른 수정
    if (!person) this.assertAutoResume(run0);
    if (this.runSessionIds(run0).some(key => this.running.has(key)) || this.store.where('deliveries', 'runId', runId).some(d => ['uncertain', 'running', 'claimed'].includes(d.status)))
      throw transient(m('srvcards.answer.agentBusy'));
    // 일시정지한 프로젝트의 목표와 평가·정지 중인 목표는 나중에 적용한다(고치면서 사용자의 일시정지를 풀지 않는다).
    if (run0.projectPause || ['evaluating', 'pausing'].includes(run0.status)) throw transient(m('srvcards.answer.agentBusy'));
    // 요청 사이에 있는 목표(결정 대기·다음 요청 대기·감시)는 잠깐 멈추고 고친다. 전에는 결정 대기만 멈춰서 나머지는 「일시정지하지 못해」 실패했다(결함 151).
    const wasWaiting = ['awaiting_user', 'ready', 'monitoring', 'waiting_result', 'waiting_review'].includes(run0.status);
    const before = wasWaiting ? Object.fromEntries(['status', 'reason', 'pausedAt', 'pausedMs', 'restartRecovery', 'recoveryDeliveryId', 'connectionWaits', 'connectionWaitReason', 'connectionCheck', 'pauseLog'].map(key => [key, structuredClone(run0[key])])) : null;
    if (wasWaiting) {
      this.change(runId, 'pause', { by: services.quietLead ? 'quiet-fix' : 'fix' });      // 고치려고 잠깐 멈춘 것은 사용자의 일시정지가 아니다. 방해금지가 건 것은 사유와 이력에 그렇게 남는다
    }
    // 총괄(방해금지·대화)이 접근이 거절된 뒤 목표를 고치면 확인 범위를 줄였을 수 있다: 사용자가 확인할 때 보이게 남긴다.
    const project = this.store.get('projects', run0.projectId);
    const denied = services.quietLead || services.viaChat ? (run0.quietDeniedAccess || []).filter(d => !d.need || needsGap(project, [d.need]).length).filter(d => d.original) : [];
    try {
      check(['paused', 'blocked'].includes(this.run(runId).status), m('srvcards.answer.pauseFailed'), 409);
      const fixed = await this.fixGoal(runId, note, { person: true });      // 시작해도 되는지는 위에서 확인했다
      if (denied.length) {
        const current = this.store.get('runs', runId);
        const before = current.accessNarrowed, commands = [...new Set([...(before?.commands || []), ...denied.map(d => d.original)])].slice(0, 6);
        const items = [...(before?.items || []), ...denied.map(({ tool, original }) => ({ tool, original }))].filter((d, i, all) => commands.includes(d.original) && all.findIndex(x => x.original === d.original) === i);
        current.accessNarrowed = { commands, items, at: this.now() };
        this.store.put('runs', current);
      }
      return fixed;
    } catch (error) {
      if (wasWaiting) {      // 아무것도 바꾸지 않은 것으로 되돌린다
        const current = this.store.get('runs', runId);
        if (current && current.status === 'paused' && current.version === run0.version) { Object.assign(current, before);this.store.put('runs', current); }
      }
      throw error;
    }
  },
  async applyDecision(item, option, note, services, payload = null) { return applyDecisionItem(this, item, option, note, services, payload); }
};
