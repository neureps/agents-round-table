// Pure view helpers for the project screen (session status boxes, project pause/resume).
// No DOM, no fetch: app.js feeds them the /api/state snapshot and inserts the returned HTML.
import { sameNative } from '../shared/format.js';
import { esc } from '../shared/esc.js';
import { t, dateLocale } from '../i18n/index.js';
import { PROVIDER_NAMES, SESSION_ROLE_NAMES } from '../shared/labels.js';
export const escapeHtml = esc;

const ENDED = new Set(['completed', 'cancelled', 'limit_reached']);
const PAUSABLE = new Set(['ready', 'waiting_result', 'evaluating', 'waiting_review', 'monitoring', 'awaiting_user']);
const ALIVE = new Set(['prepared', 'idle', 'working', 'terminal']);
const KINDS = new Set(['work', 'review', 'nudge', 'decision', 'resource_plan']);
const RELEASES = new Set(['released', 'pending', 'running', 'unknown']);

export const providerLabel = provider => PROVIDER_NAMES[provider] || String(provider || t('project.providerUnknown'));
export const roleLabel = role => SESSION_ROLE_NAMES[role] || t('project.roleUnset');
const inProject = (run, projectId) => projectId === 'unassigned' ? !run.projectId : run.projectId === projectId;
const short = value => String(value || '').slice(0, 8);
const clock = value => value ? new Date(value).toLocaleTimeString(dateLocale(), { hour: '2-digit', minute: '2-digit', second: '2-digit' }) : '—';

// ---- Session status boxes ------------------------------------------------------------
// One box per agent (its session) linked to a goal of the project that has not ended (paused and pausing included).
export function sessionBoxes(state, projectId, labels = {}) {
  const runs = (state?.runs || []).filter(run => inProject(run, projectId) && !ENDED.has(run.status));
  const byId = new Map((state?.sessions || []).map(session => [session.id, session]));
  const workers = new Set(runs.map(run => run.workerId).filter(Boolean));
  const reservations = state?.resources?.scheduler?.reservations || [], deliveries = state?.deliveries || [];
  const seen = new Set(), boxes = [];
  for (const run of runs) for (const sessionId of [run.sessionId, run.workerId, run.reviewerId]) {
    const session = sessionId && byId.get(sessionId);
    if (!session || seen.has(session.id)) continue;
    seen.add(session.id);
    const alive = ALIVE.has(session.state);
    const working = deliveries.some(d => d.sessionId === session.id && ['claimed', 'running'].includes(d.status))
      || (Boolean(session.nativeId) && reservations.some(r => r.status === 'running' && sameNative(r.sessionId, session.nativeId)));
    const role = run.coordinatorId === session.id ? t('project.role.lead') : workers.has(session.id) ? t('labels.role.worker') : roleLabel(session.role);
    const stateLabel = labels[session.state] || session.state || t('project.unavailable');
    const route = session.connection || session.transport || t('project.unavailable');
    // Hardware this agent currently uses under a promise-based reservation (it told the supervisor it started).
    const names = new Map((state?.resources?.scheduler?.resources || []).map(r => [r.id, r.name]));
    const inUse = reservations.filter(
      r => r.mode === 'honor' && r.status === 'running' && r.honor?.state === 'in_use' && sameNative(r.sessionId, session.nativeId)
    ).map(r => names.get(r.resourceId) || t('project.hardware'));
    boxes.push({ sessionId: session.id, inUse, role, name: session.name || short(session.id), provider: providerLabel(session.provider), alive, working,
      text: `${role}/${session.name || short(session.id)} (${providerLabel(session.provider)})`, stateLabel,
      detail: `${stateLabel} · ${short(session.nativeId) || t('project.noId')} · ${route}${working ? t('project.working') : ''}`
        + `${inUse.length ? t('project.inUse', inUse.join(', ')) : ''}` });
  }
  return boxes;
}

function boxHtml(box, extra = '') {
  const label = `${t('project.box.label', box.text, box.detail)}${extra ? ` · ${extra}` : ''}`;
  return `<span class="session-box ${box.alive ? 'alive' : 'down'}${box.working ? ' working' : ''}${box.remote ? ' remote' : ''}`
    + `" role="listitem" tabindex="0" title="${escapeHtml(label)}" aria-label="${escapeHtml(label)}">`
    + `<span class="mark" aria-hidden="true">${box.alive ? '●' : '✕'}</span>`
    + `<span class="text">${escapeHtml(box.text)}</span>${box.working ? `<span class="work-tag">${t('project.box.working')}</span>` : ''}`
    + `${(box.inUse || []).length ? `<span class="hw-note">${t('project.box.using', escapeHtml(box.inUse.join(', ')))}</span>` : ''}`
    + `${extra ? `<span class="stale-note">${escapeHtml(extra)}</span>` : ''}</span>`;
}
export function renderSessionBoxes(boxes) {
  return boxes.length ? boxes.map(box => boxHtml(box)).join('') : '';
}

