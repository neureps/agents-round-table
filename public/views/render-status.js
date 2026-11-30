// 시작했는지·지금 도는지·멈췄는지를 한눈에 보이는 상태 배지(순수 함수, DOM·네트워크 없음). 목표 카드·프로젝트 상단·홈 진행 카드가 같은 판정을 쓴다.
// tone: run(초록 실행 중) · wait(노랑 시작 대기·내 차례) · stop(빨강 정지·멈춤) · done(회색 완료). reason은 한 줄, next는 다음에 할 일(없으면 빈 문자열).
import { preparingRevision } from '../shared/run-status.js';
import { modelDisplayName } from '../shared/model-names.js';
import { networkEvidence } from '../shared/network-evidence.js';
import { roleMarks } from './render-role-line.js';
import { pendingDecision } from '../shared/decision-pending.js';
import { esc } from '../shared/esc.js';
import { t } from '../i18n/index.js';
const WORKING = new Set(['claimed', 'running']);
const FLOWING = new Set(['ready', 'waiting_result', 'evaluating', 'waiting_review', 'monitoring']);
// 「진행 중」인 목표(IDE 사이드바 ●·아래 막대의 실행 수·프로젝트 요약이 같은 판정을 쓴다): 흐르는 상태, 정지를 마무리하는 중, 총괄이 판단하는 중.
export const runningGoal = (run, deliveries = []) => run.quietDeciding || preparingRevision(run, deliveries) || FLOWING.has(run.status) || run.status === 'pausing' || Boolean(pendingDecision(run, deliveries));
const make = (tone, label, reason = '', next = '', action = '') => ({ tone, label, reason, next, action });
const line = text => String(text ?? '').split('\n')[0].trim().slice(0, 120);

// deliveries: 상태 스냅샷의 전달 목록. 이 목표의 마지막 전달이 지금 상태를 가장 잘 말한다.
export function goalStatus(run, { deliveries = [], sessions = [] } = {}) {
  if (!run) return null;
  if(pendingDecision(run,deliveries)) return make('run', t('status.judging'), t('status.judging.reason'), t('status.judging.next'));
  const mine = deliveries.filter(d => d.runId === run.id).sort((a, b) => (a.createdAt || 0) - (b.createdAt || 0)), last = mine.at(-1);
  const started = run.startedAt !== null && run.startedAt !== undefined;
  if (run.quietDeciding) return make('run', t('status.quietDeciding'), t('status.quietDeciding.reason'));
  if (preparingRevision(run, deliveries)) return make('run', t('status.revising'), t('status.revising.reason'));
  switch (run.status) {
    case 'completed': return make('done', t('status.completed'), line(run.reason));
    case 'cancelled': return make('done', t('status.cancelled'), line(run.reason));
    case 'limit_reached': return make('stop', t('status.stopped'), line(run.reason) || t('status.limit.reason'), t('status.limit.next'));
    case 'blocked': return make('stop', t('status.stopped'), line(run.reason) || t('status.blocked.reason'), t('status.blocked.next'), 'decisions');
    case 'awaiting_user': return make('wait', t('status.yourTurn'), line(run.reason) || t('status.yourTurn.reason'), t('status.answerInInbox'), 'decisions');
    case 'skipped': return make('stop', t('status.skipped'), line(run.reason) || t('status.skipped.reason'), t('status.skipped.next'));
    case 'stopped_hard': return make('stop', t('status.hard'), line(run.reason) || t('status.hard.reason'), t('status.hard.next'));
    case 'pausing': return make('wait', t('status.pausing'), t('status.pausing.reason'));
    case 'parked': case 'paused':
      return started ? make('stop', t('status.paused'), line(run.reason) || t('status.paused.reason'), t('status.paused.next'))
        : make('wait', t('status.notStarted'), line(run.reason) || t('status.notStarted.reason'), t('status.notStarted.next'));
    default:
  }
  if (!FLOWING.has(run.status)) return make('wait', t('status.checking'), line(run.reason));
  if (last && WORKING.has(last.status)) return make('run', t('status.running'), t('status.running.reason'));
  if (last && ['not_sent', 'uncertain'].includes(last.status)) {
    return last.status === 'uncertain'
      ? make('stop', t('status.stopped'), t('status.uncertain.reason'), t('status.checkInInbox'), 'decisions')
      : make('stop', t('status.stopped'), line(last.reason) || t('status.notSent.reason'), t('status.notSent.next'), 'decisions');
  }
  if (last?.status === 'queued') {
    const busy = deliveries.some(d => d.sessionId === last.sessionId && d.id !== last.id && WORKING.has(d.status));
    const held = sessions.find(s => s.id === last.sessionId)?.state === 'terminal';
    return make('wait', t('status.waiting'), held ? t('status.held.terminal')
      : busy ? t('status.held.busy') : (line(run.reason) || t('status.soon')));
  }
  if (run.status === 'monitoring') return make('run', t('status.running'), t('status.monitoring'));
  const waitsForTimetable = run.requiresReservation === true && run.reservationSkipped !== true && run.resourcePlan && !run.resourcePlan.usedBy;
  return make('wait', t('status.waiting'), waitsForTimetable ? t('status.timetable') : (line(run.reason) || t('status.soon')));
}

