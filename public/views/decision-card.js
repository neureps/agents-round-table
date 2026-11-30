import { disarmButton } from '../lib/confirm-button.js';
import { drafts, PLAN_DRAFTS } from '../lib/drafts.js';
import { t } from '../i18n/index.js';
// 결정 카드의 보내는 중 잠금과 실패 뒤 복원(DOM 최소 사용, 순수에 가깝게 따로 뒀다): 답을 보내는 동안 그 카드의 버튼을 잠그고, 실패하면 모두 풀고 오류 문구를 카드 안에 보인다.
export function lockCard(card) {
  card?.querySelectorAll('button').forEach(button => { button.disabled = true; });
}
export function unlockCard(card, message = '') {
  if (!card) return;
  card.querySelectorAll('button').forEach(button => { button.disabled = false; });
  card.querySelectorAll('button[data-armed]').forEach(button => { disarmButton(button); });      // 한 번 더 누르기 확인도 처음부터
  if (!message) return;
  let box = card.querySelector('[data-decision-error]');
  if (!box) {
    box = card.ownerDocument.createElement('p');
    box.className = 'warning-box';
    box.setAttribute('role', 'alert');
    box.setAttribute('data-decision-error', '');
    card.append(box);
  }
  box.textContent = message;
}

export const decisionFieldBox = field => field?.closest('[data-decision-field]') || field?.closest('label');
export function addDecisionSuggestion(button) {
  const field=button.closest('[data-decision-card]')?.querySelector('[data-decision-text]');
  if (!field) return;
  if (!field.value) field.value=field.placeholder;
  field.focus();
}
export function addScopeSuggestion(button) {
  const field=button.closest('[data-decision-card]')?.querySelector('[data-decision-text]');
  if (!field) return;
  if (!field.value) field.value = t('decisions.scope.request', button.dataset.scopeLabel, button.dataset.scopeImpact).slice(0,4000);
  field.focus();
}
export function toggleScopeSuggestions(button) {
  const list=button.closest('[data-decision-field]')?.querySelector('[data-scope-list]');
  if (!list) return;
  list.hidden=!list.hidden;
  button.setAttribute('aria-expanded',String(!list.hidden));
}
if (typeof document !== 'undefined') document.addEventListener('click', event => {
  const button=event.target.closest?.('[data-scope-toggle]');
  if (button) toggleScopeSuggestions(button);
});
if (typeof document !== 'undefined') document.addEventListener('click', event => {
  const button=event.target.closest?.('[data-scope-suggestion]');
  if (button) addScopeSuggestion(button);
});

if (typeof document !== 'undefined') document.addEventListener('click', event => {
  const button=event.target.closest?.('[data-decision-suggest]');
  if (button) addDecisionSuggestion(button);
});

