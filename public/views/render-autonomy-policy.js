// 「방해금지 때 총괄이 할 수 있는 일」 카드(자율 정책). 순수 함수: 상태를 받아 HTML만 만든다. 접수 마지막 단계와 프로젝트 대화창이 같은 카드를 쓴다.
import { accessKindName } from '../shared/labels.js';
import { esc } from '../shared/esc.js';
import { renderAccessOffer } from './render-access-offer.js';
import { t } from '../i18n/index.js';
export const AUTONOMY_MAX_TEXT = 200;

export const autonomyDraftOf = view => ({ leadMayDecide: [...(view?.policy?.leadMayDecide || [])], mustAsk: [...(view?.policy?.mustAsk || [])],
  writeInFolder: view?.policy?.tools?.writeInFolder !== false, safeCommands: [...(view?.policy?.tools?.safeCommands || [])], testCommands: [...(view?.policy?.tools?.testCommands || [])],
  readFolders: [...(view?.policy?.readFolders || [])], readExclude: [...(view?.policy?.readExclude || [])], typed: { lead: '', ask: '', read: '', exclude: '' } });
// 저장하지 않은 고침이 있는가(입력 칸에 적다 만 문장도 고침으로 센다).
export function autonomyDirty(state) {
  const view = state?.view, draft = state?.draft;
  if (!view || !draft) return false;
  const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);
  return !same(draft.leadMayDecide, view.policy.leadMayDecide) || !same(draft.mustAsk, view.policy.mustAsk)
    || draft.writeInFolder !== (view.policy.tools?.writeInFolder !== false) || !same([...(draft.safeCommands || [])].sort(), [...(view.policy.tools?.safeCommands || [])].sort())
    || !same([...(draft.testCommands || [])].sort(), [...(view.policy.tools?.testCommands || [])].sort()) || !same(draft.readFolders || [], view.policy.readFolders || []) || !same(draft.readExclude || [], view.policy.readExclude || []) || Boolean(draft.typed?.read?.trim()) || Boolean(draft.typed?.exclude?.trim()) || Boolean(draft.typed?.lead?.trim() || draft.typed?.ask?.trim());
}
const group = (kind, title, hint, items, typed, disabled, { placeholder = t('quiet.policy.shortSentence'), max = AUTONOMY_MAX_TEXT } = {}) => `<div class="autonomy-group">
  <h3>${esc(title)}</h3><p class="hint">${esc(hint)}</p>
  ${items.length ? `<ul class="autonomy-list">${items.map((text, index) => `<li><span>${esc(text)}</span>`
    + `<button type="button" class="quiet" data-autonomy-remove="${kind}" data-index="${index}" aria-label="${esc(t('quiet.policy.deleteItem', text))}"${disabled ? ' disabled' : ''}>${t('quiet.policy.delete')}</button></li>`).join('')}</ul>`
    : `<p class="hint autonomy-empty">${t('quiet.policy.none')}</p>`}
  <div class="autonomy-add"><input type="text" maxlength="${max}" data-autonomy-input="${kind}" value="${esc(typed || '')}" placeholder="${esc(placeholder)}"`
    + ` aria-label="${t('quiet.policy.addTo', esc(title))}"${disabled ? ' disabled' : ''}><button type="button" data-autonomy-add="${kind}"${disabled ? ' disabled' : ''}>${t('quiet.policy.add')}</button></div></div>`;

// 미리 허용하는 명령 체크 목록(안전 명령 · 테스트 명령). 서버가 주는 목록(toolCatalog) 안에서만 켜고 끈다.
const toolList = (view, draft, kind, title, hint, disabled) => {
  const items = (view.toolCatalog || []).filter(item => item.kind === kind), on = new Set(kind === 'safe' ? draft.safeCommands : draft.testCommands);
  if (!items.length) return '';
  return `<fieldset class="autonomy-tools" data-autonomy-tools="${kind}"><legend>${esc(title)}</legend><p class="hint">${esc(hint)}</p>${items.map(item => `<label class="autonomy-check">`
    + `<input type="checkbox" data-autonomy-tool="${kind}" data-id="${esc(item.id)}"${on.has(item.id) ? ' checked' : ''}${disabled ? ' disabled' : ''}>`
    + `<span><code>${esc(item.label)}</code>${item.warn ? ` <span class="hint">· ${esc(item.warn)}</span>` : ''}${item.unmeasured ? ` <span class="badge">${t('quiet.policy.unmeasured')}</span>` : ''}</span></label>`).join('')}</fieldset>`;
};

