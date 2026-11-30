// 진행 현황을 새로고침 없이 갱신한다: 스트림 신호가 오면 진행만 다시 읽어(전체 상태가 아니라) 홈·「지금 이 작업」·대화 맨 위 줄을 다시 그리고, 지난 시간은 5초마다 흐르게 한다.
import { api } from '../shared/api.js';
import { ui } from '../ui.js';
import { renderHome } from './home.js';
import { refreshWorkSummary } from './project/goals.js';
import { paintNow } from './project-chat.js';
import { tickAgo } from './render-progress.js';

export const PROGRESS_GAP_MS = 2000;
let timer = null, last = 0;
export function progressSignal(now = Date.now()) {
  if (timer || globalThis.document?.hidden) return;
  timer = setTimeout(async () => {
    timer = null;last = Date.now();
    try {
      const done = await api('/progress');
      if (!ui.state) return;
      ui.state.progress = done.progress;
      if (ui.currentView === 'home') renderHome();
      refreshWorkSummary();
      paintNow();
    } catch { /* 다음 신호나 전체 상태 읽기 때 다시 맞춘다 */ }
  }, Math.max(0, last + PROGRESS_GAP_MS - now));
}
if (typeof document !== 'undefined' && document.addEventListener) setInterval(() => { if (!document.hidden) tickAgo(document); }, 5000);