// Read-only boxes from a peer snapshot.
export function remoteSessionBoxes(peer, project, labels = {}) {
  const stale = Boolean(peer?.lastError || peer?.stale);
  const runs = (project?.runs || []).filter(run => !ENDED.has(run.status));
  const byId = new Map((project?.sessions || []).map(session => [session.id, session]));
  const ids = [...new Set(runs.map(run => run.sessionId).filter(Boolean))];
  return ids.map(sessionId => byId.get(sessionId)).filter(Boolean).map(session => {
    const stateLabel = labels[session.state] || session.state || t('project.unavailable');
    const alive = ALIVE.has(session.state) && !stale;
    // Newer peers send the agent's name and role; an older peer's snapshot has neither, so the ID is shown instead.
    const text = session.name
      ? `${roleLabel(session.role)}/${session.name} (${providerLabel(session.provider)})`
      : t('project.remote.label', short(session.nativeId || session.id), providerLabel(session.provider));
    return { sessionId: session.id, remote: true, alive, working: false, text, stateLabel, stale,
      note: stale ? t('project.remote.stale', peer?.receivedAt ? clock(peer.receivedAt) : t('project.remote.never')) : '',
      detail: `${stateLabel} · ${short(session.nativeId) || t('project.noId')}${t('project.viewOnly')}` };
  });
}
export function renderRemoteSessionBoxes(boxes) {
  return boxes.map(box => boxHtml(box, box.note)).join('');
}

// ---- Project pause / resume ----------------------------------------------------------
export function projectPauseSummary(state, projectId) {
  const runs = (state?.runs || []).filter(run => inProject(run, projectId) && projectId !== 'unassigned');
  const targets = runs.filter(run => run.projectPause && ['pausing', 'paused'].includes(run.status));
  const pausing = targets.filter(run => run.status === 'pausing');
  const pausable = runs.filter(run => !run.projectPause && (PAUSABLE.has(run.status) || (run.status === 'paused' && run.restartRecovery)));
  const inflight = pausing.reduce((sum, run) => sum + (state?.pauses?.[run.id]?.inflight?.length || 0), 0);
  const userPause = (state?.projects || []).find(p => p.id === projectId)?.userPause;
  const stuck = !userPause && runs.some(run => !run.projectPause && run.status === 'blocked');      // 막힌 목표만 있어도 멈출 수 있다(방해금지가 다시 시도한다)
  const held = Boolean(userPause) && !targets.length;      // 멈춘 목표가 없어도 프로젝트는 일시정지 중이다
  const since = targets.length ? Math.min(...targets.map(run => run.projectPause.at)) : held ? userPause.at : null;
  return { ...(held ? { held } : {}), targets: targets.length, pausing: pausing.length, paused: targets.length - pausing.length, inflight, since,
    canPause: pausable.length > 0 || stuck, canResume: held || targets.length > 0 && pausing.length === 0, resumeWaits: pausing.length > 0 };
}

export function pauseBanner(summary, now = Date.now()) {
  if (summary.held) return `<span class="badge warning">${t('project.paused.tag')}</span> ${t('project.paused.heldBody', clock(summary.since))}`;
  if (!summary.targets) return '';
  if (summary.pausing) {
    const seconds = Math.max(0, Math.floor((now - summary.since) / 1000));
    return `<span class="badge warning">${t('project.pausing.tag')}</span> `
      + t('project.pausing.body', summary.inflight, summary.since, t('project.pausing.time', Math.floor(seconds / 60), String(seconds % 60).padStart(2, '0')));
  }
  return `<span class="badge warning">${t('project.paused.tag')}</span> ${t('project.paused.body', summary.paused, clock(summary.since))}`;
}

// Where each agent stopped, per goal. Reservation release is shown from the live state when present.
export function checkpointRows(state, projectId, labels = {}) {
  const byId = new Map((state?.sessions || []).map(session => [session.id, session]));
  const rows = [];
  for (const run of (state?.runs || []).filter(run => inProject(run, projectId) && run.projectPause && run.status === 'paused' && run.pauseCheckpoint)) {
    const cp = run.pauseCheckpoint, live = state?.pauses?.[run.id]?.release || cp.goal.reservations || [];
    rows.push({ type: 'goal', runId: run.id, goal: run.goal,
    summary: t('project.cp.summary', cp.goal.passed, cp.goal.total, cp.goal.iteration, cp.goal.messages),
      remaining: cp.goal.remaining, resume: t(`project.cp.resume.${['resume', 'awaiting_user', 'monitoring'].includes(cp.resumeAs) ? cp.resumeAs : 'other'}`),
      reservations: live.map(item => t(`project.release.${RELEASES.has(item.release) ? item.release : 'unknown'}`)),
        notes: [cp.goal.savedResult ? t('project.cp.saved') : '', cp.goal.reviewPending ? t('project.cp.review') : '',
        cp.goal.uncertain ? t('project.cp.uncertain', cp.goal.uncertain) : ''].filter(Boolean) });
    for (const member of cp.sessions) {
      const current = byId.get(member.sessionId), last = member.lastDelivery;
      rows.push({ type: 'session', runId: run.id, name: member.name || short(member.sessionId), provider: providerLabel(member.provider),
      role: ['worker', 'reviewer', 'coordinator'].includes(member.role) ? t(`labels.role.${member.role}`) : roleLabel(current?.role),
        where: last ? `${KINDS.has(last.kind) ? t(`project.kind.${last.kind}`) : last.kind} ${last.status === 'succeeded' ? t('project.cp.done') : last.status} · ${clock(last.at)}`
          + `${last.summary ? ` · ${last.summary}` : ''}` : t('project.cp.noWork'),
        turn: member.lastTurnId ? short(member.lastTurnId) : '', duringPause: member.finishedDuringPause?.length || 0,
        status: labels[current?.state] || current?.state || t('project.unavailable') });
    }
  }
  return rows;
}

