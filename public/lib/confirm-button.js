// 두 번 눌러 확인하는 버튼의 한 가지 방식(사용자 피드백 2026-11-29): 첫 번째 누름 뒤에는 버튼에 「확인」(들어가면 「확인: 삭제」)이 보이고,
// 무엇이 일어나는지는 버튼 바로 아래 작은 글씨로 보인다. 시간이 지나거나 다른 곳을 누르거나 Esc를 누르면 원래대로 돌아간다. 한 번에 하나만 확인을 기다린다.
// 버튼의 크기·위치는 바꾸지 않는다(결함 89: 넓어지면 줄이 밀려 같은 자리의 두 번째 클릭이 다른 버튼을 누른다). 「확인」은 CSS가 원래 글자 위에 겹쳐 그리고, 설명은 문서 끝에 띄운다.
import { t } from '../i18n/index.js';

export const CONFIRM_MS = 6000;
let current = null;      // { button, until, timer, watch, note, onCancel }

const page = () => (typeof document === 'undefined' || !document.createElement || !document.body ? null : document);
// 「확인: 삭제」가 버튼 폭에 들어가지 않으면 「확인」만 보인다. 글자 폭은 어림한다(한글 14px, 그 밖 8px).
function labelFor(button, action) {
  const short = t('common.confirm.button');
  if (!action) return short;
  const full = t('common.confirm.action', action), room = button.getBoundingClientRect?.().width;
  const wide = [...full].reduce((sum, ch) => sum + (ch.charCodeAt(0) > 0x2e7f ? 14 : 8), 12);
  return !room || wide <= room ? full : short;
}
function showNote(button, text) {
  const doc = page(), rect = button.getBoundingClientRect?.();
  if (!doc || !rect) return null;
  const note = doc.createElement('div');
  note.className = 'confirm-note';
  note.setAttribute('role', 'status');
  note.setAttribute('aria-live', 'polite');
  (button.closest?.('dialog') || doc.body).append(note);      // 모달 대화창 위에 보이려면 대화창 안에 있어야 한다
  note.textContent = text;
  const width = globalThis.innerWidth || 0, own = note.getBoundingClientRect?.().width || 0;
  note.style.top = `${Math.round(rect.bottom + 4)}px`;
  note.style.left = `${Math.round(Math.max(8, Math.min(rect.left, width - own - 8)))}px`;
  return note;
}
function release(entry) {
  const { clearTimer, timer } = entry;
  clearTimer(timer);      // 객체의 메서드로 부르면 브라우저의 clearTimeout이 거절한다(Illegal invocation)
  if (entry.watch) clearInterval(entry.watch);
  entry.observer?.disconnect();
  entry.note?.remove?.();
}
function strip(button) {
  if (button.dataset.armedBefore !== undefined) {
    if (button.dataset.armedBefore) button.setAttribute?.('aria-label', button.dataset.armedBefore);
    else button.removeAttribute?.('aria-label');
  }
  button.dataset.armed = '';
  for (const key of ['armedBefore', 'armedLabel', 'armedNote', 'armedDanger']) delete button.dataset[key];
  button.removeAttribute?.('aria-description');
}
// 확인을 마쳤거나 부르는 쪽이 스스로 거둘 때.
export function disarmButton(button) {
  if (!button) return;
  if (current?.button === button) { release(current);current = null; }
  strip(button);
}
// 부르는 쪽의 상태까지 되돌리는 취소(시간 초과·다른 곳 누름·Esc·다른 버튼의 확인).
export function cancelConfirm() {
  const entry = current;
  if (!entry) return false;
  disarmButton(entry.button);
  entry.onCancel?.();
  return true;
}
// note: 버튼 아래 설명. action: 「확인: …」에 붙일 동작 이름. danger: 되돌릴 수 없는 동작(경고색).
// until: 화면이 다시 그려져 새로 만들어진 버튼에 남은 시간만큼 이어 붙일 때(취소로 보지 않는다).
// follow: 화면이 다시 그려져 버튼이 사라지면 같은 자리(가장 가까운 id가 있는 영역)에서 같은 일을 하는 버튼을 찾는 선택자. 그 버튼에 남은 시간만큼 곧바로 이어 붙인다.
//   누가 다시 그렸는지와 상관없이 이어지고, 다른 영역의 같은 단추로는 옮기지 않는다(2026-11-30 실화면: 프로젝트 카드의 같은 단추가 확인 대기를 가져갔다).
export function armButton(button, note, options = {}) {
  const { action = '', danger = false, until = null, onCancel = null, follow = '', setTimer = setTimeout, clearTimer = clearTimeout } = options;
  if (current && until === null && current.button !== button) cancelConfirm();
  else if (current) { release(current);if (current.button !== button) strip(current.button);current = null; }
  const end = until ?? Date.now() + CONFIRM_MS, left = Math.max(0, end - Date.now());
  const label = labelFor(button, action), name = String(button.querySelector?.('.opt-name')?.textContent || button.textContent || '').trim();
  button.dataset.armedBefore ??= button.getAttribute?.('aria-label') ?? '';
  Object.assign(button.dataset, { armed: '1', armedLabel: label, armedNote: note, armedDanger: danger || button.classList?.contains('danger') ? '1' : '' });
  button.style?.setProperty('--confirm-ms', `${CONFIRM_MS}ms`);
  button.style?.setProperty('--confirm-delay', `${left - CONFIRM_MS}ms`);
  button.setAttribute?.('aria-label', name ? `${label} — ${name}` : label);
  button.setAttribute?.('aria-description', note);
  const entry = { button, until: end, onCancel, clearTimer, note: showNote(button, note) };
  current = entry;
  entry.timer = setTimer(() => { if (current === entry) cancelConfirm(); }, left);
  entry.timer?.unref?.();
  const zone = follow ? button.closest?.('[id]')?.id : null;
  if (zone && typeof MutationObserver !== 'undefined') {
    entry.rebind = () => {
      if (current !== entry || button.isConnected !== false) return;
      const next = document.getElementById(zone)?.querySelector(follow);
      if (next) armButton(next, note, { ...options, until: end });
    };
    entry.observer = new MutationObserver(() => entry.rebind());
    entry.observer.observe(document.body, { childList: true, subtree: true });
  }
  if (entry.note) entry.watch = setInterval(() => { if (button.isConnected === false) { entry.note?.remove();entry.note = null; } }, 200);      // 화면이 다시 그려져 버튼이 사라지면 설명도 걷는다
}
if (typeof document !== 'undefined' && document.addEventListener) {
  document.addEventListener('click', event => { current?.rebind?.();if (current && current.button !== event.target && !current.button.contains?.(event.target)) cancelConfirm(); }, true);
  document.addEventListener('keydown', event => { if (event.key === 'Escape' && cancelConfirm()) { event.preventDefault?.();event.stopPropagation?.(); } }, true);
}
