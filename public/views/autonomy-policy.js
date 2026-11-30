// 자율 정책 카드의 상태·이벤트. 정책은 서버가 정본이고 여기서는 보기·고치기만 한다(저장은 PUT, 보이는 revision이 어긋나면 서버가 409로 거절한다).
// 상태는 ui.autonomy[projectId] = { view, draft, loading, saving, error, conflict }에 두어 화면이 다시 그려져도 고치던 내용이 남는다.
import { api, toast } from '../shared/api.js';
import { ui } from '../ui.js';
import { t } from '../i18n/index.js';
import { autonomyDirty, autonomyDraftOf, renderAutonomyCard, AUTONOMY_MAX_TEXT } from './render-autonomy-policy.js';

const MAX_ITEMS = 20;
const all = () => (ui.autonomy ??= {});
const KINDS = { lead: 'leadMayDecide', ask: 'mustAsk', read: 'readFolders', exclude: 'readExclude' };
const MAX_OF = { read: 5, exclude: 40 };
const PATH_MAX = 300;      // 서버의 참고 폴더 경로 길이와 같다
// 문장은 공백을 하나로 줄이고, 참고 폴더는 경로이므로 앞뒤 공백만 자른다(가운데 공백은 그대로).
const clean = (kind, value) => kind === 'read' || kind === 'exclude' ? String(value || '').trim() : String(value || '').replace(/\s+/g, ' ').trim();
const maxOf = kind => kind === 'read' || kind === 'exclude' ? PATH_MAX : AUTONOMY_MAX_TEXT;      // 참고 폴더는 5개까지
const quietOn = projectId => (ui.state?.projects || []).find(p => p.id === projectId)?.quietMode?.enabled === true;
const changed = projectId => document.dispatchEvent(new CustomEvent('autonomy-policy-changed', { detail: { projectId } }));
const url = projectId => `/projects/${encodeURIComponent(projectId)}/autonomy-policy`;
export const autonomyStateOf = projectId => all()[projectId] || null;
export const autonomyCardHtml = projectId => renderAutonomyCard(all()[projectId] || null, { projectId, quietOn: quietOn(projectId) });

// 한 번 받아 두고, 서버 요약의 revision이 더 새로울 때(다른 화면·기기에서 고쳤을 때)만 다시 받는다. 고치던 내용이 있으면 덮어쓰지 않는다.
export async function loadAutonomy(projectId, { force = false, summaryRevision = null } = {}) {
  const current = all()[projectId];
  if (current?.loading) return;
  if (current?.error && !current.view && !force) return;      // 실패한 읽기는 「다시 불러오기」 버튼으로만 다시 한다
  const newer = current?.view && Number.isSafeInteger(summaryRevision) && summaryRevision > current.view.policy.revision && !autonomyDirty(current);
  if (current?.view && !force && !newer) return;
  all()[projectId] = { ...current, loading: true, error: null, conflict: false };
  try {
    const view = await api(url(projectId));
    all()[projectId] = { view, draft: autonomyDraftOf(view), loading: false, saving: false };
  } catch (error) {
    all()[projectId] = { ...(current || {}), loading: false, error: error.message };
  }
  changed(projectId);
}
function flush(draft) {
  for (const [name, key] of [['lead', 'leadMayDecide'], ['ask', 'mustAsk'], ['read', 'readFolders'], ['exclude', 'readExclude']]) {
    draft[key] ||= [];
    const text = clean(name, draft.typed?.[name]);
    if (text && !draft[key].includes(text) && draft[key].length < (MAX_OF[name] ?? MAX_ITEMS)) draft[key].push(text.slice(0, maxOf(name)));
    if (draft.typed) draft.typed[name] = '';
  }
}
function add(projectId, kind) {
  const state = all()[projectId];
  if (!state?.draft) return;
  const key = KINDS[kind], text = clean(kind, state.draft.typed[kind]);
  state.error = null;
  if (!text) return;
  if (state.draft[key].includes(text)) state.error = t('quiet.policy.duplicate');
  else if (state.draft[key].length >= (MAX_OF[kind] ?? MAX_ITEMS)) state.error = t('quiet.policy.maxItems', MAX_OF[kind] ?? MAX_ITEMS);
  else { state.draft[key].push(text.slice(0, maxOf(kind))); state.draft.typed[kind] = ''; }
  changed(projectId);
  document.querySelector(`[data-autonomy-card="${CSS.escape(projectId)}"] [data-autonomy-input="${kind}"]`)?.focus();
}
async function save(projectId) {
  const state = all()[projectId];
  if (!state?.view || state.saving || quietOn(projectId)) return;
  const draft = state.draft;
  flush(draft);
  Object.assign(state, { saving: true, error: null, conflict: false });
  changed(projectId);
  try {
    const result = await api(url(projectId), { expectedRevision: state.view.policy.revision, leadMayDecide: draft.leadMayDecide, mustAsk: draft.mustAsk, readFolders: draft.readFolders || [], readExclude: draft.readExclude || [],
      tools: { writeInFolder: draft.writeInFolder, safeCommands: draft.safeCommands, testCommands: draft.testCommands } }, 'PUT');
    const view = { policy: result.policy, planNeeds: result.planNeeds, accessOffer: result.accessOffer, stored: true, editable: result.editable, quietOn: result.quietOn, hardStops: result.hardStops, toolCatalog: result.toolCatalog, history: result.history };
    all()[projectId] = { view, draft: autonomyDraftOf(view), loading: false, saving: false };
    toast(result.changed === false ? t('quiet.policy.unchanged') : t('quiet.policy.saved', result.policy.revision));
  } catch (error) {
    Object.assign(state, { saving: false, error: error.message, conflict: error.status === 409 && /바뀌었습니다/.test(error.errorKo || error.message) });
  }
  changed(projectId);
}
// 입력 중에는 다시 그리지 않고(포커스 유지) 저장 단추의 켜짐만 맞춘다.
function syncButtons(card, projectId) {
  const state = all()[projectId];
  if (!state?.view) return;
  const off = quietOn(projectId) || state.view.editable === false || state.saving === true || !autonomyDirty(state);
  for (const button of card.querySelectorAll('[data-autonomy-save],[data-autonomy-discard]')) button.disabled = off;
}
const cardOf = target => target.closest?.('[data-autonomy-card]');