// 미제출 결과 확인 위임 및 후보 세부 설정 초안은 현재 표시한 같은 스냅샷에서만 보존한다.
const PLAN_DRAFT_MAX = 50;
const planDrafts = {      // 값은 lib/drafts.js에 있다(화면을 오가도, 로그인 범위가 바뀌면 함께 지워진다)
  get: key => drafts.get(PLAN_DRAFTS, key),
  set(key, state) { drafts.set(PLAN_DRAFTS, key, state);const names = drafts.names(PLAN_DRAFTS);if (names.length > PLAN_DRAFT_MAX) drafts.delete(PLAN_DRAFTS, names[0]);return state; }
};
const PLAN_FIELDS = [
  ['planFiles', 'files', 'value'],
  ['planTitle', 'title', 'value'],
  ['planDesc', 'desc', 'value'],
  ['planVerify', 'verify', 'value'],
  ['planMinutes', 'minutes', 'value'],
  ['planCandDelegate', 'candDelegate', 'checked'],
  ['planSkip', 'skip', 'checked']
];
const PLAN_SELECTOR = '[data-plan-files],[data-plan-title],[data-plan-desc],[data-plan-verify],[data-plan-minutes],[data-plan-cand-delegate],[data-plan-skip]';
export const planFocusSelector = el => {
  if (!el?.dataset) return null;
  if (el.matches?.('[data-plan-delegate]') && el.dataset.planCandDelegate === undefined && el.dataset.planSkip === undefined) return '[data-plan-delegate]';
  for (const [dataKey] of PLAN_FIELDS) {
    if (el.dataset[dataKey] !== undefined) {
      const attr = dataKey.replace(/[A-Z]/g, m => `-${m.toLowerCase()}`);
      return `[data-${attr}="${CSS.escape(el.dataset[dataKey])}"]`;
    }
  }
  return null;
};
function emptyPlanState(digest, checked = false) {
  return { digest, checked, files: {}, title: {}, desc: {}, verify: {}, minutes: {}, candDelegate: {}, skip: {} };
}
export function planFilesSaved(card, index, files, digest) {
  const key = card.dataset.decisionCard, old = planDrafts.get(key);
  const next = old?.digest === digest ? { ...old, files: { ...(old.files || {}) } } : { ...emptyPlanState(digest, false), files: { ...(old?.files || {}) } };
  if (old) for (const [, bucket] of PLAN_FIELDS) if (bucket !== 'files' && old[bucket]) next[bucket] = { ...old[bucket] };
  delete next.files[index];
  planDrafts.set(key, next);
  const field = card.querySelector(`[data-plan-files="${CSS.escape(index)}"]`);
  if (field) field.defaultValue = field.value = files.join('\n');
}
export function planCandidateSaved(card, index, digest) {
  const key = card.dataset.decisionCard, old = planDrafts.get(key);
  const next = old ? { ...emptyPlanState(digest, old.digest === digest && old.checked === true) } : emptyPlanState(digest, false);
  if (old) for (const [, bucket] of PLAN_FIELDS) {
    next[bucket] = { ...(old[bucket] || {}) };
    delete next[bucket][index];
  }
  planDrafts.set(key, next);
}
export function restorePlanDrafts(root) {
  for (const card of root.querySelectorAll('[data-plan-digest]')) {
    const key = card.dataset.decisionCard, digest = card.dataset.planDigest, old = planDrafts.get(key);
    const state = old?.digest === digest ? old : emptyPlanState(digest, false);
    planDrafts.set(key, state);
    const box = card.querySelector('[data-plan-delegate]');
    if (box) box.checked = state.checked;
    for (const input of card.querySelectorAll(PLAN_SELECTOR)) {
      for (const [dataKey, bucket, prop] of PLAN_FIELDS) {
        const idx = input.dataset?.[dataKey];
        if (idx !== undefined && Object.hasOwn(state[bucket] || {}, idx)) {
          input[prop] = state[bucket][idx];
          break;
        }
      }
    }
  }
}
function savePlanField(event) {
  const target = event.target;
  if (!target) return;
  for (const [dataKey, bucket, prop] of PLAN_FIELDS) {
    const idx = target.dataset?.[dataKey];
    if (idx === undefined) continue;
    if ((prop === 'checked') !== (event.type === 'change')) return;
    const card = target.closest('[data-plan-digest]');
    if (!card) return;
    const key = card.dataset.decisionCard, old = planDrafts.get(key);
    const state = old?.digest === card.dataset.planDigest ? old : emptyPlanState(card.dataset.planDigest, false);
    (state[bucket] ||= {})[idx] = target[prop];
    planDrafts.set(key, state);
    return;
  }
  if (event.type !== 'input' && target.matches?.('[data-plan-delegate]')) {
    const card = target.closest('[data-plan-digest]');
    if (!card) return;
    const old = planDrafts.get(card.dataset.decisionCard);
    const state = old?.digest === card.dataset.planDigest ? { ...old, checked: target.checked } : emptyPlanState(card.dataset.planDigest, target.checked);
    planDrafts.set(card.dataset.decisionCard, state);
  }
}
if (typeof document !== 'undefined') document.addEventListener('change', savePlanField);
if (typeof document !== 'undefined') document.addEventListener('input', savePlanField);
