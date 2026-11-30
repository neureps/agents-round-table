// 홈과 작업 화면이 같은 상태를 읽는다. 목표 완료와 프로젝트 전체 완료를 구분하고 진행률을 추측하지 않는다.
import { workStatusStrip, requestLabel } from './work-status-strip.js';
import { preparingRevision } from '../shared/run-status.js';
import { renderProgressRows, renderProgressLine, planPosition, nowText, clockText } from './render-progress.js';
import { stallLine, stallKind, autopilotStopLine } from './render-decisions.js';
import { renderContinuation } from './render-continuation.js';
import { goalStatus, nowLine } from './render-status.js';
import { pendingDecision } from '../shared/decision-pending.js';
import { esc } from '../shared/esc.js';
import { t, dateLocale } from '../i18n/index.js';
import { goalNo } from '../lib/goal-no.js';
import { ENDED as ended, sessionDown } from '../shared/run-status.js';
const line = value => String(value ?? '').split('\n').find(s => s.trim())?.trim().slice(0, 120) || '';
// 방해금지 중이라 총괄이 처리하는 항목(quietLock)과, 「이번 한 번 허용」을 기다리는 프로젝트의 다음 계획 제안은 할 일에 겹쳐 올리지 않는다(결정함에는 남는다). 그 멈춤을 정하면 계획 카드가 다시 보인다.
const NEXT_PLAN = new Set(['intakeplan', 'intakegoal']);
export function todoDecisions(decisions = []) {
  const waiting = new Set(decisions.filter(d => d.kind === 'hardstop').map(d => d.projectId));
  return decisions.filter(d => !d.quietLock && !(NEXT_PLAN.has(d.kind) && waiting.has(d.projectId)));
}
export function workDecisions(projectId, runs = [], decisions = []) {
  const ids = new Set(runs.filter(r => projectId === 'unassigned' ? !r.projectId : r.projectId === projectId).map(r => r.id));
  return todoDecisions(decisions).filter(d => (d.projectId === projectId || ids.has(d.runId)) && !d.info && d.options?.length && d.here !== false);
}
export function workSummary(project, { runs = [], sessions = [], deliveries = [], decisions = [], receivedAt = null, connectionIssue = false, now = Date.now(), progress: progressByRun = null } = {}) {
  const mine = runs.filter(r => (project.id === 'unassigned' ? !r.projectId : r.projectId === project.id)).sort((a, b) => (b.createdAt || 0) - (a.createdAt || 0));
  const live = mine.find(r => !ended.has(r.status) && deliveries.some(d => d.runId === r.id && d.version === r.version && ['claimed','running'].includes(d.status)))
    ?? mine.find(r => ['waiting_result', 'waiting_review', 'evaluating'].includes(r.status))
    ?? mine.find(r => !ended.has(r.status)), latest = live ?? mine[0], intake = project.intake;
  const own = workDecisions(project.id, runs, decisions);
  const judging=pendingDecision(live,deliveries);
  const here = nowLine(live ?? null, { sessions, deliveries: deliveries.filter(d => d.runId === live?.id && d.version === live?.version), project, now });
  let stage = 'plan', current = here.text, next = here.next || t('work.next.default');
  if (live) {
    stage = live.status === 'waiting_review' || live.reviewPending ? 'review' : 'working';
    next = stage === 'review' ? t('work.next.review') : t('work.next.evidence');
    if (['blocked', 'paused', 'pausing', 'awaiting_user'].includes(live.status)) stage = 'waiting';
  } else if (intake?.status === 'setup') {
    const pending = (intake.attachmentUploads || []).filter(u => ['pending', 'failed'].includes(u.status)).length;
    current = pending ? t('work.setup.uploads', pending) : t('work.setup.ready');
    next = pending ? t('work.setup.next.uploads') : t('work.setup.next');
  } else if (intake?.status === 'asking') {
    current = t('work.asking');
    next = t('work.asking.next');
  } else if (intake?.status === 'waiting') {
    current = t('work.waiting');
    next = t('work.waiting.next');
  } else if (project.completion?.status === 'verified') {
    stage = 'done'; current = t('work.verified'); next = t('work.verified.next');
  } else if (project.autopilot?.done) {
    stage = 'endCheck';
    current = t('work.endCheck');
  } else if (mine.length && mine.every(r => ended.has(r.status))) {
    stage = 'nextStep';
    current = t('work.completedCount', mine.filter(r => r.status === 'completed').length);
  }
  if (live?.status === 'evaluating' && !judging) { stage = 'verify'; current = t('work.verifying'); }
  if (judging) {stage='judging';current=t('status.judging.reason');next=t('status.judging.next');}
  // 요청이 도는 동안에는 위쪽 안내와 같은 이름을 쓴다(결정함의 카드는 수로 보인다).
  const mine2 = live ? deliveries.filter(d => d.runId === live.id && d.version === live.version) : [];
  const request = [...mine2].filter(d => ['queued', 'claimed', 'running'].includes(d.status)).sort((a, b) => (b.createdAt || 0) - (a.createdAt || 0))[0];
  const revising = live ? preparingRevision(live, mine2, now) : false;
  const running = request && ['claimed', 'running'].includes(request.status) && !judging && !['blocked', 'paused', 'awaiting_user', 'limit_reached'].includes(live.status);
  const deciding = live?.quietDeciding === true;
  const busy = running || revising || deciding || live?.connectionCheck === 'running';
  if (own.length && !busy) stage = 'decision';
  if (intake?.planDeferred) { stage = 'deferred'; current = t('work.deferred'); next = t('work.deferred.next'); }
  // 연결 상태를 볼 에이전트: 지금 이 프로젝트의 역할 세션(총괄·실행·리뷰)과 가장 최근 목표의 세션. 지난 목표가 쓰던 보존용 세션은 뺀다.
  const roles = project.roles || {};
  const ids = new Set([roles.leadSessionId, roles.workerSessionId, roles.reviewerSessionId, roles.agentSessionId, latest?.sessionId, latest?.workerId, latest?.reviewerId].filter(Boolean));
  if (!roles.leadSessionId && intake?.lead?.sessionId) ids.add(intake.lead.sessionId);
  const agents = sessions.filter(s => ids.has(s.id)), down = agents.some(sessionDown);
  const app = agents.some(s => s.interface === 'app');
  const stale = receivedAt !== null && now - receivedAt > 30000;
  if (connectionIssue || stale) {
    stage = 'connection';
    current = t('work.stale', current);
  }
  const freshness = `${receivedAt ? t('work.fresh.at', clockText(receivedAt)) : t('work.fresh.unknown')}`
    + `${connectionIssue ? t('work.fresh.reconnect') : stale ? t('work.fresh.late') : ''}`
    + `${down ? t('work.fresh.down') : ''}${app ? t('work.fresh.app') : ''}`;
  let action = own.length ? 'decisions' : intake && intake.status !== 'confirmed' ? 'intake' : 'project';
  let todo = own.length ? t('work.todo.decisions', own.length) : t('work.todo.none');
  if (!own.length && intake?.status === 'setup') todo = t('work.todo.setup');
  else if (!own.length && intake?.status === 'waiting') todo = t('work.todo.answer');
  else if (!own.length && live?.status === 'paused') {
    action = 'run'; todo = live.startedAt == null ? t('work.todo.start') : t('work.todo.resume');
  } else if (!own.length && live?.status === 'awaiting_user' && !judging) { action = 'run'; todo = t('work.todo.judge'); }
  // 지금 하는 일: 에이전트가 낸 스트림에서 뽑은 한 줄이 상태 문장보다 앞선다(연결이 늦거나 결정이 필요할 때는 그 안내를 그대로 둔다).
  const progress = live ? progressByRun?.[live.id] || null : null;
  if (progress?.now && progress.running && stage !== 'connection' && !judging) current = nowText(progress);
  // 상태 이름표는 하나다: 지금 무언가 도는 중이면(요청·연결 확인·수정 준비) 위쪽 안내가 쓰는 이름을 그대로 쓴다.
  const named = live && stage !== 'connection' && busy ? workStatusStrip({ state: { projects: [project], runs: mine, deliveries, sessions }, view: 'goals', selectedProject: project.id, selectedRun: live.id, decisions: own })?.label : null;
  if (deciding && stage !== 'connection') { current = t('status.quietDeciding.reason');next = t('status.quietDeciding.next');action = 'project';todo = t('work.todo.none'); }
  return { stage: named || t(`work.stage.${stage}`), stageId: stage, progress, current: line(current).replace(t('status.now.prefix'), '').trim(), next: line(next), count: own.length, latest,
    goal: (latest ? goalNo(latest) : '') + line(latest?.title || latest?.goal || intake?.spec?.outcome || (intake?.attachmentOnly ? t('work.goal.backlog') : intake?.requirement) || latest?.goal || t('work.goal.together')), freshness,
    action, todo };
}
const rows = s => `<dl class="work-lines"><div><dt>${t('work.now')}</dt><dd>${esc(s.current)}</dd></div><div><dt>${t('work.next')}</dt><dd>${esc(s.next)}</dd></div>`
  + renderProgressRows(s.progress)
  + `<div><dt>${t('work.mine')}</dt><dd>${esc(s.todo)}</dd></div></dl>`;
