// 새 홈 탭의 순수 렌더 함수(WO-1b). DOM·네트워크 없이 /api/state 스냅샷과 시간표 응답을 HTML 문자열로 바꾼다.
// 상태 문구 규칙: "지금 상태. 다음에 할 일." 두 문장. 빈 격자나 "없습니다" 문구는 쓰지 않는다.
import { goalStatus, nowLine, renderStatusBadge } from './render-status.js';
import { renderTimeline, timelineModel } from './render-timetable.js';
import { esc } from '../shared/esc.js';
import { goalNo } from '../lib/goal-no.js';
import { t, dateLocale } from '../i18n/index.js';

const CLOSED = new Set(['completed', 'cancelled']);
const ALIVE = new Set(['prepared', 'idle', 'working', 'terminal']);
export const PALETTE = 8;
const firstLine = value => String(value ?? '').split('\n').find(line => line.trim())?.trim() ?? '';

export function renderRemoteOverview(peers = []) {
  if (!peers.length) return '';
  return `<section class="card"><h2>${t('home.remote.title')}</h2>${peers.map(peer => {
    const projects = peer.snapshot?.projects;
    const state = !projects ? (peer.lastError ? t('home.remote.check') : t('home.remote.waiting')) : (peer.lastError || peer.stale ? t('home.remote.stale') : t('home.remote.connected'));
    const count = projects ? t('home.remote.count', projects.length, projects.reduce((sum, p) => sum + p.runs.length, 0)) : t('home.remote.nothing');
    return `<p>${t('home.remote.line', esc(peer.name), state, count, peer.receivedAt ? esc(new Date(peer.receivedAt).toLocaleString(dateLocale())) : t('home.remote.never'))}</p>`;
  }).join('')}<button type="button" data-home-action="remote-list">${t('home.remote.list')}</button></section>`;
}

// 홈의 단계: 진행 중 목표가 있으면 active, 없고 에이전트가 있으면 idle, 에이전트도 없으면 no-agents.
export function homeStage({ sessions = [], runs = [] }) {
  if (runs.some(r => !CLOSED.has(r.status))) return 'active';
  return sessions.length ? 'idle' : 'no-agents';
}

// 프로젝트 색: 프로젝트 목록 순서로 8가지를 돌려 쓰고, 프로젝트가 없는 목표는 중립색(0 대신 'x').
export const colorOf = (projects, projectId) => {
  const index = projects.findIndex(p => p.id === projectId);
  return index < 0 ? 'x' : String(index % PALETTE);
};
export const projectName = (projects, projectId) => projects.find(p => p.id === projectId)?.name ?? t('home.project.none');

// 시작하기 체크리스트 세 줄과 보이는 방식: full(세 줄 카드), link(③만 남아 한 줄 링크), none.
export function startChecklist({ sessions = [], runs = [], devices = null, agents = null }) {
  const connected = (devices?.host?.devices?.length || 0) + (devices?.client?.phase === 'joined' ? 1 : 0);
  const items = [
    { key: 'agents', label: t('home.start.agents'), action: 'sessions', done: sessions.length > 0 || Boolean(agents?.some(a => a.usable)) },
    { key: 'project', label: t('home.start.project'), action: 'create', done: runs.length > 0 },
    { key: 'devices', label: t('home.start.devices'), action: 'devices', done: connected > 0, optional: true }
  ];
  const mode = !items[0].done || !items[1].done ? 'full' : !items[2].done ? 'link' : 'none';
  return { items, mode, connected };
}
export function renderChecklist(list) {
  if (list.mode === 'none') return '';
  if (list.mode === 'link') return `<p class="home-link"><button type="button" class="quiet" data-home-action="devices">${t('home.start.devicesLink')}</button></p>`;
  const rows = list.items.map(item => (item.done
    ? `<li class="done"><span class="check" aria-hidden="true">✓</span><span>${esc(item.label)}</span><span class="sr-only">${t('home.start.done')}</span></li>`
    : `<li><button type="button" class="${item.optional ? 'quiet' : 'primary'} full" data-home-action="${item.action}">`
      + `${esc(item.label)}</button></li>`)).join('');
  return `<section class="card home-start" data-home-card="start"><h2>${t('home.start.title')}</h2><p class="home-line">${t('home.start.line')}</p>`
    + `<ol class="home-steps">${rows}</ol></section>`;
}

