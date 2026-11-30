// Explicit coordinator choice UI. Rendering only; no API calls or registration mutation.
import { modelDisplayName } from '../shared/model-names.js';
import { renderSetupRoles, rolesReady } from './render-setup-roles.js';
import { unusableReason, noneUsable, renderNoAgentWarning } from './render-agents.js';
import { modelHelp, modelPlaceholder, modelEfforts } from './render-model-hint.js';
import { modelField, modelFieldFooter } from './render-model-field.js';
import { esc } from '../shared/esc.js';
import { PROVIDER_NAMES, INTAKE_ROLE_NAMES, AGENT_STATE_NAMES, readOnlyNote, readOnlyUnsupported, selectableProviderNames, providerDisabled, providerNote, offReasonHint } from '../shared/labels.js';
import { t } from '../i18n/index.js';
import { preferredProvider } from '../shared/provider-default.js';
export function setupModelFields(catalog, provider, chosen = {}) {
  if (!PROVIDER_NAMES[provider]) return `<p class="hint">${t('intake.pickLeadFirst')}</p>`;
  const entry = catalog?.[provider] || { models: [], efforts: [] };
  const models = modelField({ entry, attrs: 'data-setup-field="model"', value: chosen.model || '', label: t('intake.leadModel'), placeholder: modelPlaceholder(entry, { required: true }), required: true, defaultId: entry.defaults?.lead?.model, catalog, provider });
  const efforts = `<select data-setup-field="effort" aria-label="${t('intake.leadEffort')}"><option value="">${t('intake.effort.default')}</option>${modelEfforts(entry, chosen.model, chosen.effort)
    .map(e => `<option value="${esc(e)}"${chosen.effort === e ? ' selected' : ''}>${esc(e)}</option>`).join('')}</select>`;
  return `<label>${t('intake.leadModel')}${models}</label><label>${t('intake.effort')}${efforts}</label>`
    + modelFieldFooter(provider, entry, chosen.model, chosen.effort)
    + (entry.models.length ? '' : modelHelp(PROVIDER_NAMES[provider], entry, { required: true })) + '<p class="hint" data-setup-model-status role="status"></p>';
}
export const setupReady = ({ provider, model, folder, rolesOk, uploadsBlocked } = {}) => Boolean(PROVIDER_NAMES[provider] && String(model || '').trim() && String(folder
  || '').trim()
  && rolesOk !== false && !uploadsBlocked);