document.addEventListener('click', event => {
  const card = cardOf(event.target);
  if (!card) return;
  const projectId = card.dataset.autonomyCard, state = all()[projectId], button = event.target.closest('button');
  if (!button) return;
  if (button.hasAttribute('data-autonomy-add')) add(projectId, button.dataset.autonomyAdd);
  else if (button.hasAttribute('data-autonomy-remove') && state?.draft) {
    state.draft[KINDS[button.dataset.autonomyRemove]].splice(Number(button.dataset.index), 1);
    state.error = null;
    changed(projectId);
  } else if (button.hasAttribute('data-autonomy-save')) void save(projectId);
  else if (button.hasAttribute('data-autonomy-discard') && state?.view) {
    all()[projectId] = { view: state.view, draft: autonomyDraftOf(state.view), loading: false, saving: false };
    changed(projectId);
  } else if (button.hasAttribute('data-autonomy-reload')) void loadAutonomy(projectId, { force: true });
});
document.addEventListener('input', event => {
  const card = cardOf(event.target), input = event.target.closest?.('[data-autonomy-input]');
  if (!card || !input) return;
  const projectId = card.dataset.autonomyCard, state = all()[projectId];
  if (state?.draft) { state.draft.typed[input.dataset.autonomyInput] = input.value; syncButtons(card, projectId); }
});
document.addEventListener('change', event => {
  const card = cardOf(event.target);
  if (card && event.target.matches?.('[data-autonomy-tool]')) {      // 미리 허용하는 안전·테스트 명령 체크
    const projectId = card.dataset.autonomyCard, state = all()[projectId], key = event.target.dataset.autonomyTool === 'test' ? 'testCommands' : 'safeCommands', toolId = event.target.dataset.id;
    if (state?.draft) {
      const list = new Set(state.draft[key] || []);
      if (event.target.checked) list.add(toolId); else list.delete(toolId);
      state.draft[key] = [...list];
      syncButtons(card, projectId);
    }
    return;
  }
  if (!card || !event.target.matches?.('[data-autonomy-write]')) return;
  const projectId = card.dataset.autonomyCard, state = all()[projectId];
  if (state?.draft) { state.draft.writeInFolder = event.target.checked; syncButtons(card, projectId); }
});
document.addEventListener('keydown', event => {
  const input = event.target.closest?.('[data-autonomy-input]'), card = cardOf(event.target);
  if (!input || !card || event.key !== 'Enter' || event.isComposing) return;
  event.preventDefault();
  add(card.dataset.autonomyCard, input.dataset.autonomyInput);
});

// 프로젝트 화면의 「방해금지 때 총괄이 할 수 있는 일」 단추와 방해금지 켜기 안내가 같은 카드를 대화창으로 연다.
export function openAutonomyDialog(projectId = ui.selectedProject) {
  if (!projectId || document.querySelector('dialog.autonomy-dialog')) return;
  const dialog = document.createElement('dialog');
  dialog.className = 'autonomy-dialog';
  const paint = () => { dialog.querySelector('[data-autonomy-slot]').innerHTML = autonomyCardHtml(projectId); };
  const onChange = e => { if (e.detail?.projectId === projectId) paint(); };
  dialog.innerHTML = `<div data-autonomy-slot></div><button type="button" class="quiet" data-autonomy-close>${t('quiet.close')}</button>`;
  dialog.addEventListener('click', e => { if (e.target.closest('[data-autonomy-close]')) dialog.close(); });
  dialog.addEventListener('close', () => { document.removeEventListener('autonomy-policy-changed', onChange); dialog.remove(); });
  document.addEventListener('autonomy-policy-changed', onChange);
  document.body.append(dialog);
  paint();
  dialog.showModal();
  void loadAutonomy(projectId, { summaryRevision: (ui.state?.projects || []).find(p => p.id === projectId)?.autonomyPolicy?.revision ?? null });
}
document.addEventListener('click', event => {
  const opener = event.target.closest?.('[data-autonomy-open]');
  if (opener) openAutonomyDialog(opener.dataset.autonomyOpen || ui.selectedProject);
});
