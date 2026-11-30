// 프로젝트 활동 페이지(순수 함수: DOM·네트워크 없음): 맨 위 「지금」 줄과 다음 개입 지점, 아래 시간순(최신 먼저) 한 줄 목록. 모든 글은 이스케이프한다.
// items: 서버 GET /api/projects/<id>/activity의 목록. fresh: 지난 그림에 없던 항목 id의 집합(새 항목 강조).
import { nowLine } from './render-status.js';
import { esc } from '../shared/esc.js';
import { t } from '../i18n/index.js';
const KIND = { request: 'wait', reply: 'run', problem: 'stop', auto: 'run', decision: 'wait', event: 'wait' };
// 종류의 [이름, 색]. 모르는 종류는 기록으로 보인다.
const kind = value => { const id = Object.hasOwn(KIND, value) ? value : 'event';return [t(`goals.activity.kind.${id}`), KIND[id]]; };
const two = value => String(value).padStart(2, '0');
// 보는 사람의 브라우저 시간대.
const clock = ms => { const date = new Date(ms);return `${two(date.getHours())}:${two(date.getMinutes())}`; };
const day = ms => { const date = new Date(ms);return `${two(date.getMonth() + 1)}/${two(date.getDate())}`; };

// 증분 읽기: 이미 가진 목록에서 가장 늦은 시각 2초 전부터만 서버에 묻고(같은 id는 합쳐 한 번만), 최신순으로 limit개만 남긴다.
export const sinceOf = items => (items.length ? Math.max(...items.map(item => item.at)) - 2000 : 0);
export function mergeActivity(known = [], incoming = [], limit = 120) {
  const byId = new Map(known.map(item => [item.id, item]));
  for (const item of incoming) byId.set(item.id, item);
  return [...byId.values()].sort((a, b) => b.at - a.at || (a.id < b.id ? 1 : -1)).slice(0, limit);
}
// 목록의 행들(활동 페이지와 프로젝트 화면의 현황 카드가 같은 행을 쓴다).
export function activityRows(items = [], fresh = new Set()) {
  return items.map(item => {
    const [label, tone] = kind(item.kind);
    const detailLink = item.deliveryId ? ` <button type="button" class="quiet" data-record-detail="${esc(item.deliveryId)}">${t('goals.activity.detail')}</button>` : '';
    const body = item.detail ? `<details class="advanced-fold"><summary>${esc(item.text)}</summary><pre class="prewrap">${esc(item.detail)}</pre></details>`
      : esc(item.text) + detailLink;
    const stamp = new Date(item.at).toISOString();
    return `<li class="activity-row ${tone}${fresh.has(item.id) ? ' is-new' : ''}" data-activity-id="${esc(item.id)}"><time datetime="${stamp}">`
      + `${day(item.at)} ${clock(item.at)}</time><span class="badge ${tone}">${esc(label)}</span><div class="activity-text">${body}</div></li>`;
  }).join('');
}
// 프로젝트 화면의 현황 카드: 「지금」 줄과 최근 5항목, 「현황 전체 보기」 링크. items가 아직 없으면(읽는 중) 지금 줄만.
export function renderLiveCard(project, { runs = [], sessions = [], deliveries = [], items = [], now = Date.now() } = {}) {
  if (!project) return '';
  const mine = runs.filter(run => run.projectId === project.id), live = mine.filter(run => !['completed', 'cancelled', 'limit_reached'].includes(run.status))
    .sort((a, b) => (b.createdAt || 0) - (a.createdAt || 0))[0] ?? null;
  const here = nowLine(live, { sessions, deliveries, project, now }), rows = activityRows(items.slice(0, 5));
  return `<section class="card live-card ${here.tone}" aria-label="${t('goals.activity.panel')}" aria-live="polite"><div class="section-title"><div><h2>${t('goals.activity.title')}</h2>`
    + `<p class="activity-now-line"><strong>${esc(here.text)}</strong></p>${here.next ? `<p class="hint">${t('goals.activity.next', esc(here.next))}</p>` : ''}</div>`
    + `<button type="button" class="quiet" data-open-activity="${esc(project.id)}">${t('goals.activity.all')}</button></div>`
    + `${rows ? `<ol class="activity-list">${rows}</ol>` : ''}</section>`;
}
export function renderActivityPage(project, { runs = [], sessions = [], deliveries = [], items = [], fresh = new Set(), now = Date.now(),
  failed = false } = {}) {
  if (!project) return `<section class="card"><h2>${t('goals.activity.title')}</h2><p class="hint">${t('goals.activity.noProject')}</p></section>`;
  const mine = runs.filter(run => run.projectId === project.id), live = mine.filter(run => !['completed', 'cancelled', 'limit_reached'].includes(run.status))
    .sort((a, b) => (b.createdAt || 0) - (a.createdAt || 0))[0] ?? null;
  const here = nowLine(live, { sessions, deliveries, project, now });
  const rows = items.map(item => {
    const [label, tone] = kind(item.kind);
    const detailLink = item.deliveryId ? ` <button type="button" class="quiet" data-record-detail="${esc(item.deliveryId)}">${t('goals.activity.detail')}</button>` : '';
    const body = item.detail ? `<details class="advanced-fold"><summary>${esc(item.text)}</summary><pre class="prewrap">${esc(item.detail)}</pre></details>`
      : esc(item.text) + detailLink;
    const stamp = new Date(item.at).toISOString();
    return `<li class="activity-row ${tone}${fresh.has(item.id) ? ' is-new' : ''}" data-activity-id="${esc(item.id)}"><time datetime="${stamp}">`
      + `${day(item.at)} ${clock(item.at)}</time><span class="badge ${tone}">${esc(label)}</span><div class="activity-text">${body}</div></li>`;
  }).join('');
  return `<section class="card activity-now ${here.tone}" aria-live="polite"><div class="section-title"><div><h2>${esc(project.name)}</h2>`
    + `<p class="activity-now-line"><strong>${esc(here.text)}</strong></p>${here.next ? `<p class="hint">${t('goals.activity.next', esc(here.next))}</p>` : ''}</div>`
    + `<button type="button" class="quiet" data-open-project="${esc(project.id)}">${t('goals.activity.back')}</button></div></section>`
    + `<section class="card"><h2>${t('goals.activity.title')}</h2><p class="hint">${t('goals.activity.intro', failed)}</p>`
    + `${rows ? `<ol class="activity-list">${rows}</ol>` : `<p class="hint">${t('goals.activity.empty')}</p>`}</section>`;
}
