// IDE 셸 및 원탁 좌석 스트립 순수 렌더러 (상태/네트워크 무관).
// XSS 방지를 위해 모든 사용자/모델 텍스트는 esc()로 처리한다.
import { clockText } from './render-progress.js';
import { planPosition } from './render-progress.js';
import { dropButton } from './render-drop-candidate.js';
import { countsAsHereDecision } from '../shared/decision-count.js';
import { sessionPending, notStarted } from '../shared/run-status.js';
import { esc } from '../shared/esc.js';
import { goalNo } from '../lib/goal-no.js';
import { pendingDecision } from '../shared/decision-pending.js';
import { capacityLine } from '../shared/capacity.js';
import { runningGoal } from './render-status.js';
import { t } from '../i18n/index.js';
import { ENDED_GOALS, goalsFinished } from '../shared/seat-state.js';

const WORK_KINDS = new Set(['quiet_lead', 'quiet_review', 'intake', 'user_chat', 'review', 'decision', 'autopilot_next', 'quiet_format']);

export function normalizeLayout(v) {
  return v === 'ide' ? 'ide' : 'studio';
}

export function normalizeTheme(v) {
  return v === 'dark' ? 'dark' : 'light';
}

export function seatRun(state,projectId,selectedRun) {
  const runs=(state.runs || []).filter(r=>r.projectId===projectId);
  const open=runs.filter(r=>!['completed','cancelled','limit_reached'].includes(r.status));
  return selectedRun ? runs.find(r=>r.id===selectedRun) || null : open.find(r=>!notStarted(r)) || open[0]
    || runs.find(r=>r.status==='limit_reached') || null;
}
export function timeLimitLabel(ms) {
  if(!Number.isFinite(ms))return t('shell.time.check');
  const minutes=Math.ceil(ms/60000),hours=Math.floor(minutes/60),rest=minutes%60;
  return hours ? t('shell.time.hours', hours, rest) : t('home.minutes', minutes);
}
export function renderRoundtableSeats(state = {}, projectId, {selectedRun, unavailable=false} = {}) {
  if (!projectId) return '';
  const projects = state.projects || [];
  const project = projects.find(p => p.id === projectId);
  if (!project) return '';

  const activeRun = seatRun(state,projectId,selectedRun);
  const sessions = state.sessions || [];
  const deliveries = state.deliveries || [];

  const roles = project.roles || {};
  // Keep these bindings aligned with decisionSession() and workSession() in the engine.
  // An active run's missing binding must not fall back to an unrelated project session.
  const leadSessionId = activeRun ? (activeRun.coordinatorId || activeRun.sessionId)
    : (project.intake?.lead?.sessionId || roles.leadSessionId);
  const workerSessionId = activeRun ? (activeRun.requiresReservation && activeRun.workerId ? activeRun.workerId : activeRun.sessionId)
    : (roles.workerSessionId || roles.agentSessionId);
  const reviewerSessionId = activeRun ? activeRun.reviewerId : roles.reviewerSessionId;

  const roleSpecs = [
    {
      key: 'coordinator',
      roleName: t('status.role.lead'),
      icon: '◈',
      sessionId: leadSessionId,
      fallbackDesc: t('shell.desc.lead')
    },
    {
      key: 'worker',
      roleName: t('status.role.worker'),
      icon: '⚙',
      sessionId: workerSessionId,
      fallbackDesc: activeRun ? t('shell.desc.workerActive') : t('shell.desc.workerIdle')
    },
    {
      key: 'reviewer',
      roleName: t('status.role.reviewer'),
      icon: '✓',
      sessionId: reviewerSessionId,
      fallbackDesc: t('shell.desc.reviewer')
    }
  ];

  // 끝난 목표를 보고 있거나 남은 목표가 없으면, 비어 있는 자리는 잘못이 아니라 목표가 끝나 놓아준 것이다.
  const projectRuns = (state.runs || []).filter(r => r.projectId === projectId);
  const finished = activeRun ? ENDED_GOALS.includes(activeRun.status) : goalsFinished(projectRuns);
  const cards = roleSpecs.map(spec => {
    const s = spec.sessionId ? sessions.find(item => item.id === spec.sessionId) : null;
    const isBusy = s && deliveries.some(d => d.sessionId === s.id && ['queued', 'claimed', 'running'].includes(d.status));
    const statusTone = !s ? 'idle' : s.state === 'disconnected' || s.state === 'approval_required' ? 'down' : isBusy ? 'working' : 'idle';
    const statusLabel = !s ? t(finished ? 'shell.seat.released' : 'shell.seat.unassigned') : s.state === 'disconnected' ? t('shell.seat.down') : s.state === 'approval_required' ? t('shell.seat.approval') : isBusy ? t('shell.seat.busy') : t('shell.seat.idle');

    const canReconnect = s?.transport === 'managed' && s.state === 'disconnected'
      && !deliveries.some(d => d.sessionId === s.id && d.status === 'uncertain');
    const leadReviews = spec.key === 'reviewer' && s && s.id === leadSessionId;      // 두 명 팀: 총괄과 같은 에이전트가 검토한다
    const providerLine = s ? `${leadReviews ? `${t('shell.seat.leadReviews')} · ` : ''}${s.provider}${s.model ? ' · ' + s.model : ''}` : t('shell.seat.connectLater');
    const desc = (s && s.task) || spec.fallbackDesc;
    const busyDelivery = s ? deliveries.find(d => d.sessionId === s.id && ['claimed', 'running'].includes(d.status)) : null;
    const doing = busyDelivery ? (WORK_KINDS.has(busyDelivery.kind) ? t(`shell.kind.${busyDelivery.kind}`) : (activeRun ? t('shell.doing.goal', `${goalNo(activeRun)}${String(activeRun.title || activeRun.goal || '').split('\n')[0].slice(0, 40)}`) : t('work.fallbackName'))) : '';
    const cap = s ? capacityLine(state.capacity?.[s.provider], state.capacityNow ?? Date.now()) : null;

    // 카드 전체가 그 역할 에이전트의 상세 화면으로 가는 버튼이다(카드를 덮는 버튼 + 그 위의 「다시 연결」). 에이전트가 아직 없으면 누를 수 없고 이유를 보인다.
    const open = s ? `<button type="button" class="seat-open hit-area" data-seat-open data-session-detail="${esc(s.id)}" aria-label="${t('shell.seat.detail', esc(spec.roleName))}"></button>`
      : `<button type="button" class="seat-open hit-area" disabled aria-label="${t('shell.seat.none', esc(spec.roleName))}"></button>`;
    return `<div class="roundtable-seat-card seat-${esc(spec.key)} tone-${statusTone}${s ? ' seat-openable' : ''}">${open}`
      + `<div class="seat-badge-row">`
      + `<span class="seat-role"><span class="seat-icon" aria-hidden="true">${spec.icon}</span> ${esc(spec.roleName)}</span>`
      + `<span class="seat-connection"><span class="seat-status-dot" title="${esc(statusLabel)}" role="img" aria-label="${esc(statusLabel)}"></span>`
      + (canReconnect ? `<button type="button" class="seat-reconnect" data-reconnect="${esc(s.id)}" data-seat-reconnect aria-label="${t('shell.seat.reconnectLabel', esc(spec.roleName))}">${t('shell.seat.reconnect')}</button>` : '')
      + `</span>`
      + `</div>`
      + `<div class="seat-provider">${esc(providerLine)}</div>`
      + `<div class="seat-live">${esc(statusLabel)}${doing ? ` · ${esc(doing)}` : ''}</div>`
      + (cap ? `<div class="seat-capacity${cap.known ? '' : ' unknown'}${cap.low ? ' low' : ''}" title="${esc(cap.title)}">${esc(cap.text)}</div>` : '')
      + `<div class="seat-desc">${t('shell.seat.desc', esc(desc))}</div>`      // 상태(유휴·작업 중)와 구분되는 역할 설명
      + (s || finished ? '' : `<div class="seat-hint hint">${t('shell.seat.created')}</div>`)
      + `</div>`;
  }).join('');

  const info=activeRun && state.runInfo?.[activeRun.id], limit=activeRun?.limits?.durationMs;
  const name=String(activeRun?.title || activeRun?.goal || '').split('\n')[0].slice(0,120);
  const disabled=unavailable || !info || !Number.isFinite(info.elapsedMs) || !Number.isFinite(limit)
    || !['ready','waiting_result','evaluating','waiting_review','monitoring','awaiting_user','paused','blocked','limit_reached'].includes(activeRun?.status)
    || Math.max(limit,info?.elapsedMs || 0)+1800000>86400000;
  const firstReason=!info||!Number.isFinite(info.elapsedMs)||!Number.isFinite(limit)?t('shell.time.reason.state'):Math.max(limit,info?.elapsedMs||0)+1800000>86400000?t('shell.time.reason.max'):unavailable?t('shell.time.reason.offline'):t('shell.time.reason.status');
  // 끝난 목표에는 남은 시간도 「+30분」도 없다: 결과 한 줄만 둔다.
  const timer=activeRun && ENDED_GOALS.includes(activeRun.status) ? `<div class="seat-timer"><strong>${t(`goals.timer.state.${activeRun.status}`)}</strong></div>` : activeRun ? `<div class="seat-timer" role="group" aria-label="${t('shell.time.leftOf', esc(name))}" data-goal-timer="${esc(activeRun.id)}" data-version="${esc(activeRun.version)}" data-duration="${esc(limit)}">`
    + `<strong>${t('shell.time.left')}</strong><span class="seat-timer-goal">${esc(name)}</span><div class="seat-timer-row"><span data-goal-time-left>${t('shell.time.checking')}</span>`
    + `<button type="button" data-add-goal-time aria-label="${t('shell.time.add', esc(name))}"${disabled?` disabled aria-disabled="true" title="${esc(firstReason)}"`:''}>${t('shell.time.plus')}</button></div><span class="seat-timer-limit">${t('shell.time.cap', esc(timeLimitLabel(limit)))}</span><span data-goal-time-reason class="seat-timer-limit">${esc(disabled?firstReason:'')}</span></div>` : '';
  return `<div class="roundtable-seats-inner${timer?' has-timer':''}" role="region" aria-label="${t('shell.seats.label')}">${cards}${timer}</div>`;
}