export function renderCheckpoint(rows) {
  if (!rows.length) return '';
  const body = rows.map(row => row.type === 'goal'
    ? `<tr class="goal-row">`
      + `<th colspan="4">${escapeHtml(row.goal)}<span class="source">${escapeHtml(row.summary)}${t('project.cp.onResume', escapeHtml(row.resume))}</span>`
      + `${row.remaining.length ? `<span class="source">${t('project.cp.remaining', row.remaining.map(escapeHtml).join(' · '))}</span>` : ''}`
      + `${row.reservations.length ? `<span class="source">${t('project.cp.bookings', row.reservations.map(escapeHtml).join(' · '))}</span>` : ''}`
      + `${row.notes.map(note => `<span class="source">${escapeHtml(note)}</span>`).join('')}</th></tr>`
    : `<tr><td>${escapeHtml(row.name)} (${escapeHtml(row.provider)})</td><td>${escapeHtml(row.role)}</td>`
      + `<td>${escapeHtml(row.where)}${row.turn ? `<span class="source">${t('project.cp.lastTurn', escapeHtml(row.turn))}</span>` : ''}`
      + `${row.duringPause ? `<span class="source">${t('project.cp.during', row.duringPause)}</span>` : ''}</td><td>${escapeHtml(row.status)}</td></tr>`).join('');
  return `<div class="table-scroll"><table class="criteria-table checkpoint-table"><caption>${t('project.cp.caption')}</caption><thead><tr><th>${t('project.cp.agent')}</th><th>${t('project.cp.role')}</th>`
    + `<th>${t('project.cp.where')}</th><th>${t('project.cp.state')}</th></tr></thead><tbody>${body}</tbody></table></div>`;
}

// 재개 결과 줄은 그 목표에 아직 해당할 때만 보인다: 「재개됨」은 그 목표가 이어지는 동안, 보류·건너뜀은 멈춰 있는 동안.
// 목표가 끝났거나 다시 일시정지·재개됐으면 지나간 기록이다.
export function currentResumeResults(results, runs = []) {
  return (results || []).filter(item => {
    const run = runs.find(r => r.id === item.runId);
    if (!run || ['completed', 'cancelled', 'limit_reached', 'skipped'].includes(run.status)) return false;
    const paused = ['paused', 'pausing'].includes(run.status);
    return item.outcome === 'resumed' ? !paused : paused || run.status === 'blocked';
  });
}
export function renderResumeResults(results) {
  if (!results?.length) return '';
  return `<ul class="resume-results">`
    + `${
      results.map(item => `<li>${escapeHtml(item.goal)} — `
        + `${item.outcome === 'resumed' ? `<span class="badge success">${t('project.resumed')}</span>` : `<span class="badge warning">${t('project.held')}</span> ${escapeHtml(item.reason || '')}`}`
        + `</li>`).join('')
    }`
    + `</ul>`;
}

// Auto-filled head of the handoff memo when a project pause is confirmed (the user writes below it).
export const handoffTemplate = () => t('project.memo.template');
export function pauseMemoText(state, projectId, labels = {}) {
  const rows = checkpointRows(state, projectId, labels);
  if (!rows.length) return '';
  const lines = [
    t('project.memo.head', clock(Math.max(...(state.runs || []).filter(
          run => run.projectPause && run.pauseCheckpoint && inProject(run, projectId)
        ).map(run => run.pauseCheckpoint.at))))
  ];
  for (const row of rows) {
    if (row.type === 'goal') {
      lines.push(`- ${row.goal} · ${row.summary}${t('project.cp.onResume', row.resume)}`);
      if (row.remaining.length) lines.push(`  ${t('project.cp.remaining', row.remaining.join(' · '))}`);
      if (row.reservations.length) lines.push(`  ${t('project.cp.bookings', row.reservations.join(' · '))}`);
      for (const note of row.notes) lines.push(`  ${note}`);
    } else lines.push(`  · ${row.name} (${row.role}): ${row.where}`);
  }
  return lines.join('\n');
}
