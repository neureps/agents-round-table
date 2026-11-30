// 결정함 시트: 상단 종 버튼으로 여는 결정 목록. 모바일은 아래에서 올라오는 시트, 데스크톱은 버튼 아래 패널이다(모양은 CSS가 정한다).
// 목록 그리기는 project.js의 renderAttention이 하고, 여기서는 열기·닫기·배지·해시로 열기를 맡는다.
import { $ } from '../shared/format.js';
import { ui } from '../ui.js';
import { api } from '../shared/api.js';
import { refresh } from '../lib/bus.js';
import { invalidateRelayReview } from './relay-decisions.js';
import { bellView, nextFocus, parseDecisionHash } from './render-decisions.js';
import { t } from '../i18n/index.js';

let closeTimer = null, opener = null;
// 시트가 열려 있는 동안 시트 밖(사이드바·상단 바·본문)은 입력과 Tab 이동을 받지 않는다(inert). 닫으면 풀린다.
const outside = () => document.querySelectorAll('aside.sidebar, main');
const setInert = on => outside().forEach(el => { el.inert = on; });
export const sheetOpen = () => !$('#decision-sheet').hidden;
export function updateBell() {
  const view = bellView(ui.decisions.counts.here), bell = $('#decision-bell'), badge = bell.querySelector('.bell-badge');
  bell.setAttribute('aria-label', view.label);
  badge.hidden = view.hidden;
  badge.textContent = view.text;
}
export function openSheet(focusId = null) {
  clearTimeout(closeTimer);
  opener = document.activeElement instanceof HTMLElement ? document.activeElement : null;
  $('#decision-sheet').hidden = false;
  setInert(true);
  document.body.classList.add('sheet-open');
  $('#decision-bell').setAttribute('aria-expanded', 'true');
  $('.sheet-panel').focus({ preventScroll: true });
  if (focusId) focusCard(focusId);
  else $('.sheet-panel').scrollTop = 0;
}
export function closeSheet() {
  invalidateRelayReview();
  clearTimeout(closeTimer);
  if (!sheetOpen()) return;
  $('#decision-sheet').hidden = true;
  setInert(false);
  document.body.classList.remove('sheet-open');
  $('#decision-bell').setAttribute('aria-expanded', 'false');
  ($('#decision-bell').isConnected ? (opener?.isConnected ? opener : $('#decision-bell')) : null)?.focus?.({ preventScroll: true });
  opener = null;
}
export const toggleSheet = () => (sheetOpen() ? closeSheet() : openSheet());
// 특정 결정 카드로 스크롤하고 잠깐 강조한다. 없으면(이미 처리됨) 아무것도 하지 않는다.
export function focusCard(id) {
  // 결함 108: 같은 카드가 접수·목표 화면(숨김)에도 있다. 결정함 안의 카드로 간다. 카드가 패널보다 크면 맨 아래의 버튼이 보이게 끝을 맞춘다.
  const panel = document.querySelector('#decision-alerts'), card = [...(panel?.querySelectorAll('[data-decision-card]') || [])].find(el => el.dataset.decisionCard === id);
  if (!card) return false;
  const frame = panel.closest('.sheet-panel');
  card.scrollIntoView({ block: frame && card.offsetHeight > frame.clientHeight ? 'end' : 'center' });
  card.classList.add('focused');
  setTimeout(() => card.classList.remove('focused'), 2500);
  return true;
}
// 푸시 알림을 눌러 열린 주소(/#decision=<id>)면 시트를 열고 그 카드로 간다. 처리했으면 해시를 지운다.
export function openFromHash() {
  const token = parseDecisionHash(location.hash);
  if (token === null) return false;
  history.replaceState(null, '', location.pathname + location.search);
  openSheet();
  // 토큰은 서버가 현재 결정 목록에서 풀어 준다(이미 처리됐으면 null이고 목록만 보인다).
  api(`/decisions?focus=${token}`).then(async list => {
    await refresh();
    if (list.focus && ui.decisions.items.some(item=>item.id===list.focus)) focusCard(list.focus);
  }).catch(() => {});
  return true;
}
// 마지막 결정을 처리했으면 "모두 처리했습니다"를 보여 주고 2초 뒤에 닫는다(그 사이 새 결정이 생기면 닫지 않는다).
export function closeWhenDone() {
  if (!sheetOpen() || ui.decisions.counts.here > 0) return;
  $('#sheet-empty').textContent = t('decisions.sheet.allDone');
  clearTimeout(closeTimer);
  closeTimer = setTimeout(() => {
    if (ui.decisions.counts.here === 0) closeSheet();
    $('#sheet-empty').textContent = t('decisions.sheet.empty');
  }, 2000);
}
export function cancelAutoClose() {
  clearTimeout(closeTimer);
  $('#sheet-empty').textContent = t('decisions.sheet.empty');
}

// Tab 순환: 시트가 열려 있는 동안 Tab·Shift+Tab은 시트 안의 첫·마지막 포커스 가능 요소 사이를 돈다(브라우저 주소창 같은 바깥으로 나가지 않는다).
// 브라우저마다 inert만으로는 막히지 않으므로 직접 순환시킨다. 포커스가 시트 밖에 있으면 안으로 데려온다.
const FOCUSABLE = ['button:not([disabled])', 'a[href]', 'input:not([disabled]):not([type=hidden])', 'select:not([disabled])', 'textarea:not([disabled])',
  'summary', '[tabindex]:not([tabindex="-1"])'];
document.addEventListener('keydown', event => {
  if (event.key !== 'Tab' || !sheetOpen()) return;
  const found = [...document.querySelectorAll(FOCUSABLE.map(selector => `.sheet-panel ${selector}`).join(', '))];
  const items = found.filter(el => el.checkVisibility?.() !== false);
  const target = nextFocus(items, document.activeElement, event.shiftKey);
  if (target === undefined) return;
  event.preventDefault();
  target?.focus();
});