// 서버가 마지막으로 어떻게 멈췄는지 한 줄(기동 뒤 6시간 동안 보인다). 비정상 종료는 경고로, 나머지는 안내로 보인다.
export function lastStopLine(lastStop, now = Date.now()) {
  if (!lastStop?.text || !(now - (lastStop.shownAt || 0) < 6 * 3600e3)) return '';
  const when = lastStop.at ? `${new Date(lastStop.at).toLocaleString(dateLocale(), { hour12: false })} · ` : '';
  const cause = lastStop.cause ? t('home.lastStop.cause', lastStop.cause) : '';
  return `<p class="${lastStop.unclean ? 'stall-note' : 'hint'}" role="status" data-last-stop>${lastStop.unclean ? '⚠ ' : ''}${esc(`${when}${lastStop.text}${cause}`)}</p>`;
}
// 결정 출처 일부만 실패했을 때(목록 전체 실패와 다르다): 불러온 항목은 그대로 보이고 이 한 줄만 더한다.
export const partialDecisionsLine = errors => (Array.isArray(errors) && errors.length ? `<p class="stall-note" role="status" data-decisions-partial>${t('home.partialDecisions', esc(errors.join(', ')))}</p>` : '');
export const banner = count => (count > 0
  ? `<button type="button" class="home-banner" data-open-decisions>${t('home.banner', count)}</button>` : '');

const minutes = ms => (ms < 60000 ? t('home.minutes.under') : t('home.minutes', Math.floor(ms / 60000)));
// 시간이 흐르는 목표인가: 시작했고, 일시정지(pausedAt)나 한도 도달로 멈추지 않은 것. 받아 둔 경과 시간에 그 뒤로 흐른 시간을 더할 때만 쓴다.
export const clockRuns = run => run.startedAt !== null && run.startedAt !== undefined && !run.pausedAt && !['limit_reached'].includes(run.status);
// 진행 중 프로젝트 카드(목표 하나당 한 장). info: 서버가 계산한 { elapsedMs, news }. receivedAt·now: 그 값을 받은 시각과 지금(1분마다 다시 그릴 때 늘어난 만큼 더한다).
export function renderRunCards({ runs = [], projects = [], sessions = [], runInfo = {}, deliveries = [], receivedAt = null, now = receivedAt }) {
  const open = runs.filter(r => !CLOSED.has(r.status)).sort((a, b) => (b.createdAt || 0) - (a.createdAt || 0));
  return open.map(run => {
    const info = runInfo[run.id] ?? { elapsedMs: 0, news: '' }, agent = sessions.find(s => s.id === run.sessionId);
    const limit = run.limits?.durationMs ? t('home.run.limit', minutes(run.limits.durationMs)) : '';
    const passed = receivedAt !== null && clockRuns(run) ? Math.max(0, now - receivedAt) : 0;
    const now1 = nowLine(run, { sessions, deliveries, project: projects.find(p => p.id === run.projectId) ?? null, now: now ?? Date.now() });
    return `<button type="button" class="card home-run" data-run="${esc(run.id)}" data-color="${colorOf(projects, run.projectId)}">`
      + `<span class="hr-top"><strong>${esc(projectName(projects, run.projectId))}</strong></span>`
      + renderStatusBadge(goalStatus(run, { deliveries, sessions }))
      + `<span class="hr-goal">${esc(goalNo(run) + firstLine(run.title || run.goal).slice(0, 80))}</span>`
      + `<span class="hr-meta">${t('home.run.elapsed', esc(agent?.name ?? (['completed', 'cancelled'].includes(run.status) ? t('home.run.archived') : t('home.run.noAgent'))), minutes(info.elapsedMs + passed), limit)}</span>`
      + `<span class="hr-now">${esc(now1.text)}${now1.next ? t('home.run.next', esc(now1.next)) : ''}</span>`
      + `<span class="hr-news">${esc(info.news ? firstLine(info.news) : t('home.run.noNews'))}</span></button>`;
  }).join('');
}