// 접수 중인 프로젝트·역할 바꾸는 프로젝트의 상태. 접수는 사양이 확정되기 전까지, 그 뒤에는 목표 상태가 이어받는다.
export function intakeStatus(project, { runs = [] } = {}) {
  const intake = project?.intake;
  if (!intake) return null;
  switch (intake.status) {
    case 'confirmed': {
      // 사양 확정 뒤: 후보를 요청하는 중 → 승인 대기 → (후보가 없으면) 다시 요청. 목표가 시작되면 목표 상태가 이어받는다.
      const choices = intake.goalChoices || [];
      if (intake.goalsRequest) return make('run', t('status.intake.preparing'), t('status.intake.preparing.reason'));
      if (choices.some(c => c.status === 'starting')) return make('run', t('status.intake.starting'), t('status.intake.starting.reason'));
      const waiting = choices.filter(c => c.status === 'proposed').length;
      if (waiting) return make('wait', t('status.intake.approve'), t('status.intake.approve.reason', waiting), t('status.intake.approve.next'), 'intake');
      const started = runs.some(r => r.projectId === project.id);
      if (!choices.length && !started) {
        return make('wait', t('status.intake.none'), intake.goalsError || t('status.intake.none.reason'),
          t('status.intake.none.next'), 'intake');
      }
      return null;
    }
    case 'setup': return make('wait', t('status.notStarted'), t('status.setup.reason'), t('status.setup.next'), 'decisions');
    case 'asking': return make('run', t('status.asking'), t('status.asking.reason'));
    case 'waiting': return make('wait', t('status.answer'), t('status.answer.reason'), t('status.answer.next'), 'decisions');
    case 'confirming': return make('run', t('status.confirming'), t('status.confirming.reason'));
    case 'review': return make('wait', t('status.review'), t('status.review.reason'), t('status.checkInInbox'), 'decisions');
    case 'failed': return make('stop', t('status.stopped'), line(intake.error) || t('status.failed.reason'), t('status.failed.next'), 'decisions');
    default: return null;
  }
}
export function roleChangeStatus(project) {
  const change = project?.roleChange;
  if (!change) return null;
  if (['finishing', 'saving', 'rebinding', 'resuming'].includes(change.status)) {
    return make('run', t('status.roles'), line(change.reason) || t('status.roles.reason'));
  }
  if (change.status === 'failed') return make('stop', t('status.stopped'), line(change.reason) || t('status.roles.failed.reason'), t('status.roles.failed.next'));
  return null;
}

// 프로젝트 하나의 대표 배지. 접수·역할 바꾸기가 진행 중이면 그것이 먼저, 아니면 열린 목표 중 가장 알아야 할 것(멈춤 > 실행 중 > 대기 > 완료)이다.
const RANK = { stop: 0, run: 1, wait: 2, done: 3 };
export function projectStatus(project, runs = [], { deliveries = [], sessions = [] } = {}) {
  const early = intakeStatus(project, { runs }) || roleChangeStatus(project);
  if (early) return { ...early, count: 1 };
  const states = runs.filter(r => r.projectId === project?.id && r.status !== 'cancelled').map(r => goalStatus(r, { deliveries, sessions })).filter(Boolean);
  if (!states.length) return null;
  const open = states.filter(s => s.tone !== 'done'), pool = open.length ? open : states;
  const best = [...pool].sort((a, b) => RANK[a.tone] - RANK[b.tone])[0];
  return { ...best, count: pool.length };
}

export function renderStatusBadge(status, { large = false } = {}) {
  if (!status) return '';
  const more = status.count > 1 ? `<span class="status-more">${t('status.more', status.count - 1)}</span>` : '';
  return `<span class="status-badge tone-${status.tone}${large ? ' large' : ''}" data-status="${status.tone}"><strong>${esc(status.label)}</strong>${more}`
    + `${status.reason ? `<span class="status-reason">${esc(status.reason)}</span>` : ''}`
    + `${status.next ? `<span class="status-next">${t('status.next', esc(status.next))}</span>` : ''}</span>`;
}

