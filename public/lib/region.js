// 영역을 다시 그리는 공통 방식(F6). 같은 HTML이면 건너뛰고, 바꾸기 전에 data-k가 붙은 입력의 값·선택·포커스·펼침을 저장했다가 되돌린다.
// data-k는 영역 안에서 입력을 구분하는 이름이다(같은 영역에서 겹치면 안 된다). data-k가 없는 입력은 지금까지처럼 새로 그려진 값을 쓴다.
// 사용: paint(el, html, { folds: true, after: el => {...} }) → 다시 그렸으면 true.
// around(draw): 영역마다 따로 지키던 값(고르던 폴더, 입력 중인 글, 포커스 등)을 저장하고 되돌리는 코드를 감싼다. draw()가 다시 그리기(HTML 교체·접힘 복원)다.
import { restoreFolds } from '../shared/format.js';

const keyed = el => [...(el.querySelectorAll?.('[data-k]') || [])];

// 입력 하나의 상태
function capture(node, active) {
  const state = { k: node.dataset.k, focus: node === active };
  if (node.tagName === 'DETAILS') state.open = node.open;
  else if (node.type === 'checkbox' || node.type === 'radio') state.checked = node.checked;
  else if ('value' in node) {
    state.value = node.value;
    if (state.focus && typeof node.selectionStart === 'number') { state.start = node.selectionStart; state.end = node.selectionEnd; state.direction = node.selectionDirection; }
  }
  return state;
}
function apply(node, state) {
  if ('open' in state) node.open = state.open;
  else if ('checked' in state) node.checked = state.checked;
  else if ('value' in state) node.value = state.value;
  if (state.focus) focusWithSelection(node, state);
}
// 포커스를 주고 선택 범위를 되돌린다(숨겨진 칸은 포커스를 받지 못하므로, 호출한 쪽이 칸을 보이게 한 뒤 refocus를 다시 부른다).
function focusWithSelection(node, state) {
  node.focus?.({ preventScroll: true });
  if ('value' in state && state.start !== undefined && node.setSelectionRange) {
    try { node.setSelectionRange(state.start, state.end, state.direction); } catch { /* 선택을 못 쓰는 입력 종류 */ }
  }
}
// 마지막으로 다시 그린 영역에서 포커스가 있던 칸에 포커스와 선택 범위를 다시 준다. 다시 그린 뒤에 칸을 보이게 한 경우에 부른다.
export function refocus(el) {
  const state = el.regionFocus;
  if (!state) return false;
  const node = keyed(el).find(candidate => candidate.dataset.k === state.k);
  if (!node) return false;
  focusWithSelection(node, state);
  return true;
}

export function snapshot(el, active = globalThis.document?.activeElement) {
  return keyed(el).map(node => capture(node, active));
}
export function restore(el, states) {
  const nodes = new Map(keyed(el).map(node => [node.dataset.k, node]));
  for (const state of states) { const node = nodes.get(state.k); if (node) apply(node, state); }
}

export function paint(el, html, { folds = false, after = null, around = null } = {}) {
  if (el.dataset.html === html) return false;
  const saved = snapshot(el);
  el.regionFocus = saved.find(state => state.focus) || null;
  const draw = () => {
    el.innerHTML = html;
    el.dataset.html = html;
    if (folds) restoreFolds(el);
    restore(el, saved);
  };
  if (around) around(draw); else draw();
  if (after) after(el);
  return true;
}
