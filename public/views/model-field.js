// 모델 선택 칸(하나의 컴포넌트): 총괄(접수)·실행·리뷰·역할 바꾸기·빠른 시작·에이전트 「모델 · 추론 강도」 창이 모두 이것을 쓴다. 공급자와 상관없이 같은 모양과 동작이다.
// 칸(input, role=combobox)을 누르거나 Enter·Space·↓를 누르면 그 공급자의 전체 목록(role=listbox)이 항상 열린다. 현재 값으로 거르지 않고 현재 값에 선택 표시를 한다.
// 맨 아래 「직접 입력…」을 고를 때만 칸이 글자를 받는다. 값은 지금처럼 input의 value(model 필드)에 있고, 고르면 input·change 이벤트를 보내 화면 상태가 따라온다.
// 브라우저 datalist와 details 목록은 쓰지 않는다(브라우저마다 다르고 값으로 걸러진다). 목록은 body에 붙는 팝업이라 상태 갱신으로 칸이 다시 그려져도 열린 채 남는다(그동안 화면 갱신은 미룬다).
import { t } from '../i18n/index.js';
import { customLabel } from './render-model-field.js';
import { modelDisplayName } from '../shared/model-names.js';
import { ui } from '../ui.js';
import { api, toast } from '../shared/api.js';
import { esc } from '../shared/esc.js';

let seq = 0;
export { modelField, modelFieldFooter, modelOptions } from './render-model-field.js';

// ---- 동작(브라우저) ----
const state = { open: null, deferred: null };
export const modelFieldOpen = () => Boolean(state.open);
const fieldOf = el => el?.closest?.('[data-model-field]');
const inputOf = field => field?.querySelector('input[data-model-display]');
const valueOf = field => field?.querySelector('input[data-model-input]');
const optionsOf = field => { try { return JSON.parse(field.dataset.modelOptions || '[]'); } catch { return []; } };
// 열려 있는 동안(또는 직접 입력 중) 주기 갱신이 칸을 새로 그리지 않게 한다: 미뤘다가 닫히면 한 번 그린다. 미뤘으면 true.
export function deferWhileBusy(render) {
  const input = globalThis.document?.activeElement;
  if (state.open || (input?.matches?.('input[data-model-input], input[data-model-display]') && !input.readOnly)) { state.deferred = render;return true; }      // 「직접 입력…」 모드의 보이는 칸도 입력 중이다
  return false;
}
function flushDeferred() { const fn = state.deferred;state.deferred = null;if (fn) fn(); }

