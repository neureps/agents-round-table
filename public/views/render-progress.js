// 진행 현황의 글(순수 함수): 「지금 하는 일」 한 줄, 마지막 동작과 지난 시간, 조용한 시간, 계획에서의 위치.
import { esc } from '../shared/esc.js';
import { toolKind, commandKind } from '../shared/tool-groups.js';
import { isEnded, notStarted } from '../shared/run-status.js';
import { t, dateLocale } from '../i18n/index.js';

export const QUIET_MS = 3 * 60_000;
export const agoText = (at, now = Date.now()) => {
  const seconds = Math.max(0, Math.round((now - at) / 1000));
  return seconds < 60 ? t('goals.progress.seconds', seconds) : seconds < 3600 ? t('goals.progress.minutes', Math.floor(seconds / 60)) : t('goals.progress.hours', Math.floor(seconds / 3600));
};
// 화면을 다시 그리지 않아도 지난 시간이 흐르게 하는 칸(access: tickAgo).
const ago = (at, now) => `<span data-ago="${esc(at)}">${esc(agoText(at, now))}</span>`;
export const clockText = at => new Date(at).toLocaleTimeString(dateLocale(), { hour: '2-digit', minute: '2-digit', hour12: false });
export const nowText = p => (p?.now ? `${p.now.text}${p.now.total ? ` (${p.now.done}/${p.now.total})` : ''}` : '');
export const quietFor = (p, now = Date.now()) => { const since = p?.lastAt || p?.startedAt;return p?.running && since && now - since >= QUIET_MS ? Math.floor((now - since) / 60_000) : 0; };
export function lastActionText(p) {
  if (!p?.last) return '';
  const kind = toolKind(p.last.tool), target = p.last.target || '', word = kind === 'command' ? commandKind(target) : null;
  if (word && word !== 'other') return t(`goals.progress.cmd.${word}`);
  return target ? t(`goals.progress.did.${kind}`, target) : t(`goals.progress.did.${kind}Hidden`);
}
// 승인한 계획에서 지금 어디인가: { total, done, current(1부터, 도는 목표가 없으면 0), waiting: [{index, title}], extra? } 또는 null.
// extra: 계획이 시작된 뒤 계획에 없이 더한 목표(완료했거나 진행 중인 것만. 그만둔 예전 시도는 세지 않는다). 없으면 칸이 없다.
export function planPosition(project, runs = []) {
  const goals = project?.intake?.firstGoals || [], choices = (project?.intake?.goalChoices || []).filter(c => c.status !== 'skipped');
  if (project?.intake?.status !== 'confirmed' || (project.intake.goalChoices || []).length < 2) return null;      // 후보를 빼서 하나만 남아도 대기 후보는 계속 보인다
  const runOf = c => runs.find(r => r.id === c.runId);
  const done = choices.filter(c => runOf(c)?.status === 'completed').length;
  const going = run => !isEnded(run.status) && !notStarted(run);
  const live = choices.findIndex(c => { const run = runOf(c);return run && going(run); });
  const mine = new Set(choices.map(c => c.runId).filter(Boolean)), began = Math.min(...runs.filter(r => mine.has(r.id)).map(r => r.createdAt || 0), Infinity);
  const added = runs.filter(r => r.projectId === project.id && !mine.has(r.id) && (r.createdAt || 0) >= began && (r.status === 'completed' || !isEnded(r.status)));
  const extra = added.length ? { total: added.length, done: added.filter(r => r.status === 'completed').length, running: added.some(going) } : null;
  return { ...(extra ? { extra } : {}), total: choices.length, done, current: live + 1, waiting: choices.filter(c => !c.runId && c.status === 'proposed').map(c => ({ index: c.index, id: c.id || `${project.id}:${c.index}`, title: String(goals[c.index]?.title || '') })) };
}
// 모든 화면이 같은 두 숫자를 쓴다: 완료한 수 / 전체, 그리고 지금 몇 번째가 도는지.
export const extraText = extra => (extra ? `${t('goals.progress.extraDone', extra.done, extra.total)}${extra.running ? ` · ${t('goals.progress.extraRunning')}` : ''}` : '');
export const planText = position => (!position ? '' : [t('goals.progress.planDone', position.done, position.total), position.current ? t('goals.progress.planRunning', position.current) : '', extraText(position.extra)].filter(Boolean).join(' · '));
// 「지금 이 작업」 아래의 진척 줄.
export function renderProgressRows(p, now = Date.now()) {
  if (!p) return '';
  const quiet = quietFor(p, now), last = lastActionText(p);
  const original = p.last?.raw && !last.includes(p.last.raw) ? ` <details class="progress-raw"><summary>${t('goals.progress.original')}</summary><code>${esc(p.last.raw)}</code></details>` : '';
  return (last ? `<div><dt>${t('goals.progress.last')}</dt><dd>${ago(p.last.at, now)} · ${esc(last)}${original}</dd></div>` : '')
    + `<div><dt>${t('goals.progress.count')}</dt><dd>${esc(t('goals.progress.counts', p.files, p.commands))}</dd></div>`
    + (quiet ? `<div class="progress-quiet" role="status"><dt>⚠</dt><dd>${esc(t('goals.progress.quiet', quiet))}</dd></div>` : '');
}
// 홈 카드 한 줄: 「계획 1/6 · 지금: … (3/8) · 12초 전」.
export function renderProgressLine(p, position, now = Date.now()) {
  const parts = [position ? esc(planText(position)) : '', p?.now ? esc(t('goals.progress.now', nowText(p))) : '', p?.lastAt ? ago(p.lastAt, now) : '', quietFor(p, now) ? `⚠ ${esc(t('goals.progress.quiet', quietFor(p, now)))}` : ''].filter(Boolean);
  return parts.length ? `<p class="progress-line">${parts.join(' · ')}</p>` : '';
}
// 프로젝트의 도는 요청(대화 맨 위 고정 줄): 실행 중인 것이 먼저, 그 다음 가장 최근.
export const projectProgress = (state, projectId) => Object.values(state?.progress || {}).filter(p => p.projectId === projectId)
  .sort((a, b) => Number(b.running) - Number(a.running) || (b.lastAt || 0) - (a.lastAt || 0))[0] || null;
export function tickAgo(root, now = Date.now()) {
  for (const node of root?.querySelectorAll?.('[data-ago]') || []) node.textContent = agoText(Number(node.dataset.ago), now);
}