export function renderIdeExplorer(state = {}, { selectedProject, selectedRun, decisions = [] } = {}) {
  const projects = state.projects || [];
  const runs = state.runs || [];
  const sessions = state.sessions || [];
  const hereDecisions = decisions.filter(countsAsHereDecision);

  const projectItems = projects.map(p => {
    const pRuns = runs.filter(r => r.projectId === p.id);
    const pDecisions = hereDecisions.filter(d => {
      if (d.projectId === p.id) return true;
      if (d.runId) {
        const r = runs.find(item => item.id === d.runId);
        return r && r.projectId === p.id;
      }
      return false;
    });

    const isProjActive = selectedProject === p.id && !selectedRun;
    const isProjExpanded = selectedProject === p.id;

    const unitItems = pRuns.map(r => {
      const isRunActive = selectedRun === r.id;
      const judging=pendingDecision(r,state.deliveries);
      const statusIcon = r.status === 'completed' ? '✓'
        : runningGoal(r, state.deliveries) ? '●'
        : ['blocked', 'awaiting_user', 'decision_pending'].includes(r.status) && !judging ? '!'
        : '◌';
      const statusTone = r.status === 'completed' ? 'completed'
        : runningGoal(r, state.deliveries) ? 'working'
        : ['blocked', 'awaiting_user', 'decision_pending'].includes(r.status) && !judging ? 'attention'
        : 'idle';
      const title = r.title || r.goal?.split('\n')[0] || r.id;      // 서버가 준 사용자용 짧은 제목이 먼저

      return `<li class="ide-tree-unit ${isRunActive ? 'active' : ''}">`
        + `<button type="button" class="ide-tree-btn" data-ide-run="${esc(r.id)}" data-ide-run-project="${esc(p.id)}">`
        + `<span class="ide-unit-icon tone-${statusTone}" aria-hidden="true">${statusIcon}</span>`
        + `<span class="ide-unit-title">${esc(goalNo(r) + title)}</span>`
        + `</button>`
        + `</li>`;
    }).join('');

    // 승인한 계획에서 아직 시작하지 않은 목표도 보인다(흐리게 「대기」).
    const planned = (planPosition(p, runs)?.waiting || []).map(g => `<li class="ide-tree-unit ide-tree-planned"><span class="ide-tree-btn" title="${esc(g.title)}"><span class="ide-unit-icon tone-idle" aria-hidden="true">·</span>`
      + `<span class="ide-unit-title">${esc(g.title)}</span><span class="ide-planned-tag">${t('goals.progress.waiting')}</span></span>${dropButton(p.id, g.id, g.title)}</li>`).join('');

    const badge = pDecisions.length
      ? `<span class="badge warning ide-decision-badge">${pDecisions.length}</span>`
      : '';

    return `<div class="ide-tree-group ${isProjExpanded ? 'expanded' : ''}">`
      + `<div class="ide-tree-proj ${isProjActive ? 'active' : ''}">`
      + `<button type="button" class="ide-tree-btn ide-proj-btn" data-ide-project="${esc(p.id)}">`
      + `<span class="ide-proj-chevron" aria-hidden="true">${isProjExpanded ? '▾' : '▸'}</span>`
      + `<span class="ide-proj-name">${esc(p.name || p.id)}</span>`
      + `${badge}`
      + `</button>`
      + `</div>`
      + (isProjExpanded && (unitItems || planned) ? `<ul class="ide-tree-units">${unitItems}${planned}</ul>` : '')
      + `</div>`;
  }).join('');

  // 미분류 목표 섹션 (있을 때만)
  const unassignedRuns = runs.filter(r => !r.projectId);
  const unassignedSection = unassignedRuns.length ? (() => {
    const isUnassignedActive = selectedProject === 'unassigned';
    return `<div class="ide-tree-group">`
      + `<div class="ide-tree-proj ${isUnassignedActive ? 'active' : ''}">`
      + `<button type="button" class="ide-tree-btn ide-proj-btn" data-ide-project="unassigned">`
      + `<span class="ide-proj-chevron" aria-hidden="true">▾</span>`
      + `<span class="ide-proj-name">${t('shell.tree.unassigned')} (${unassignedRuns.length})</span>`
      + `</button>`
      + `</div>`
      + `</div>`;
  })() : '';

  const activeSessions = sessions.filter(s => s.state !== 'disconnected'), pendingSessions = sessions.filter(sessionPending);
  const workingSessions = sessions.filter(s => ['working', 'running'].includes(s.state));

  return `<div class="ide-explorer-inner">`
    + `<div class="ide-explorer-head">`
    + `<span>${t('shell.tree.heading')}</span>`
    + `<button type="button" class="link-button ide-new-btn" data-ide-new-project title="${t('shell.tree.newTitle')}">${t('shell.tree.new')}</button>`
    + `</div>`
    + `<div class="ide-explorer-tree">`
    + (projectItems || `<p class="hint empty-hint">${t('shell.tree.empty')}</p>`)
    + unassignedSection
    + `</div>`
    + `<div class="ide-explorer-foot">`
    + `<button type="button" class="ide-sessions-summary-btn" data-view="sessions">`
    + `<span>${t('shell.agents.label')}</span> <strong>${activeSessions.length || !pendingSessions.length ? t('shell.agents.ready', activeSessions.length, workingSessions.length) : t('shell.agents.pending', pendingSessions.length)}</strong>`
    + `</button>`
    + `</div>`
    + `</div>`;
}

