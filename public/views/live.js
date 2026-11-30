// 현황창의 실시간 대화 창(WO-16) 연결: 목표 화면에서 에이전트별 탭, 서버가 보내는 신호(본문 없음)를 받으면 이어받기 API로 새 항목을 읽는다.
import { api } from '../shared/api.js';
import { $ } from '../shared/format.js';
import { ui } from '../ui.js';
import { renderLiveWindow } from './render-live.js';

const live = ui.liveWindow ??= { runId: null, tab: null, paused: false, pending: 0, entries: {}, cursors: {}, timers: new Map() };
const deliveriesOf = () => (ui.state?.deliveries || []).filter(d => d.runId === live.runId).sort((a, b) => (a.createdAt || 0) - (b.createdAt || 0)).slice(-8);
async function load(deliveryId) {
  if (document.hidden) return;
  try {
    const done = await api(`/deliveries/${encodeURIComponent(deliveryId)}/stream?after=${live.cursors[deliveryId] ?? 0}`);
    if (!done.entries.length) return;
    live.entries[deliveryId] = [...(live.entries[deliveryId] ?? []), ...done.entries];
    live.cursors[deliveryId] = done.entries.at(-1).seq;
    if (live.paused) live.pending += done.entries.length;
  } catch { /* 다음 신호나 새로고침 때 다시 읽는다 */ }
  paint();
}
export function paint() {
  const root = $('#live-window');
  if (!root) return;
  const run = ui.selectedRun ? ui.state?.runs.find(r => r.id === ui.selectedRun) : null;
  if (!run) {
    root.innerHTML = '';
    return;
  }
  if (live.runId !== run.id) Object.assign(live, { runId: run.id, tab: null, paused: false, pending: 0, entries: {}, cursors: {}, stick: true, scrollTop: 0 });
  if (live.paused && live.shown) {      // 일시정지 중에는 그림을 바꾸지 않는다(새 항목 수만 센다). 목표 화면이 다시 그려졌으면 멈춘 그림을 그대로 되돌린다.
    if (!root.firstChild) root.innerHTML = live.shown;
    return;
  }
  const html = renderLiveWindow(run, { sessions: ui.state.sessions || [], deliveries: ui.state.deliveries || [], entriesByDelivery: live.entries,
    state: { tab: live.tab, paused: live.paused, pending: live.pending } });
  root.innerHTML = html;      // 목표 화면이 다시 그려질 때마다 이 자리도 새로 만들어지므로 스크롤은 기억해 둔 값으로 되돌린다
  live.shown = html;
  const list = root.querySelector('[data-live-list]');
  if (list) list.scrollTop = live.stick === false ? live.scrollTop : list.scrollHeight;      // 맨 아래에 있었을 때만 따라간다
}
// 목표 화면을 열었거나 상태가 바뀔 때: 이 목표의 전달들 중 아직 못 읽은 것을 읽는다.
export function refreshLive() {
  paint();
  if (!live.runId) return;
  for (const delivery of deliveriesOf()) if (!(delivery.id in live.cursors) || ['claimed', 'running'].includes(delivery.status)) load(delivery.id);
}
export function liveSignal(signal) {
  if (signal.runId !== live.runId || !signal.deliveryId) return;
  load(signal.deliveryId);
}
document.addEventListener('click', event => {
  const tab = event.target.closest('[data-live-tab]');
  if (tab) {
    live.tab = tab.dataset.liveTab;
    paint();
    return;
  }
  if (event.target.closest('[data-live-pause]')) {
    live.paused = !live.paused;
    if (!live.paused) live.pending = 0;
    live.shown = null;
    paint();
  }
});
document.addEventListener('scroll', event => {      // 맨 아래에서 벗어나 읽는 중이면 따라가지 않는다
  const list = event.target;
  if (!list?.matches?.('[data-live-list]')) return;
  live.stick = list.scrollHeight - list.scrollTop - list.clientHeight < 40;
  live.scrollTop = list.scrollTop;
}, true);
document.addEventListener('visibilitychange', () => { if (!document.hidden) refreshLive(); });