// 지우기 버튼 판정(서버 규칙과 같다): 모델 작업 중인 목표가 있으면 「중지」, 접수 질문 생성·역할 바꾸기 중이면 둘 다 숨김, 아니면 「지우기」.
const ROLE_BUSY = new Set(['finishing', 'saving', 'rebinding', 'resuming']);
export const runBusy = (run, deliveries = []) => ['evaluating', 'pausing'].includes(run?.status)
  || deliveries.some(d => d.runId === run?.id && WORKING.has(d.status));
export function deleteMode(project, runs = [], deliveries = []) {
  if (!project) return 'none';
  if (runs.some(r => r.projectId === project.id && runBusy(r, deliveries))) return 'stop';
  if (project.intake?.status === 'asking' || ROLE_BUSY.has(project.roleChange?.status)) return 'none';
  return 'delete';
}
export const deleteConfirmText = ({ runs = 0, sessions = 0, stopFirst = false } = {}) => (stopFirst ? t('status.delete.stopFirst') : '') + (sessions ? t('status.delete.sessions', sessions)
  : t('status.delete.runs', runs)) + t('status.delete.again');

// ---- 목표 상자 안의 에이전트 칩(2026-10-20): 역할 · 세션 이름 · 모델 + 그 에이전트의 지금 상태 ----
// 상태 판정(순수): 세션 state와 이 목표의 열린 전달의 조합. 멈춤 = 전달 결과 불확실·보내지 못함·세션이 알 수 없음·승인 필요, 진행 중 = 지금 턴을 도는 중
// (세션 working 또는 claimed/running 전달), 그 밖에는 대기 중(쉬거나 차례를 기다림).
const STOPPED_SESSION = new Set(['unknown', 'approval_required', 'failed', 'terminal']);
const modelOf = s => (s.model ? `${modelDisplayName(s.provider, s.model)}${s.effort ? ` ${s.effort}` : ''}` : t('status.model.default'));
export function agentState(session, deliveries = []) {
  if (session?.removedAt) return { label: t('status.agent.removed'), tone: 'wait' };
  const mine = deliveries.filter(d => d.sessionId === session?.id);
  if (!session || STOPPED_SESSION.has(session.state) || mine.some(d => ['uncertain', 'not_sent'].includes(d.status))) return { tone: 'stop', label: t('status.stopped') };
  if (session.state === 'working' || mine.some(d => WORKING.has(d.status))) return { tone: 'run', label: t('status.agent.running') };
  return { tone: 'wait', label: t('status.agent.waiting') };
}
// 칩 목록(순수): 이 목표에 묶인 세션만. 총괄이 있으면(workerId) 총괄 · 실행 · 리뷰, 없으면 실행 · 리뷰.
export function agentChips(run, { sessions = [], deliveries = [] } = {}) {
  if (!run) return [];
  const marks = roleMarks(run);
  const by = id => sessions.find(s => s.id === id), mine = deliveries.filter(d => d.runId === run.id);
  const rows = [[run.workerId ? t('status.role.lead') : t('status.role.worker'), run.sessionId, marks.main], [t('status.role.worker'), run.workerId, marks.worker], [t('status.role.reviewer'), run.reviewerId,
    marks.reviewer]].filter(([, id]) => id);
  return rows.map(([role, id, mark]) => {
    const session = by(id), state = agentState(session, mine);
    return { role, id, name: session?.name ?? (['completed', 'cancelled'].includes(run.status) ? t('status.agent.archived') : t('status.agent.missing')), model: session ? modelOf(session) : '', mark, ...state };
  });
}
const chipHtml = chip => `<span class="agent-chip ${chip.tone}" role="listitem"${chip.mark ? ` title="${esc(chip.mark)}"` : ''}>`
  + `<span class="agent-state">${esc(chip.label)}</span> <strong>${esc(chip.role)}</strong> · ${esc(chip.name)}`
  + `${chip.model ? ` · ${esc(chip.model)}` : ''}${chip.mark ? ` <small class="agent-mark">${esc(chip.mark)}</small>` : ''}</span>`;
