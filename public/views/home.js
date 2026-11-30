// 홈 탭: 결정 배너, 진행 중 프로젝트 카드, 통합 시간표, 단계별 빈 상태, 빠른 시작.
// 화면 그리기는 render-home-view.js의 순수 함수가 하고, 여기서는 DOM에 붙이고 클릭을 이어 준다.
import { hereDecisionCount } from '../shared/decision-count.js';
import { $ } from '../shared/format.js';
import { api, toast } from '../shared/api.js';
import { ui } from '../ui.js';
import { refresh, view } from '../lib/bus.js';
import {
  banner, lastStopLine, partialDecisionsLine, homeStage, readyLine, recentFinished, renderChecklist, renderHomeTimetable, renderRecent, renderRemoteOverview, renderRunCards, startChecklist
} from './render-home-view.js';
import { homeCards, renderWorkRecent, freshSplit } from './work-summary.js';
import { renderHomeNoAgent, noneUsable } from './render-agents.js';
import { refreshDetect } from './sessions.js';
import { intakeRequest, clearIntakeRequest } from './intake-request.js';
import { applyPositions } from './render-timetable.js';
import { paintHomeAttach, uploadPending } from './attachments.js';
import { paint } from '../lib/region.js';
import { t } from '../i18n/index.js';

let devicesLoadedAt = 0;
// 경과 시간은 서버가 준 값 + 받은 뒤 흐른 시간이다. 홈을 보고 있으면 1분마다 다시 그려 숫자를 늘린다.
setInterval(() => {
  if (!document.hidden) renderHome();
}, 60000);
// 참여 기기 수(준비 상태 한 줄·체크리스트 ③)는 10초에 한 번만 읽는다.
async function loadDevices() {
  if (Date.now() - devicesLoadedAt < 10000 || !['home', 'devices'].includes(ui.currentView)) return;
  devicesLoadedAt = Date.now();
  let next = null;
  try {
    next = await api('/join');
  } catch {}
  const count = value => value?.host?.devices?.length;
  const changed = count(next) !== count(ui.homeDevices) || next?.client?.phase !== ui.homeDevices?.client?.phase;
  ui.homeDevices = next;
  if (changed && ui.currentView === 'home') renderHome();
}
let detectLoadedAt = 0;
// 쓸 수 있는 에이전트가 있는지(모델 호출 0회). 아직 없다고 나오면 설치·로그인하고 돌아온 것을 알아채도록 30초마다 다시 본다.
async function loadDetect() {
  if (Date.now() - detectLoadedAt < 30000 || (ui.detect && !noneUsable(ui.detect))) return;
  detectLoadedAt = Date.now();
  await refreshDetect().catch(() => {});
  if (ui.detect && ui.currentView === 'home') renderHome();
}
function set(id, html) {
  paint($(id), html);
}
function paintWorkCards(state) {
  const root = $('#home-runs'), groups = homeCards(state);
  if (!root.querySelector('[data-home-group="chat"]')) root.innerHTML = `<section class="home-chat-shortcuts" aria-label="${t('home.group.chatLabel')}"><div data-home-group="chat"></div></section><section><h2>${t('home.group.todo')}</h2><div data-home-group="todo"></div></section><section><h2>${t('home.group.work')}</h2><div data-home-group="work"></div></section>`;
  for (const [name, cards] of Object.entries(groups)) {
    const group = root.querySelector(`[data-home-group="${name}"]`), existing = new Map([...group.children].map(el => [el.dataset.cardId, el]));
    for (const [index, card] of cards.entries()) {
      let el = existing.get(card.id);
      if (!el) { el = document.createElement('div'); el.dataset.cardId = card.id; }
      existing.delete(card.id);
      // 「상태 수신 시각」은 상태를 받을 때마다 바뀐다: 그것만 달라졌으면 카드를 다시 그리지 않고 그 글자만 바꾼다(누르려던 버튼이 사라지지 않게).
      const { stable, fresh: freshText } = freshSplit(card.html);
      if (el.dataset.html !== card.html && el.dataset.stable === stable) {
        const fresh = el.querySelector('[data-fresh]');
        if (fresh && freshText !== null) fresh.textContent = freshText;
        el.dataset.html = card.html;
      } else if (el.dataset.html !== card.html) {
        el.dataset.stable = stable;
        const focused = el.contains(document.activeElement) ? document.activeElement : null;
        const attr = focused && [...focused.attributes].find(a => a.name.startsWith('data-'));
        el.innerHTML = card.html; el.dataset.html = card.html;
        if (attr) [...el.querySelectorAll('button')].find(button => button.getAttribute(attr.name) === attr.value)?.focus();
      }
      if (group.children[index] !== el) group.insertBefore(el, group.children[index] || null);
    }
    for (const el of existing.values()) el.remove();
  }
}
export function renderHome() {
  if (!ui.state || ui.currentView !== 'home') return;      // 홈을 보고 있을 때만 그린다(탭을 바꾸는 순간 view()가 한 번 그린다)
  const { sessions = [], runs = [], projects = [], runInfo = {}, deliveries = [] } = ui.state, devices = ui.homeDevices;
  const stage = homeStage({ sessions, runs }), checklist = startChecklist({ sessions, runs, devices, agents: ui.detect });
  set('#home-banner', banner(ui.decisionsFailed ? 0 : hereDecisionCount(ui.decisions.items)) + (ui.decisionsFailed ? '' : partialDecisionsLine(ui.decisions.errors)) + lastStopLine(ui.state.lastStop));
  set('#home-start', renderHomeNoAgent(ui.detect, sessions.length));
  set('#home-link', `<details class="advanced-fold" data-adv="home-preparation"><summary>${t('home.help.summary')}</summary>${renderChecklist(checklist)}</details>`);      // 한 줄 링크는 본문 아래에 둔다
  $('#home-quick').hidden = false;
  paintWorkCards({ ...ui.state, decisions: ui.decisions.items, decisionsFailed: ui.decisionsFailed, decisionsPartial: !!ui.decisions.errors?.length, connectionIssue: ui.apiIssue, sseIssue: ui.sseIssue, receivedAt: ui.stateAt });
  set('#home-recent', renderRemoteOverview(ui.state.observation?.peers) + renderWorkRecent(ui.state));
  $('#home-ready').textContent = stage === 'idle' ? readyLine({ sessions, devices }) : '';
  const named = [...(devices?.host?.devices || []), ...(ui.state.observation?.peers || [])];
  const nodeNames = Object.fromEntries(named.map(d => [d.nodeId ?? d.id, d.name]).filter(([id]) => id));
  const table = stage === 'no-agents' ? '' : renderHomeTimetable(ui.homeTimetable, { runs, projects, nodeNames });
  set('#home-timetable', table ? `<details class="advanced-fold" data-adv="home-timetable"><summary>${t('home.timetable.fold')}</summary>${table}</details>` : '');
  applyPositions($('#home-timetable'));
  updateStart();
  paintHomeAttach();
  loadDevices();
  void loadDetect();
}
const updateStart = () => {
  $('#home-quick-start').disabled = (!$('#home-quick-text').value.trim() && !ui.homeAttach?.length) || ui.homeBusy === true || ui.attachPending > 0;
};
export const homeInput = updateStart;
document.addEventListener('intake-attachments-change', updateStart);
// 홈의 "무엇을 할까요?" 시작(WO-10f): 문장 하나로 접수를 연다. 서버가 모델 호출 없이 프로젝트를 만들고, 결정함이 총괄 모델과 작업 폴더를 묻는다.
// 같은 문장의 두 번 누름은 같은 요청 ID라 한 프로젝트만 만든다.
export async function startHomeQuick() {
  const text = $('#home-quick-text').value;
  if ((!text.trim() && !ui.homeAttach?.length) || ui.homeBusy || ui.attachPending > 0) return;
  ui.homeBusy = true;
  updateStart();
  $('#home-quick-status').textContent = '';
  try {
    const project = await api('/projects/intake/start', intakeRequest(text, ui.homeAttach));
    $('#home-quick-text').value = '';
    await uploadPending(project.id);
    clearIntakeRequest();      // 들고 있던 첨부를 올린다(실패는 알려 주고 접수 페이지에도 남는다)
    ui.selectedProject = project.id;
    ui.selectedRun = null;
    await refresh();
    view('goals');
    location.hash=`#project/${project.id}/intake`;      // 접수 페이지에서 총괄 모델과 작업 폴더를 고른다
  } catch (error) {
    toast(error.message, true);
  } finally {
    ui.homeBusy = false;
    updateStart();
  }
}
// 홈의 버튼: 체크리스트 줄과 "이어서 하기". 처리했으면 true.
export function homeAction(el) {
  const action = el.dataset.homeAction;
  if (action) {
    ui.selectedRun = null;
    if (action === 'remote-list') {
      ui.selectedProject = null;
      ui.remoteOnly = true;
      view('goals');
      return true;
    }
    if (action === 'create') {      // 프로젝트 없는 시작은 홈의 접수 상자 하나뿐이다(빠른 시작은 프로젝트 안에서만)
      ui.selectedProject = null;
      view('home');
      $('#home-quick-text').focus();
      return true;
    }
    view(action);
    return true;
  }
  if (el.dataset.homeContinue !== undefined) {
    ui.selectedRun = null;
    ui.selectedProject = el.dataset.homeContinue || 'unassigned';
    view('create');
    return true;
  }
  return false;
}