export function renderIdeStatusbar(state = {}, { selectedProject, decisions = [], connectionText = '', receivedAt = null } = {}) {
  const runs = state.runs || [];
  const deliveries = state.deliveries || [];
  const hereDecisions = decisions.filter(countsAsHereDecision);
  const runningRuns = runs.filter(r => runningGoal(r, deliveries));

  const projects = state.projects || [];
  const proj = selectedProject && selectedProject !== 'unassigned'
    ? projects.find(p => p.id === selectedProject)
    : null;
  const projName = proj ? proj.name || proj.id : (selectedProject === 'unassigned' ? t('shell.tree.unassigned') : '');

  const reservations = state.resources?.scheduler?.reservations || [];
  const activeReservations = reservations.filter(r => ['granted', 'running'].includes(r.phase));

  return `<div class="ide-statusbar-inner">`
    + `<div class="ide-status-left">`
    + `<span class="ide-status-item live-indicator"><span class="dot" aria-hidden="true"></span> ${esc(connectionText || t('common.connection.local'))}</span>`
    + (projName ? `<span class="ide-status-item proj-indicator">◈ ${esc(projName)}</span>` : '')
    + `<span class="ide-status-item">${t('shell.bar.running', runningRuns.length)}</span>`
    + (hereDecisions.length ? `<span class="ide-status-item warn-indicator">${t('shell.bar.decisions', hereDecisions.length)}</span>` : '')
    + `</div>`
    + `<div class="ide-status-right">`
    + (activeReservations.length ? `<span class="ide-status-item">${t('shell.bar.reservations', activeReservations.length)}</span>` : '')
    + (receivedAt ? `<span class="ide-status-item hint-indicator">${t('work.fresh.at', clockText(receivedAt))}</span>` : '')
    + `</div>`
    + `</div>`;
}