export function renderWorkSummary(project, state) {
  const s = workSummary(project, state);
  const only = s.count === 1 ? workDecisions(project.id, state.runs, state.decisions)[0] : null;
  const action = only?.kind === 'confirm' && only.page === 'run' ? `<button type="button" class="primary" data-manual-decision="${esc(only.id)}">${t('work.button.report')}</button>`
    : s.count ? `<button type="button" class="primary" data-work-decisions="${esc(project.id)}">${t('work.button.decisions', s.count)}</button>`
    : s.action === 'run' ? `<button type="button" class="primary" data-run="${esc(s.latest.id)}">${s.latest.startedAt == null ? t('work.button.start') : t('work.button.resume')}</button>`
    : s.action === 'intake' ? `<button type="button" class="primary" data-open-intake="${esc(project.id)}">${t('work.button.intake')}</button>` : '';
  return `<section class="card work-summary" aria-label="${t('work.summary.label')}"><div class="section-title"><h2>${t('work.summary.title')}</h2><span class="pill">${esc(s.stage)}</span></div>`
    + `<p class="work-outcome">${esc(s.goal)}</p>${rows(s)}<p class="hint">${esc(s.freshness)}</p><div class="work-actions">${action}`
    + `<button type="button" class="quiet" data-open-activity="${esc(project.id)}">${t('work.summary.evidence')}</button></div>`
    + `${project.completion?.status === 'verified' ? renderContinuation(project, { embedded: true, runs: state.runs }) : ''}</section>`;
}
// 카드 HTML을 「상태 수신 시각 줄」과 나머지로 가른다: 나머지가 같으면 홈은 카드를 다시 그리지 않고 그 줄의 글자만 바꾼다.
export function freshSplit(html) {
  const m = /<p class="hint" data-fresh>([^<]*)/.exec(html);
  return { stable: html.replace(/(<p class="hint" data-fresh>)[^<]*/, '$1'), fresh: m ? m[1].replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&#39;/g, "'") : null };
}
export function homeCards(state) {
  const projects = [...(state.projects || [])].filter(p => p.completion?.status !== 'verified').sort((a, b) => (b.createdAt || 0) - (a.createdAt || 0));
  if (state.runs?.some(r => !r.projectId)) projects.push({ id: 'unassigned', name: t('work.unassigned') });
  const decisions = state.decisionsFailed ? [] : todoDecisions(state.decisions || []).filter(d => (!d.info && d.options?.length && d.here !== false) || (d.here === false && ['approval','approvalgroup','permission','access','hardstop'].includes(d.kind)));
  const timed = d => (d.kind === 'approval' || d.kind === 'approvalgroup' ? 0 : 1);      // 시간이 지나면 거절되는 허가 요청이 맨 위(결함 88)
  const todo = [...decisions].sort((a, b) => timed(a) - timed(b)).map(d => {
    const project = projects.find(p => p.id === d.projectId) || projects.find(p => (state.runs || []).some(r => r.id === d.runId && r.projectId === p.id));
    const title = (d.here === false ? t('work.where.check', d.where || t('work.where.app')) : '') + (line(d.summary || d.detail || d.title) || t('work.needsCheck'));
    const action = d.kind === 'confirm' && d.page === 'run' ? `data-manual-decision="${esc(d.id)}"`
      : d.pageOnly && d.page !== 'run' && d.projectId ? `data-open-intake="${esc(d.projectId)}"`
      : `data-home-decision="${esc(d.id)}"`;
    return { id: `decision:${d.id}`, html: `<article class="card home-todo"><strong>${esc(project?.name || d.title || t('work.fallbackName'))}</strong><p>${esc(title)}</p><button type="button" class="primary" ${action}>${d.kind === 'confirm' ? t('work.button.report') : t('work.open')}</button></article>` };
  });
  if (!state.decisionsFailed) for (const project of projects) {
    if (decisions.some(d => d.projectId === project.id || (state.runs || []).some(r => r.id === d.runId && r.projectId === project.id))) continue;
    const s = workSummary(project, state);
    if (!['intake', 'run'].includes(s.action) || s.todo === t('work.todo.none')) continue;
    const action = s.action === 'intake' ? `data-open-intake="${esc(project.id)}"` : `data-run="${esc(s.latest.id)}"`;
    todo.push({ id: `project:${project.id}`, html: `<article class="card home-todo"><strong>${esc(project.name || t('work.fallbackName'))}</strong><p>${esc(s.todo)}</p><button type="button" class="primary" ${action}>${t('work.open')}</button></article>` });
  }
  if (!todo.length) todo.push({ id: 'empty', html: `<p class="hint">${state.decisionsFailed ? t('work.todo.failed') : t('work.todo.empty')}</p>` });
  const work = projects.map(project => {
    const s = workSummary(project, state), r = s.latest;
    const mine = (state.deliveries || []).filter(d => d.runId === r?.id && d.version === r?.version).sort((a,b) => (b.createdAt || 0) - (a.createdAt || 0));
    const judging=pendingDecision(r,mine);
    const active = ['waiting_result', 'waiting_review', 'evaluating'].includes(r?.status) && !state.connectionIssue && !(state.receivedAt && Date.now() - state.receivedAt > 30000) ? mine.find(d => ['claimed','running'].includes(d.status)) : null;
    const session = (state.sessions || []).find(x => x.id === active?.sessionId);
    const roleId = active && (active.kind === 'review' ? 'reviewer' : ['decision', 'intake', 'autopilot_next'].includes(active.kind) ? 'lead' : active.sessionId === r.reviewerId ? 'reviewer' : active.sessionId === r.workerId ? 'worker' : r.workerId ? 'lead' : 'worker');
    const role = roleId && t(`status.role.${roleId}`);
    const goal = r && !ended.has(r.status) ? goalStatus(r, {deliveries: mine, sessions: state.sessions || []}) : null;
    // 홈도 위쪽 안내·「지금 이 작업」과 같은 이름표를 쓴다.
    const stage = s.stageId === 'connection' || s.stageId === 'decision' || judging || r?.status === 'evaluating' ? s.stage : active ? requestLabel(active, r) : goal?.label || s.stage;
    const current = judging ? s.current : r?.status === 'evaluating' ? t('work.verifying') : active?.status === 'claimed' ? t('work.card.claimed', role, session?.name || t('work.owner'))
      : active?.status === 'running' ? t(roleId === 'reviewer' ? 'work.card.reviewing' : 'work.card.working', role, session?.name || t('work.owner')) : s.current;
    return { id: `project:${project.id}`, html: `<article class="card work-card"><div class="hr-top"><strong>${esc(project.name || t('work.fallbackName'))}</strong><span class="pill">${esc(stage)}</span></div>`
      + `<p class="work-outcome">${esc(s.goal)}</p>${renderProgressLine(s.progress, planPosition(project, state.runs || [])) || `<p>${esc(current)}</p>`}${stallLine(project) ? (stallKind(project) === 'stall' ? `<p class="stall-note" role="alert">⚠ ${esc(stallLine(project))}</p>` : `<p class="hint" role="status">${esc(stallLine(project))}</p>`) : ''}${!stallLine(project) && autopilotStopLine(project) ? `<p class="stall-note" role="status">⚠ ${esc(autopilotStopLine(project))}</p>` : ''}<p class="hint" data-fresh>${esc(s.freshness)}${state.sseIssue ? t('work.fresh.sse') : ''}</p>${project.id === 'unassigned' ? '' : `<button type="button" class="quiet" data-open-project-chat="${esc(project.id)}">${t('work.chat')}</button> `}<button type="button" class="quiet" data-project="${esc(project.id)}">${t('work.view')}</button></article>` };
  });
  if (!work.length) work.push({ id: 'empty', html: `<p class="hint">${t('work.none')}</p>` });
  // 결정 카드가 많아도 총괄과 바로 말할 수 있게 맨 위에 프로젝트마다 「대화」 단축 버튼을 둔다.
  const chat = projects.filter(p => p.id !== 'unassigned').slice(0, 6).map(p => `<button type="button" class="quiet home-chat-shortcut" data-open-project-chat="${esc(p.id)}">${t('work.chatWith', esc(p.name || t('work.fallbackName')))}</button>`);
  return { chat: chat.length ? [{ id: 'chat', html: `<div class="home-chat-row">${chat.join(' ')}</div>` }] : [], todo, work };
}
export function renderWorkCards(state) {
  const {todo, work} = homeCards(state);
  return `<section><h2>${t('home.group.todo')}</h2>${todo.map(c => c.html).join('')}</section><section><h2>${t('home.group.work')}</h2>${work.map(c => c.html).join('')}</section>`;
}
export function renderWorkRecent({ projects = [], runs = [] }) {
  const completed = projects.filter(p => p.completion?.status === 'verified');
  const completedHtml = completed.length ? `<section class="card"><h2>${t('work.recent.completed')}</h2>${completed.map(p =>
     `<button type="button" class="full quiet" data-project="${esc(p.id)}">${t('work.recent.verified', esc(p.name))}</button>`).join('')}</section>` : '';
  const recent = runs.filter(r => r.status === 'completed').sort((a, b) => (b.createdAt || 0) - (a.createdAt || 0)).slice(0, 3);
  if (!recent.length) return completedHtml;
  return completedHtml + `<details class="advanced-fold" data-adv="recent-goals"><summary>${t('work.recent.summary', recent.length)}</summary>`
    + `<p class="hint">${t('work.recent.note')}</p>`
    + recent.map(r => `<button type="button" class="full quiet" data-project="${esc(r.projectId || 'unassigned')}">`
      + `${esc(projects.find(p => p.id === r.projectId)?.name || t('home.project.none'))} · ${esc(goalNo(r) + line(r.title || r.goal))}</button>`).join('') + '</details>';
}
