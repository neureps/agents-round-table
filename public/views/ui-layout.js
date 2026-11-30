// 화면 배치(스튜디오 A vs IDE B) 및 테마(라이트 vs 다크) 제어 모듈.
// 실시간 채팅 무간섭: 레이아웃/테마 전환 시 #project-chat-panel을 재마운트하지 않고
// body.dataset 속성 및 외부 슬롯(#ide-explorer, #ide-statusbar, #roundtable-seats)만 갱신한다.
import { $ } from '../shared/format.js';
import { ui } from '../ui.js';
import { syncTerminal } from './terminal.js';
import { syncWorkStatus } from './sync-work-status.js';
import { syncGoalTimer, setupGoalTimer } from './goal-timer.js';
import {
  normalizeLayout,
  normalizeTheme,
  renderRoundtableSeats,
  renderIdeExplorer,
  renderIdeStatusbar
} from './render-ide-shell.js';
import { t } from '../i18n/index.js';
import './drop-candidate.js';

const KEY_LAYOUT = 'roundtable-layout';
const KEY_THEME = 'roundtable-theme';

export function readLayout() {
  try {
    return normalizeLayout(localStorage.getItem(KEY_LAYOUT));
  } catch {
    return 'studio';
  }
}

export function readTheme() {
  try {
    return normalizeTheme(localStorage.getItem(KEY_THEME));
  } catch {
    return 'light';
  }
}

export function applyLayout(next, save = true) {
  const layout = normalizeLayout(next);
  if (save) {
    try { localStorage.setItem(KEY_LAYOUT, layout); } catch {}
  }
  document.body.dataset.layout = layout;

  const buttons = document.querySelectorAll('#layout-toggle [data-ui-layout]');
  for (const btn of buttons) {
    const isSelected = btn.dataset.uiLayout === layout;
    btn.setAttribute('aria-pressed', String(isSelected));
  }

  syncIdeShell();
  return layout;
}

export function applyTheme(next, save = true) {
  const theme = normalizeTheme(next);
  if (save) {
    try { localStorage.setItem(KEY_THEME, theme); } catch {}
  }
  document.body.dataset.theme = theme;

  const btn = $('#theme-toggle');
  if (btn) {
    const isDark = theme === 'dark';
    btn.setAttribute('aria-pressed', String(isDark));
    btn.textContent = isDark ? t('common.theme.light') : t('common.theme.dark');
    btn.setAttribute('aria-label', isDark ? t('common.theme.toLight') : t('common.theme.toDark'));
  }

  const metaTheme = document.querySelector('meta[name="theme-color"]');
  if (metaTheme) {
    metaTheme.content = theme === 'dark' ? '#211a15' : '#f9f8f7';
  }
  return theme;
}

export function toggleTheme() {
  const current = document.body.dataset.theme === 'dark' ? 'dark' : 'light';
  return applyTheme(current === 'dark' ? 'light' : 'dark', true);
}

export function syncIdeShell() {
  syncWorkStatus();
  const layout = document.body.dataset.layout || 'studio';
  const isIde = layout === 'ide';
  const isLoggedIn = !$('#workspace')?.hidden;

  const explorer = $('#ide-explorer');
  const statusbar = $('#ide-statusbar');

  if (isIde && isLoggedIn && ui.state) {
    if (explorer) {
      explorer.hidden = false;
      const expHtml = renderIdeExplorer(ui.state, {
        selectedProject: ui.selectedProject,
        selectedRun: ui.selectedRun,
        decisions: ui.decisions?.items || []
      });
      if (explorer.dataset.renderedHtml !== expHtml) {
        explorer.innerHTML = expHtml;
        explorer.dataset.renderedHtml = expHtml;
      }
    }
    if (statusbar) {
      statusbar.hidden = false;
      const statusText = $('#connection-status')?.textContent || t('common.connection.local');
      const barHtml = renderIdeStatusbar(ui.state, {
        selectedProject: ui.selectedProject,
        decisions: ui.decisions?.items || [],
        connectionText: statusText,
        receivedAt: ui.stateAt
      });
      if (statusbar.dataset.renderedHtml !== barHtml) {
        statusbar.innerHTML = barHtml;
        statusbar.dataset.renderedHtml = barHtml;
      }
    }
  } else {
    if (explorer) explorer.hidden = true;
    if (statusbar) statusbar.hidden = true;
  }

  // 1-Depth 프로젝트 진입 시 원탁 좌석 스트립 갱신
  const inProject = Boolean(ui.selectedProject && ui.selectedProject !== 'unassigned' && !ui.remoteOnly);
  const seats = $('#roundtable-seats');
  if (seats) {
    if (inProject && ui.state) {
      seats.hidden = false;
      const seatsHtml = renderRoundtableSeats(ui.state, ui.selectedProject, {selectedRun:ui.selectedRun,
        unavailable:ui.remoteOnly || ui.programStopped || ui.programExiting || Boolean(ui.apiIssue || ui.sseIssue)});
      if (seats.dataset.renderedHtml !== seatsHtml) {
        const active=document.activeElement;
        const focus=seats.contains?.(active) ? (active?.dataset?.addGoalTime!==undefined ? {timer:active.closest('[data-goal-timer]')?.dataset.goalTimer}
          : active?.dataset?.seatReconnect!==undefined ? {reconnect:active.dataset.reconnect} : null) : null;
        seats.innerHTML = seatsHtml;
        seats.dataset.renderedHtml = seatsHtml;
        syncTerminal();
        if(focus?.timer && seats.querySelector('[data-goal-timer]')?.dataset.goalTimer===focus.timer)
          seats.querySelector('[data-add-goal-time]')?.focus({preventScroll:true});
        else if(focus?.reconnect) [...seats.querySelectorAll('[data-seat-reconnect]')].find(b=>b.dataset.reconnect===focus.reconnect)?.focus({preventScroll:true});
      }
      syncGoalTimer();
    } else {
      seats.hidden = true;
    }
  }
}

const layoutHandlers = {
  view: () => {},
  openIntake: () => {}
};

let eventsBound = false;
export function setupLayoutEvents(handlers = {}) {
  setupGoalTimer();
  if (typeof handlers.view === 'function') layoutHandlers.view = handlers.view;
  if (typeof handlers.openIntake === 'function') layoutHandlers.openIntake = handlers.openIntake;
  if (eventsBound) return;
  eventsBound = true;

  document.addEventListener('click', async event => {
    const layoutBtn = event.target.closest('[data-ui-layout]');
    if (layoutBtn) {
      applyLayout(layoutBtn.dataset.uiLayout, true);
      return;
    }

    const themeBtn = event.target.closest('#theme-toggle');
    if (themeBtn) {
      toggleTheme();
      return;
    }

    const ideProjBtn = event.target.closest('[data-ide-project]');
    if (ideProjBtn) {
      const projId = ideProjBtn.dataset.ideProject;
      ui.selectedProject = projId;
      ui.selectedRun = null;
      layoutHandlers.view('goals');
      syncIdeShell();
      return;
    }

    const ideRunBtn = event.target.closest('[data-ide-run]');
    if (ideRunBtn) {
      ui.selectedProject = ideRunBtn.dataset.ideRunProject;
      ui.selectedRun = ideRunBtn.dataset.ideRun;
      layoutHandlers.view('goals');
      syncIdeShell();
      return;
    }

    const ideNewBtn = event.target.closest('[data-ide-new-project]');
    if (ideNewBtn) {
      await layoutHandlers.openIntake();
      return;
    }
  });
}