export function renderAutonomyCard(state, { projectId, quietOn = false } = {}) {
  const id = esc(projectId), head = `<h2>${t('quiet.policy.title')}</h2>`;
  if (!state?.view) {
    return `<section class="card autonomy-card" data-autonomy-card="${id}">${head}${state?.error
      ? `<p class="autonomy-error" role="alert">${esc(state.error)}</p><button type="button" data-autonomy-reload>${t('quiet.reload')}</button>`
      : `<p role="status">${t('quiet.policy.loading')}</p>`}</section>`;
  }
  const { view } = state, policy = view.policy, draft = state.draft || autonomyDraftOf(view);
  const locked = quietOn || view.editable === false, dirty = autonomyDirty(state), saving = state.saving === true;
  const disabled = locked || saving;
  const stored = view.stored ? t('quiet.policy.revision', policy.revision) : t('quiet.policy.unsaved');
  const tools = policy.tools || {};
  return `<section class="card autonomy-card" data-autonomy-card="${id}" aria-busy="${saving}">${head}
    <p>${t('quiet.policy.intro')}</p>
    <p class="hint" data-autonomy-status>${esc(stored)}</p>
    <p class="hint">${t('quiet.policy.directAccess')}</p>
    ${(view.planNeeds || []).length ? `<div class="plan-needs-gap" data-autonomy-needs><strong>${t('quiet.policy.planNeeds')}</strong><ul>${view.planNeeds.map(n => `<li>${esc(accessKindName(n.kind))}: ${n.kind === 'shell' && n.value === 'workFolder' ? t('decisions.plan.shellWork') : `<code>${esc(n.value)}</code>`} <span class="hint">${esc(n.goal ? `· ${n.goal} · ` : '· ')}${view.accessOffer && ['network', 'shell'].includes(n.kind) ? t('decisions.plan.gapBelow') : n.auto ? t('quiet.policy.addBelow') : t('quiet.need.separate')}</span></li>`).join('')}</ul>${renderAccessOffer(view.accessOffer, projectId, { disabled })}</div>` : ''}
    ${(policy.allowedCommands || []).length ? `<div class="autonomy-allowed" data-autonomy-allowed><strong>${t('quiet.policy.approved')}</strong><ul>${policy.allowedCommands.map(c => `<li><code>${esc(c)}</code></li>`).join('')}</ul><p class="hint">${t('quiet.policy.approvedHint')}</p></div>` : ''}
    ${locked ? `<p class="autonomy-locked" role="status">${t('quiet.policy.locked')}</p>` : ''}
    ${group('lead', t('quiet.policy.leadTitle'), t('quiet.policy.leadHint'), draft.leadMayDecide, draft.typed?.lead, disabled)}
    ${group('ask', t('quiet.policy.askTitle'), t('quiet.policy.askHint'), draft.mustAsk, draft.typed?.ask, disabled)}
    ${group('read', t('quiet.policy.readTitle'), t('quiet.policy.readHint'), draft.readFolders || [], draft.typed?.read, disabled, { placeholder: t('quiet.policy.readExample'), max: 300 })}
    ${group('exclude', t('quiet.policy.excludeTitle'), t('quiet.policy.excludeHint'), draft.readExclude || [], draft.typed?.exclude, disabled, { placeholder: t('quiet.policy.excludeExample'), max: 300 })}
    <div class="autonomy-group"><h3>${t('quiet.policy.writeTitle')}</h3>
      <label class="autonomy-check"><input type="checkbox" data-autonomy-write${draft.writeInFolder ? ' checked' : ''}${disabled ? ' disabled' : ''}>
        <span>${t('quiet.policy.writeAllow')}</span></label>
      <p class="hint">${t('quiet.policy.writeOffHint')}</p>
      <p class="hint autonomy-folder">${t('quiet.policy.folder', esc(policy.folder || t('quiet.policy.folderUnset')))}</p></div>
    <div class="autonomy-group"><h3>${t('quiet.policy.stopsTitle')} <span class="badge">${t('quiet.policy.readOnly')}</span></h3>
      <p class="hint">${t('quiet.policy.stopsHint')}</p>
      <ul class="autonomy-stops">${(view.hardStops || []).map(stop => `<li><strong>${esc(stop.title)}</strong><span>${esc(stop.text)}</span></li>`).join('')}</ul></div>
    <div class="autonomy-group"><h3>${t('quiet.policy.limitsTitle')} <span class="badge">${t('quiet.policy.displayOnly')}</span></h3>
      <ul class="autonomy-facts"><li>${t('quiet.policy.reviewLimit', esc(policy.reviewRounds))}</li><li>${t('quiet.policy.failureLimit', esc(policy.sameFailureLimit))}</li>
        <li>${t('quiet.policy.commandCounts', esc((draft.safeCommands || tools.safeCommands || []).length), esc((draft.testCommands || tools.testCommands || []).length))}</li>
        <li>${t('quiet.policy.grantCount', esc((policy.network?.grantIds || []).length))}</li></ul>
      ${toolList(view, draft, 'safe', t('quiet.policy.safeTitle'), t('quiet.policy.safeHint'), disabled)}
      ${toolList(view, draft, 'test', t('quiet.policy.testTitle'), t('quiet.policy.testHint'), disabled)}</div>
    ${state.error ? `<p class="autonomy-error" role="alert">${esc(state.error)}</p>` : ''}
    <div class="autonomy-actions">
      <button type="button" data-autonomy-save${disabled || !dirty ? ' disabled' : ''}>${saving ? t('quiet.policy.saving') : t('quiet.policy.save')}</button>
      <button type="button" class="quiet" data-autonomy-discard${disabled || !dirty ? ' disabled' : ''}>${t('quiet.policy.discard')}</button>
      ${state.conflict ? `<button type="button" data-autonomy-reload>${t('quiet.reload')}</button>` : ''}</div></section>`;
}