function popupItems(field) {
  const value = valueOf(field).value, opts = optionsOf(field), alias = isAlias(value), custom = field.dataset.custom === '1' || (value && !alias && !opts.some(o => o.id === value));
  const items = opts.map(o => ({ type: 'model', ...o, selected: o.id === value && !custom }));
  items.push({ type: 'custom', id: '', label: customLabel(), selected: Boolean(custom) });
  return items;
}
function itemHtml(item, index, popupId) {
  const badges = [item.isDefault ? t('agents.model.defaultBadge') : ''].filter(Boolean);
  return `<div role="option" id="${popupId}-${index}" class="model-option${item.type === 'custom' ? ' model-option-custom' : ''}" data-index="${index}" aria-selected="${item.selected ? 'true' : 'false'}"${item.type === 'model' ? ` title="${esc(item.id)}"` : ''}>`
    + `<span class="model-option-label">${esc(item.label)}${item.selected ? ' <span class="model-option-mark" aria-hidden="true">✓</span>' : ''}</span>`
    + `${item.description ? `<small class="model-option-desc">${esc(item.description)}</small>` : ''}`
    + `${badges.length ? `<span class="model-option-badges">${badges.map(b => `<span class="badge">${esc(b)}</span>`).join('')}</span>` : ''}</div>`;
}
function place(popup, input) {
  const rect = input.getBoundingClientRect(), vw = document.documentElement.clientWidth, vh = document.documentElement.clientHeight, margin = 8;
  const width = Math.min(Math.max(rect.width, 280), vw - margin * 2), left = Math.max(margin, Math.min(rect.left, vw - width - margin));
  const below = vh - rect.bottom - margin, above = rect.top - margin, up = below < 220 && above > below;
  const maxHeight = Math.max(132, Math.min(360, up ? above : below));
  Object.assign(popup.style, { position: 'fixed', left: `${left}px`, width: `${width}px`, maxHeight: `${maxHeight}px`,
    top: up ? 'auto' : `${rect.bottom + 4}px`, bottom: up ? `${vh - rect.top + 4}px` : 'auto' });
}
function setActive(popup, input, index) {
  const nodes = [...popup.querySelectorAll('[role="option"]')];
  if (!nodes.length) return;
  const next = (index + nodes.length) % nodes.length;
  nodes.forEach((n, i) => n.classList.toggle('model-option-active', i === next));
  popup.dataset.active = String(next);
  input.setAttribute('aria-activedescendant', nodes[next].id);
  nodes[next].scrollIntoView?.({ block: 'nearest' });
}
export function openModelField(field) {
  const input = inputOf(field);
  if (!input || state.open?.field === field) return;
  closeModelField({ flush: false });
  const items = popupItems(field), popup = document.createElement('div'), popupId = input.getAttribute('aria-controls') || `mf-pop-${++seq}`;
  popup.id = popupId;popup.className = 'model-listbox';popup.setAttribute('role', 'listbox');popup.setAttribute('aria-label', t('agents.model.listLabel', input.getAttribute('aria-label') || t('labels.model.label')));
  popup.innerHTML = items.map((it, i) => itemHtml(it, i, popupId)).join('');
  document.body.append(popup);place(popup, input);
  state.open = { field, input, popup, items };
  input.setAttribute('aria-expanded', 'true');
  setActive(popup, input, Math.max(0, items.findIndex(i => i.selected)));
}
export function closeModelField({ flush = true } = {}) {
  const open = state.open;
  if (!open) return;
  state.open = null;
  open.popup.remove();
  open.input.setAttribute('aria-expanded', 'false');open.input.removeAttribute('aria-activedescendant');
  if (flush) flushDeferred();
}
function choose(index) {
  const open = state.open;
  if (!open) return;
  const item = open.items[index], { input, field } = open;
  if (!item) return;
  closeModelField({ flush: false });
  if (item.type === 'custom') {
    field.dataset.custom = '1';input.readOnly = false;input.focus();input.select?.();
    return;
  }
  setModelFieldValue(field, item.id, item.label);
  input.focus();
  flushDeferred();
}
const isModelInput = el => Boolean(el?.matches?.('input[data-model-display][role="combobox"]'));
const isAlias = value => ['fable', 'opus', 'sonnet', 'haiku'].includes(value);
// 칸의 값을 바꾼다(목록에서 고름, 「현재 설정」 칩): 숨은 값 input에 정확한 ID, 보이는 칸에 이름. input·change를 값 input에서 보내 화면 상태가 따라온다.
export function setModelFieldValue(field, id, label = null) {
  const input = inputOf(field), value = valueOf(field);
  if (!value) { const plain = field?.querySelector('input[data-model-input]');if (plain) { plain.value = id;for (const type of ['input', 'change']) plain.dispatchEvent(new Event(type, { bubbles: true })); }return; }
  const opt = optionsOf(field).find(o => o.id === id), shown = label ?? opt?.label ?? (isAlias(id) ? modelDisplayName('claude', id) : id);
  const custom = !opt && !isAlias(id);
  if (custom) field.dataset.custom = '1';else delete field.dataset.custom;
  input.readOnly = !custom;input.value = shown;if (opt) input.title = opt.id;else input.removeAttribute('title');
  value.value = id;
  for (const type of ['input', 'change']) value.dispatchEvent(new Event(type, { bubbles: true }));
}
if (globalThis.document?.addEventListener) {
  document.addEventListener('click', event => {
    const caret = event.target.closest?.('[data-model-caret]');
    if (caret) { const field = fieldOf(caret);state.open?.field === field ? closeModelField() : openModelField(field);inputOf(field)?.focus();return; }
    const option = event.target.closest?.('.model-listbox [role="option"]');
    if (option) { choose(Number(option.dataset.index));return; }
    if (isModelInput(event.target) && event.target.readOnly) { const field = fieldOf(event.target);state.open?.field === field ? closeModelField() : openModelField(field); }
  });
  document.addEventListener('input', event => {      // 직접 입력 중에는 입력한 글자가 곧 값이다
    const target = event.target;
    if (!target?.matches?.('input[data-model-display]') || target.readOnly) return;
    const value = valueOf(fieldOf(target));
    if (value) { value.value = target.value;for (const type of ['input', 'change']) value.dispatchEvent(new Event(type, { bubbles: true })); }
  });
  document.addEventListener('pointerdown', event => {      // 목록을 눌러도 칸의 포커스가 유지되게 한다. 바깥을 누르면 닫는다.
    if (event.target.closest?.('.model-listbox')) { event.preventDefault();return; }
    if (state.open && !fieldOf(event.target)) closeModelField();
  }, true);
  document.addEventListener('keydown', event => {
    const open = state.open;
    if (open && event.target === open.input) {
      const idx = Number(open.popup.dataset.active || 0);
      if (event.key === 'ArrowDown') { event.preventDefault();setActive(open.popup, open.input, idx + 1); }
      else if (event.key === 'ArrowUp') { event.preventDefault();setActive(open.popup, open.input, idx - 1); }
      else if (event.key === 'Home') { event.preventDefault();setActive(open.popup, open.input, 0); }
      else if (event.key === 'End') { event.preventDefault();setActive(open.popup, open.input, open.items.length - 1); }
      else if (event.key === 'Enter') { event.preventDefault();event.stopPropagation();choose(idx); }
      else if (event.key === 'Escape') { event.preventDefault();event.stopPropagation();closeModelField(); }
      else if (event.key === 'Tab') closeModelField();
      return;
    }
    if (isModelInput(event.target)) {
      const field = fieldOf(event.target);
      if (event.target.readOnly && ['Enter', ' ', 'ArrowDown'].includes(event.key)) { event.preventDefault();openModelField(field); }      // 닫힌 칸에서 Enter는 폼을 제출하지 않고 목록을 연다
      else if (!event.target.readOnly && event.key === 'ArrowDown') { event.preventDefault();openModelField(field); }
    }
  }, true);
  document.addEventListener('focusout', event => { if (state.open && event.target === state.open.input && !state.open.popup.contains(event.relatedTarget)) closeModelField(); });
  globalThis.addEventListener?.('resize', () => { if (state.open) place(state.open.popup, state.open.input); });
  globalThis.addEventListener?.('scroll', () => { if (state.open) place(state.open.popup, state.open.input); }, true);
}

// 접수·결정 카드·역할 바꾸기는 자기 화면의 새로고침 처리기가 있다. 그 밖의 화면(빠른 시작, 에이전트 모델 창)은 이 공통 처리기가 목록을 다시 받고 'models-updated'를 보낸다.
if (globalThis.document?.addEventListener) {
  document.addEventListener('click', async event => {
    const button = event.target.closest?.('[data-models-refresh]');
    if (!button || button.closest('#intake-page, [data-setup], #roles-form') || button.disabled) return;
    button.disabled = true;
    try { ui.models = (await api('/agents/models?refresh=1')).catalog;document.dispatchEvent(new CustomEvent('models-updated')); }
    catch (error) { toast(error.message || t('agents.model.refreshFailed'), true); }
    finally { button.disabled = false; }
  });
}