export function renderAgentChips(run, context) {
  const chips = agentChips(run, context);
  return chips.length ? `<p class="agent-chips" role="list" aria-label="${t('status.agent.list')}">${chips.map(chipHtml).join('')}</p>` : '';
}
// 어느 열린 목표에도 묶이지 않은 세션(프로젝트가 만든 세션만): 「대기 중 세션」 접힘 한 줄. runs: 이 프로젝트의 목표들.
export function idleSessions(projectId, runs = [], sessions = []) {
  const open = new Set(runs.filter(r => !['completed', 'cancelled', 'limit_reached'].includes(r.status)).flatMap(r => [r.sessionId, r.workerId,
    r.reviewerId]).filter(Boolean));
  const mine = sessions.filter(s => s.createdFor === projectId || runs.some(r => [r.sessionId, r.workerId, r.reviewerId].includes(s.id)));
  return mine.filter(s => !open.has(s.id));
}
export function renderIdleSessions(list) {
  if (!list.length) return '';
  return `<details class="advanced-fold idle-sessions"><summary>${t('status.agent.idle', list.length)}</summary>`
    + `<p class="agent-chips">${list.map(s => `<span class="agent-chip wait">`
    + `<span class="agent-state">${t('status.agent.waiting')}</span> ${esc(s.name)} · ${esc(modelOf(s))}</span>`).join('')}</p></details>`;
}

// ---- 「지금」 한 줄(홈 진행 카드와 활동 페이지가 같은 함수를 쓴다) ----
// 지금 턴을 도는 에이전트가 있으면 「지금: 실행 〈세션〉이 〈목표〉 작업 중 · n분」, 없으면 목표 상태 한 줄. next는 다음 개입 지점(자동 진행의 것이 있으면 그것).
const roleOfSession = (run, sessionId) => (sessionId === run.reviewerId ? t('status.role.reviewer') : sessionId === run.workerId ? t('status.role.worker') : run.workerId ? t('status.role.lead') : t('status.role.worker'));
export function nowLine(run, { sessions = [], deliveries = [], project = null, now = Date.now() } = {}) {
  if (!run) {
    const ap = project?.autopilot;
    return { text: ap?.stopped ? t('status.now.autopilotStopped', ap.stopped.reason) : t('status.now.none'), next: ap?.next || '', tone: 'wait' };
  }
  const title = line(run.goal).slice(0, 40), mine = deliveries.filter(d => d.runId === run.id), status = goalStatus(run, { deliveries, sessions });
  const live = mine.filter(d => WORKING.has(d.status)).sort((a, b) => (b.createdAt || 0) - (a.createdAt || 0))[0];
  const next = project?.autopilot?.next || status?.next || '';
  if (live) {
    const session = sessions.find(s => s.id === live.sessionId), passed = Math.max(0, Math.floor((now - (live.createdAt || now)) / 60000));
    return { text: t('status.now.working', roleOfSession(run, live.sessionId), session?.name ?? t('status.now.agent'), title, passed < 1 ? t('home.minutes.under') : t('home.minutes', passed)), next,
      tone: 'run' };
  }
  return { text: t('status.now.state', title, `${status?.label ?? run.status}${status?.reason ? ` · ${status.reason}` : ''}`), next, tone: status?.tone ?? 'wait' };
}

// Codex 세션이 ssh를 하려다 샌드박스 네트워크에 막혔는지(순수 판정). 모델의 말만으로는 판정하지 않는다: 이 목표의 최근 전달 3건 중 도구 실행 기록(commandLog)에 ssh 명령이 있고,
// 그 전달의 실패 이유·CLI 진단(reason·diagnostic)에 Operation not permitted·EPERM이 있을 때만 허용 안내를 돌려준다. 회신 글에서만 나온 경우는 허용을 권하지 않고 확인하지 못했다고만 알린다.
export function codexNetworkHint(run, { sessions = [], deliveries = [] } = {}) {
  if (!run) return '';
  const ids = [run.sessionId, run.workerId].filter(Boolean);
  if (!sessions.some(s => ids.includes(s.id) && s.provider === 'codex')) return '';
  const recent = deliveries.filter(d => d.runId === run.id).sort((a, b) => (b.createdAt || 0) - (a.createdAt || 0)).slice(0, 3);
  const evidence = recent.map(d => d.networkEvidence || networkEvidence(d));
  const system = evidence.some(e => e.toolBlocked);
  const said = !system && evidence.some(e => e.agentClaim);
  if (system) return t('status.net.system', t('status.net.allow'));
  return said ? t('status.net.claim') : '';
}
export const renderCodexNetworkHint = (run, context) => {
  const hint = codexNetworkHint(run, context);
  return hint ? `<p class="${hint === t('status.net.claim') ? 'hint' : 'warning-box'} codex-hint" role="status">${esc(hint)}</p>` : '';
};