export function renderLeadSelection(kind, candidates, catalog, { provider = '', model, effort, sessionId = '' } = {}, detected = null) {
  if (!kind) return `<p class="hint">${t('intake.notYet')}</p>`;
  if (kind === 'new') {
    const usable = (detected || []).filter(a => a.usable), selected = provider || preferredProvider(usable.map(a => a.provider)) || '';
    const chosen = model === undefined ? catalog?.[selected]?.defaults?.lead || {} : { model, effort };
    const why = id => {      // 고를 수 없는 이유(설치 안 됨·로그인 필요)를 선택지에 적는다. 감지 전에는 비운다.
      if (!detected?.length || providerDisabled(id) || usable.some(a => a.provider === id)) return '';
      return ` — ${unusableReason(detected.find(a => a.provider === id))}`;
    };
    return `<p><strong>${t('intake.newOne')}</strong>${t('intake.noReuse')}</p>`
      + `<label>${t('intake.provider')}<select data-setup-field="provider"><option value="">${t('intake.pick')}</option>${selectableProviderNames(PROVIDER_NAMES, selected)
        .map(([id, name]) => `<option value="${id}"${id === selected ? ' selected' : ''}${providerDisabled(id) || (detected && !usable.some(a => a.provider === id)) || readOnlyUnsupported(id) ? ' disabled' : ''}>${name}${providerNote(id)}${why(id)}${readOnlyUnsupported(id) && !providerDisabled(id) ? ` — ${readOnlyNote()}` : ''}</option>`)
        .join('')}</select></label><div class="two-col" data-setup-model>${setupModelFields(catalog, selected, chosen)}</div>`
      + offReasonHint(['antigravity']) + `<p class="hint">${t('intake.newNote')}</p>`;
  }
  const selected = candidates?.find(c => c.id === sessionId), blocked = (candidates || []).filter(c => !c.canUse);
  const options = (!candidates && sessionId ? `<option value="${esc(sessionId)}" selected>${t('intake.prevChecking')}</option>` : '') + (candidates || []).map(c => `<option value="${esc(c.id)}"${c.id === sessionId ? ' selected' : ''}${c.canUse ? '' : ' disabled'}>`
    + `${esc(c.name)} · ${esc(PROVIDER_NAMES[c.provider] || c.provider)} · ${esc(c.model ? modelDisplayName(c.provider, c.model) : t('intake.modelNeeded'))}${c.canUse ? '' : t('intake.cantUse')}</option>`).join('');
  const roles = INTAKE_ROLE_NAMES;
  const states = AGENT_STATE_NAMES;
  const unchanged = selected?.role === 'coordinator' && selected?.mode === 'read-only';
  const info = selected ? `<div class="setup-agent-summary"><strong>${esc(selected.name)}</strong>`
    + `<p>${esc(PROVIDER_NAMES[selected.provider] || selected.provider)} · ${esc(selected.model ? modelDisplayName(selected.provider, selected.model) : t('intake.modelNeeded'))} · `
    + `${esc(selected.cwdName || String(selected.cwd || '').split('/').filter(Boolean).at(-1) || t('intake.folderName'))}</p>`
    + `<p>${unchanged ? t('intake.keep') : t('intake.toLead')}${selected.mode === 'workspace-write' ? t('intake.writeOff') : ''}</p>`
    + `<details class="advanced-fold"><summary>${t('intake.changes')}</summary><p>${t('intake.regId', esc(selected.id.slice(0, 8)), esc(states[selected.state] || t('intake.stateCheck')))}</p>`
    + `<p>${t('intake.folderIs', esc(selected.cwdName || selected.cwd))}</p><p>${t('intake.kept')}</p>`
    + `<p>${t('intake.roleChange', esc(roles[selected.role] || t('intake.unset')), selected.mode === 'workspace-write')}</p>`
    + `<p class="hint prewrap">${t('intake.instructions', selected.changes.instructionsChanged, esc(selected.changes.instructions))}</p></details>`
    + `<input type="hidden" data-setup-field="provider" value="${esc(selected.provider)}">`
    + `<div class="two-col" data-setup-model>${setupModelFields(catalog, selected.provider,
      { model: model ?? selected.model ?? '', effort: effort ?? selected.effort ?? '' })}</div>`
    + `<p class="hint">${t('intake.useNote')}</p></div>` : '';
  return `<label>${t('intake.existing')}<select data-setup-field="sessionId"><option value="">${t('intake.pickExisting')}</option>${options}</select></label>`
    + (candidates ? '' : `<p class="hint">${t('intake.checkAfterFolder')}</p>`) + info
    + (blocked.length ? `<details class="advanced-fold"><summary>${t('intake.blocked', blocked.length)}</summary>${blocked.map(c => `<div class="setup-unavailable">`
      + `<strong>${esc(c.name)}</strong><p class="hint">${esc(c.blockers[0]?.reason || t('intake.cannotNow'))}</p>`
      + `<button type="button" data-setup-inspect="${esc(c.id)}">${t('intake.inspect')}</button></div>`).join('')}</details>` : '');
}
export function renderSetupForm(item, catalog, { roles = null, providers: detected = null, leadOptions = null } = {}) {
  const setup = item.setup || { local: true, folders: [], names: {} }, key = String(item.projectId).replace(/[^A-Za-z0-9-]/g, '');
  const chips = (setup.folders || []).slice(0, 8).map(f => `<button type="button" data-setup-folder="${esc(f)}" aria-pressed="false"`
    + `${setup.local ? ` title="${esc(f)}"` : ''}>${esc(setup.names?.[f] || f)}</button>`).join('');
  const folder = setup.local ? `<div class="input-action"><input id="setup-folder-${key}" data-setup-field="folder" autocomplete="off"`
    + ` value="${esc(setup.previousFolder || '')}" placeholder="${t('intake.folderPlaceholder')}" aria-label="${t('intake.folderName')}"><button type="button" data-browse="#setup-folder-${key}">${t('intake.browse')}</button></div>`
    : `<input type="hidden" data-setup-field="folder" value="${esc(setup.previousFolder || '')}">`;
  return `<div class="setup-form" data-setup="${esc(item.id)}" data-setup-project="${esc(item.projectId)}" data-setup-upload-blocked="${setup.uploadsBlocked === true}"`
    + `${setup.previousLead ? ` data-setup-previous-lead="${esc(JSON.stringify(setup.previousLead))}"` : ''}`
    + `${setup.previousRoles ? ` data-setup-previous-roles="${esc(JSON.stringify(setup.previousRoles))}"` : ''}>`
    + (noneUsable(detected) ? renderNoAgentWarning(detected) : '')      // 하나도 못 쓰면 칸을 채우기 전에 맨 위에서 알린다
    + `<p class="hint">${t('intake.stageNote')}</p>`
    + (setup.previousLead ? `<p class="hint">${t('intake.previousLead', esc(setup.previousLead.provider), esc(setup.previousLead.model ? modelDisplayName(setup.previousLead.provider, setup.previousLead.model) : t('intake.noModel')))}</p>` : '')
    + `<div class="quick-group"><h3>${t('intake.folderName')}</h3>${chips ? `<div class="quick-choices">${chips}</div>` : ''}${folder}`
    + `${setup.managedAvailable ? `<button type="button" data-setup-managed>${t('intake.makeFolder')}</button>` : ''}${setup.folders?.length || setup.local ? '' : `<p class="hint">${t('intake.noFolders')}</p>`}</div>`
    + (setup.local ? `<div class="quick-group"><h3>${t('intake.readTitle')} <small>${t('intake.optional')}</small></h3><textarea id="setup-read-${key}" data-setup-field="readFolders" rows="2" autocomplete="off" placeholder="${t('intake.readPlaceholder')}" aria-label="${t('intake.readTitle')}"></textarea>`
      + `<p class="hint">${t('intake.readHint')}</p>`
      + `<h3>${t('intake.excludeTitle')} <small>${t('intake.optional')}</small></h3><textarea id="setup-exclude-${key}" data-setup-field="readExclude" rows="2" autocomplete="off" placeholder="${t('intake.excludePlaceholder')}" aria-label="${t('intake.excludeTitle')}"></textarea>`
      + `<p class="hint">${t('intake.excludeHint')}</p></div>` : '')
    + `<div class="quick-group"><h3>${t('intake.leadTitle')}</h3><div class="quick-choices">`
    + `<button type="button" data-setup-kind="existing" aria-pressed="false">${t('intake.useExisting')}</button>`
    + `<button type="button" data-setup-kind="new" aria-pressed="false">${t('intake.createNew')}</button></div>`
    + `<div data-setup-selection>${renderLeadSelection('', leadOptions?.candidates, catalog)}</div>`
    + `<button type="button" class="quiet" data-setup-refresh>${t('intake.refreshState')}</button><p class="hint" data-setup-load-status role="status"></p></div>`
    + `<div data-setup-roles-box>${renderSetupRoles(roles, { providers: detected, catalog })}</div>`
    + `<details class="advanced-fold" data-adv="setup-expert-${esc(key)}"><summary>${t('intake.expert')}</summary>`
    + `<label>${t('intake.method')}<select data-setup-field="mode"><option value="auto"${setup.previousMode === 'step' ? '' : ' selected'}>${t('intake.method.auto')}</option>`
    + `<option value="step"${setup.previousMode === 'step' ? ' selected' : ''}>${t('intake.method.step')}</option></select></label>`
    + `<p class="hint">${t('intake.separate')}</p></details>`
    + `<p class="setup-config" data-setup-config>${t('intake.chooseWay')}</p>`
    + (setup.uploadsBlocked ? `<p class="warning-box" role="status">${t('intake.uploads')}</p>` : '')
    + `<button type="button" class="primary" data-setup-start="${esc(item.id)}" disabled>${t('intake.pickLead')}</button></div>`;
}