// 최근 끝난 프로젝트 3개(프로젝트당 가장 최근 목표 하나). "이어서 하기"는 그 프로젝트를 열고 새 목표를 시작하는 기존 경로다.
export function recentFinished({ runs = [], projects = [], runInfo = {} }, limit = 3) {
  const seen = new Set(), out = [];
  for (const run of [...runs].filter(r => CLOSED.has(r.status)).sort((a, b) => (b.createdAt || 0) - (a.createdAt || 0))) {
    const key = run.projectId ?? 'unassigned';
    if (seen.has(key)) continue;
    seen.add(key);
    out.push({ projectId: run.projectId ?? null, name: projectName(projects, run.projectId), status: run.status,
      result: firstLine(runInfo[run.id]?.news) || firstLine(run.title || run.goal).slice(0, 80) });
    if (out.length === limit) break;
  }
  return out;
}
export const renderRecent = items => (items.length
  ? `<section class="card home-recent" data-home-card="recent"><h2>${t('home.recent.title')}</h2>${items.map(item => `<div class="hr-row">`
    + `<div><strong>${esc(item.name)}</strong><span class="hint">${esc(item.result)}</span></div>`
    + `<button type="button" data-home-continue="${esc(item.projectId ?? '')}">${t('home.recent.continue')}</button></div>`).join('')}</section>` : '');

export function readyLine({ sessions = [], devices = null }) {
  const live = sessions.filter(s => ALIVE.has(s.state)).length;
  const connected = (devices?.host?.devices?.length || 0) + (devices?.client?.phase === 'joined' ? 1 : 0);
  return t('home.ready', live, connected);
}

// 통합 시간표: 오늘, 행 = 공유 하드웨어(기기 이름 포함), 막대 색 = 프로젝트. 오늘 예약이 없으면 격자 대신 한 줄.
// view: GET /api/timetable 응답(없으면 null이고 아무것도 그리지 않는다). nodeNames: { nodeId: 이름 }.
export function renderHomeTimetable(view, { runs = [], projects = [], nodeNames = {}, now = view?.now || Date.now() } = {}) {
  if (!view) return '';
  const model = timelineModel(view, 'today', now), rows = model.rows.filter(row => row.segments.length);
  const link = `<button type="button" class="quiet" data-view="timetable">${t('home.tt.wide')}</button>`;
  if (!rows.length) {
    return `<section class="card home-tt" data-home-card="timetable"><div class="section-title"><h2>${t('home.tt.title')}</h2>${link}</div>`
      + `<p class="home-line">${t('home.tt.empty')}</p></section>`;
  }
  const projectOf = new Map(runs.map(r => [r.id, r.projectId]));
  const used = new Map();      // 색 → 범례 이름
  const labelOf = taskId => {
    if (taskId === null || taskId === undefined) return t('home.tt.manual');
    return projectOf.has(taskId) ? projectName(projects, projectOf.get(taskId)) : t('home.tt.otherDevice');
  };
  const lane = row => renderTimeline(row, model, { segmentClass: segment => {
    const color = colorOf(projects, projectOf.get(segment.taskId));
    used.set(color + (color === 'x' ? labelOf(segment.taskId) : ''), { color, label: labelOf(segment.taskId) });
    return `p${color}`;
  } });
  const deviceName = row => nodeNames[row.nodeId] ?? t('home.tt.device', String(row.nodeId).slice(0, 8));
  const body = rows.map(row => `<div class="ht-row"><div class="ht-name">${esc(row.name)}<span class="hint">${esc(deviceName(row))}</span></div>`
    + `${lane(row)}</div>`).join('');
  const legend = [...used.values()].map(({ color, label }) => `<span class="ht-legend p${color}">${esc(label)}</span>`).join('');
  return `<section class="card home-tt" data-home-card="timetable"><div class="section-title"><h2>${t('home.tt.today')}</h2>${link}</div>`
    + `${legend ? `<div class="ht-legends">${legend}</div>` : ''}${body}</section>`;
}

// 홈 빠른 시작: 같은 입력의 중복 클릭은 한 요청으로 합치고(진행 중이면 같은 Promise를 반환한다), 같은 입력을 다시 보내면 같은 requestId를 쓴다.
// 입력이 바뀌면 새 requestId다. 성공하면 다음 입력을 위해 새 requestId로 바꾼다.
export function makeQuickSubmitter({ post, newId }) {
  let requestId = newId(), sent = null, flight = null;
  return {
    submit(body) {
      if (flight) return flight;
      const key = JSON.stringify(body);
      if (sent !== null && sent !== key) requestId = newId();
      sent = key;
      flight = Promise.resolve().then(() => post({ requestId, ...body })).then(result => {
        if (result?.started) {
          requestId = newId();
          sent = null;
        }
        return result;
      }).finally(() => { flight = null; });
      return flight;
    },
    get requestId() { return requestId; }
  };
}
