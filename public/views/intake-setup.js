// Coordinator setup interactions. Project/intake pages only host this feature.
import { modelDisplayName } from '../shared/model-names.js';
import { ui } from '../ui.js';
import { api, apiShared, toast } from '../shared/api.js';
import { refresh, view } from '../lib/bus.js';
import { setupReady, renderLeadSelection } from './render-intake-lead.js';
import { renderSetupRoles, roleStateDefaults, rolesReady, rolesRequest, modelChoiceReady } from './render-setup-roles.js';
import { authIdentity } from '../shared/auth-identity.js';
import { modelRequestContext } from './model-request.js';
import { readSetupDraft, saveSetupDraft, clearSetupDraft } from './setup-role-draft.js';
import { PROVIDER_NAMES } from '../shared/labels.js';
import { drafts, SETUP_ROLES, SETUP_VALUES } from '../lib/drafts.js';
import { t } from '../i18n/index.js';
import { preferredProvider } from '../shared/provider-default.js';
const field = (card, name) => card.querySelector(`[data-setup-field="${name}"]`);
const cache = () => ui.intakeLeadOptions ??= {};
const roleDraft = key => drafts.get(SETUP_ROLES, key), valuesDraft = key => drafts.get(SETUP_VALUES, key);
const options = card => cache()[card.dataset.setupProject]?.identity===authIdentity(ui) ? cache()[card.dataset.setupProject]?.candidates || [] : [];
const rolesContext = card => ({ providers: ui.detect, catalog: ui.models, leadProvider: field(card, 'provider')?.value || '' });
export function setupRead(card) {
  const provider = field(card, 'provider')?.value || '', kind = card.dataset.leadKind || '', sessionId = field(card, 'sessionId')?.value || '';
  const roles = roleDraft(card.dataset.setup) || null;
  return { kind, sessionId, snapshot: card.selectionSnapshot || null, provider, model: (field(card, 'model')?.value || '').trim(),
    effort: field(card, 'effort')?.value || '', folder: (field(card, 'folder')?.value || '').trim(), readFolders: (field(card, 'readFolders')?.value || '').split('\n').map(line => line.trim()).filter(Boolean), readExclude: (field(card, 'readExclude')?.value || '').split('\n').map(line => line.trim()).filter(Boolean), mode: field(card, 'mode')?.value || 'auto',
    uploadsBlocked: card.dataset.setupUploadBlocked === 'true', rolesOk: rolesReady(roles,rolesContext(card)), roles: rolesRequest(roles) };
}
function paintRoles(card) {
  const key = card.dataset.setup, ctx = rolesContext(card);
  if (!roleDraft(key)) drafts.set(SETUP_ROLES, key, {workMode:null});
  const state=roleDraft(key),defaults=roleStateDefaults(state.workMode,ctx);
  if(!state.worker && defaults.worker)state.worker=defaults.worker;
  if(!state.reviewer && defaults.reviewer)state.reviewer=defaults.reviewer;
  card.querySelector('[data-setup-roles-box]').innerHTML = renderSetupRoles(roleDraft(key), ctx);
}
function paintSelection(card, values) {
  const box = card.querySelector('[data-setup-selection]'), active = document.activeElement;
  const focus = box.contains(active) && active.dataset.setupField ? { name: active.dataset.setupField, start: active.selectionStart, end: active.selectionEnd } : null;
  const open = [...box.querySelectorAll('details')].map(d => d.open);
  card.dataset.leadKind = values.kind || '';
  card.querySelectorAll('[data-setup-kind]').forEach(b => b.setAttribute('aria-pressed', String(b.dataset.setupKind === values.kind)));
  card.querySelector('[data-setup-selection]').innerHTML = renderLeadSelection(values.kind, options(card),
    ui.models, values, ui.detect);
  card.selectionSnapshot = values.snapshot || null;
  box.querySelectorAll('details').forEach((d, index) => { if (open[index]) d.open = true; });
  if (focus) {
    const target = field(card, focus.name); target?.focus({ preventScroll: true });
    if (focus.start !== null) try { target?.setSelectionRange(focus.start, focus.end); } catch { /* selects have no text cursor */ }
  }
}
export function restoreSetup(card, prior) {
  const saved=readSetupDraft(globalThis.sessionStorage,ui.setupDraftScope,card.dataset.setupProject,card.dataset.setup);
  if(!roleDraft(card.dataset.setup) && saved?.roles)drafts.set(SETUP_ROLES, card.dataset.setup, saved.roles);
  let values = prior || valuesDraft(card.dataset.setup) || saved?.values;
  if(saved && values===saved.values && values.kind==='existing' && values.sessionId){card.draftSessionId=values.sessionId;card.draftValues=values;}
  if (!values && card.dataset.setupPreviousLead) {
    const lead = JSON.parse(card.dataset.setupPreviousLead), roles = card.dataset.setupPreviousRoles ? JSON.parse(card.dataset.setupPreviousRoles) : null;
    if (roles?.preset) drafts.set(SETUP_ROLES, card.dataset.setup, { workMode:roles.preset, worker:roles.worker, reviewer:roles.reviewer });
    values = { kind:'existing', sessionId:lead.sessionId, provider:lead.provider, model:lead.model || '', effort:lead.effort || '',
      folder:field(card,'folder')?.value || '', mode:field(card,'mode')?.value || 'auto' };
    card.repairPreviousSession = lead.sessionId;
  }
  if (card.dataset.setupPreviousLead && values?.kind === 'existing' && !values.snapshot) {
    const lead = JSON.parse(card.dataset.setupPreviousLead);
    if (values.sessionId === lead.sessionId) card.repairPreviousSession = lead.sessionId;
  }
  if (!values) {
    const usable = (ui.detect || []).filter(a => a.usable);
    const folder = (field(card, 'folder')?.value || '').trim();      // 직전 프로젝트의 폴더를 미리 채우지 않는다(요청 글의 경로는 서버가 입력칸에 제안한다)
    if (usable.length > 0) {
      const defProv = preferredProvider(usable.map(a => a.provider));
      const defLead = ui.models?.[defProv]?.defaults?.lead || {};
      values = {
        kind: 'new',
        provider: defProv,
        model: defLead.model || '',
        effort: defLead.effort || '',
        folder,
        mode: 'auto'
      };
    } else if (folder) {
      values = { folder, mode: 'auto' };
    }
  }
  if (!values) return;
  // 읽기 폴더·읽기 제외 칸도 되돌린다(결함 66): 다시 그리면 빈칸이 되어 봉인 자료 제외가 조용히 빠지던 문제. 값이 없는 옛 초안은 칸을 그대로 둔다. 선택을 그리기 전에 채워야 그 안에서 저장되는 초안이 빈 값으로 덮이지 않는다.
  for (const key of ['readFolders', 'readExclude']) if (field(card, key) && values[key] != null) field(card, key).value = [].concat(values[key]).join('\n');
  paintSelection(card, values);
  for (const key of ['folder', 'mode']) if (field(card, key)) field(card, key).value = values[key] || '';
  paintRoles(card); setupCheck(card);
}
export function setupCheck(card) {
  const values = setupRead(card), selected = options(card).find(c => c.id === values.sessionId), button = card.querySelector('[data-setup-start]');
  const label = values.kind === 'existing' ? selected?.name || t('intake.existing') : t('intake.cfg.newLead', PROVIDER_NAMES[values.provider] || '');
  const found = cache()[card.dataset.setupProject]?.identity===authIdentity(ui) ? cache()[card.dataset.setupProject] : null;
  const validExisting = found?.folder === values.folder && !found.loading && selected?.canUse && values.snapshot?.selectionKey === selected.selectionKey;
  const leadOk=modelChoiceReady(values.provider,values.model,values.effort,ui.models?.[values.provider]);
  const ready = setupReady(values) && leadOk && (values.kind === 'new' || values.kind === 'existing' && validExisting);
  card.querySelector('[data-setup-config]').textContent = !values.kind ? t('intake.chooseWay')
    : `${values.kind === 'existing' ? t('intake.cfg.useExisting') : t('intake.cfg.createOne')} · ${label} · ${values.model ? modelDisplayName(values.provider, values.model) : t('intake.modelNeeded')}${values.effort ? ' · '+values.effort : ''}${!leadOk ? t('intake.cfg.checkLead') : ''} · ${t('intake.cfg.team', ['solo','pair','review','lead'].includes(values.roles?.workMode) ? t(`intake.cfg.team.${values.roles.workMode}`) : t('intake.cfg.pickNeeded'))}${values.roles?.worker ? ` · ${t('labels.role.worker')} ${values.roles.worker.provider} ${values.roles.worker.model || t('intake.cfg.default')} ${values.roles.worker.effort || ''}` : ''}${values.roles?.reviewer ? ` · ${t('labels.role.reviewer')} ${values.roles.reviewer.provider} ${values.roles.reviewer.model || t('intake.cfg.default')} ${values.roles.reviewer.effort || ''}` : ''}${values.roles && !values.rolesOk ? t('intake.cfg.checkRoles') : ''} · ${t('intake.cfg.first')}`;
  // 요청에 「첨부」라는 말이 있는데 첨부된 자료가 0개면 시작 전에 알린다(첨부가 된 줄 알고 넘어가는 일을 막는다).
  const intakeOf = (ui.state?.projects || []).find(p => p.id === card.dataset.setupProject)?.intake;
  if (intakeOf && /첨부|\battach(ed|ment|ments)?\b/i.test(intakeOf.requirement || '') && !(intakeOf.attachments || []).length && !(ui.homeAttach || []).length)
    card.querySelector('[data-setup-config]').textContent += t('intake.cfg.missing');
  if (field(card, 'readFolders')) card.querySelector('[data-setup-config]').textContent += t('intake.cfg.counts', values.readExclude.length, values.readFolders.length);      // 시작 전에 적용될 값을 보인다(결함 66)
  button.textContent = values.kind === 'existing' ? t('intake.btn.existing') : values.kind === 'new' ? t('intake.btn.new') : t('intake.pickLead');
  button.disabled = !ready || ui.attachPending > 0;
  card.querySelectorAll('[data-setup-folder]').forEach(b => b.setAttribute('aria-pressed', String(b.dataset.setupFolder === values.folder)));
  drafts.set(SETUP_VALUES, card.dataset.setup, values);
  saveSetupDraft(globalThis.sessionStorage,ui.setupDraftScope,card.dataset.setupProject,card.dataset.setup,values,roleDraft(card.dataset.setup) || null);
}
export async function loadSetupCandidates(card, force = false) {
  if (!card.isConnected) return;
  const identity=authIdentity(ui),projectId = card.dataset.setupProject, folder = field(card, 'folder')?.value || '', previous = cache()[projectId]?.identity===identity ? cache()[projectId] : null;
  if (!force && previous?.folder === folder && (previous.loading ? previous.owner === card : Date.now() - previous.at < 9000)) return;
  const stamp = Symbol(); cache()[projectId] = { ...previous, identity,folder, stamp, owner: card, loading: true, at: Date.now() };
  const status = card.querySelector('[data-setup-load-status]'); status.textContent = t('intake.load.checking');
  setupCheck(card);
  try {
    const found = await apiShared(`/projects/${encodeURIComponent(projectId)}/intake/leads?folder=${encodeURIComponent(folder)}`);
    if (authIdentity(ui)!==identity || cache()[projectId]?.stamp !== stamp || !card.isConnected || field(card, 'folder')?.value !== folder) return;
    cache()[projectId] = { identity,folder, ...found, at: Date.now() };
    const values = setupRead(card), selected = found.candidates.find(c => c.id === (values.sessionId || card.draftSessionId || card.repairPreviousSession));
    if(values.kind==='existing' && selected?.canUse && !values.snapshot && card.draftSessionId===selected.id) {
      Object.assign(values,card.draftValues,{sessionId:selected.id});card.draftValues=null;
      values.snapshot={instance:selected.instance,revision:selected.revision,selectionKey:selected.selectionKey};card.draftSessionId=null;
      paintSelection(card,values);paintRoles(card);setupCheck(card);status.textContent='';refreshRestoredModels(card);return;
    }
    if (values.kind === 'existing' && selected?.canUse && !values.snapshot && card.repairPreviousSession === selected.id) {
      const lead = JSON.parse(card.dataset.setupPreviousLead);
      values.sessionId=selected.id;values.provider = selected.provider; values.model = lead.model || selected.model || ''; values.effort = lead.effort || selected.effort || '';
      values.snapshot = { instance:selected.instance, revision:selected.revision, selectionKey:selected.selectionKey };
      card.repairPreviousSession = null; paintSelection(card, values); paintRoles(card); setupCheck(card); status.textContent = ''; refreshRestoredModels(card);return;
    }
    if (values.kind === 'existing' && values.sessionId && values.snapshot?.selectionKey !== selected?.selectionKey) {
      values.sessionId = ''; values.snapshot = null; status.textContent = t('intake.load.changed');
    } else status.textContent = '';
    if (values.kind === 'existing' && (JSON.stringify(previous?.candidates) !== JSON.stringify(found.candidates) || !values.sessionId && card.selectionSnapshot)) {
      paintSelection(card, values); paintRoles(card);
    }
    setupCheck(card);
  } catch {
    if (authIdentity(ui)!==identity || cache()[projectId]?.stamp !== stamp || !card.isConnected) return;
    cache()[projectId] = { identity,folder, candidates: [], at: Date.now() };
    status.textContent = t('intake.load.failed');
    setupCheck(card);
  }
}
function refreshRestoredModels(card) {
  document.dispatchEvent(new CustomEvent('setup-lead-restored',{detail:{projectId:card.dataset.setupProject,setupId:card.dataset.setup}}));
  if(!card.closest('#intake-page')) {const button=card.querySelector('[data-models-refresh]');if(button)void refreshDecisionSetupModels(button);}
}
export function setupInput(el) {
  const card = el.closest('[data-setup]'); if (!card) return;
  if (el.dataset.setupField === 'sessionId') {
    const selected = options(card).find(c => c.id === el.value), values = setupRead(card);
    values.snapshot = selected ? { instance: selected.instance, revision: selected.revision, selectionKey: selected.selectionKey } : null;
    values.provider = selected?.provider || ''; values.model = selected?.model ?? ''; values.effort = selected?.effort ?? '';
    paintSelection(card, values); paintRoles(card);
  } else if (el.dataset.setupField === 'provider' && card.dataset.leadKind === 'new') {
    const values = setupRead(card), chosen = ui.models?.[el.value]?.defaults?.lead || {};
    paintSelection(card, { ...values, model: chosen.model || '', effort: chosen.effort || '' }); paintRoles(card);
  }
  setupCheck(card);
  if (el.dataset.setupField === 'folder') {
    clearTimeout(card.folderTimer); card.folderTimer = setTimeout(() => void loadSetupCandidates(card), 200);
  }
}
export async function setupManagedFolder(button) {
  const card = button.closest('[data-setup]');
  button.disabled = true;
  try {
    const made = await api(`/projects/${encodeURIComponent(card.dataset.setupProject)}/intake/managed-folder`, {});
    const target = field(card, 'folder'); target.value = made.folder;
    target.dispatchEvent(new Event('input', { bubbles: true }));
    setupCheck(card); await loadSetupCandidates(card, true);
    await refresh();
  } catch (error) { toast(error.message, true); }
  finally { if (button.isConnected) button.disabled = false; }
}
export function setupFolderChip(button) {
  const card = button.closest('[data-setup]'); field(card, 'folder').value = button.dataset.setupFolder;
  setupCheck(card); void loadSetupCandidates(card);
}
export function setupWorkMode(button) {
  const card = button.closest('[data-setup]');
  const old=roleDraft(card.dataset.setup) || {},defaults=roleStateDefaults(button.dataset.setupWorkmode, rolesContext(card));
  drafts.set(SETUP_ROLES, card.dataset.setup, {...old,...defaults,worker:old.worker || defaults.worker,reviewer:old.reviewer || defaults.reviewer});
  paintRoles(card); setupCheck(card);
  card.querySelector(`[data-setup-workmode="${CSS.escape(button.dataset.setupWorkmode)}"]`)?.focus({preventScroll:true});
}
export function setupRoleInput(el) {
  const card = el.closest('[data-setup]'), state = card && roleDraft(card.dataset.setup);
  if (!state || el.dataset.setupRoleField !== 'model') return;
  const role = state[el.dataset.setupRole];
  if (!role) return;
  role.model = el.value || null;
  setupCheck(card);
}
export function setupRoleChange(el) {
  const card = el.closest('[data-setup]'), state = roleDraft(card.dataset.setup); if (!state) return;
  const role = state[el.dataset.setupRole] || (state[el.dataset.setupRole] = {}), key = el.dataset.setupRoleField;
  if (key === 'provider') Object.assign(role, { provider: el.value, ...ui.models?.[el.value]?.defaults?.[el.dataset.setupRole === 'worker' ? 'actor' : 'reviewer'] });
  else role[key] = el.value || null;
  if (key === 'model') paintRoles(card);      // 값을 직접 넣어 확정한 모델도 요약·추론 강도 목록에 바로 반영한다(포커스는 옮기지 않는다)
  if (key !== 'model') {
    const who=el.dataset.setupRole;paintRoles(card);
    card.querySelector(`[data-setup-role="${CSS.escape(who)}"][data-setup-role-field="${CSS.escape(key)}"]`)?.focus({preventScroll:true});
  }
  setupCheck(card);
}
export async function answerSetup(button) {
  const card = button.closest('[data-setup]'), values = setupRead(card); setupCheck(card); if (button.disabled) return;
  card.querySelectorAll('button').forEach(b => { b.disabled = true; });
  try {
    await api('/decisions/answer', { id: button.dataset.setupStart, option: 'setup', setup: { uiVersion:1,folder: values.folder, ...(values.readFolders.length ? { readFolders: values.readFolders } : {}), ...(values.readExclude.length ? { readExclude: values.readExclude } : {}), mode: values.mode, roles: values.roles,
      lead: { kind: values.kind, confirm: true, provider: values.provider, model: values.model, effort: values.effort || null,
        ...(values.kind === 'existing' ? { sessionId: values.sessionId, ...values.snapshot } : {}) } } });
    drafts.delete(SETUP_VALUES, card.dataset.setup);
    clearSetupDraft(globalThis.sessionStorage,card.dataset.setupProject,card.dataset.setup);
    toast(t('intake.asked'));
  } catch (error) { toast(error.message, true); void loadSetupCandidates(card, true); }
  finally { await refresh(); }
}
// 결정 카드의 모델 목록도 해당 카드·폴더·총괄과 로그인 상태가 유지될 때만 반영한다.
const setupModelGeneration = new WeakMap();
export async function refreshDecisionSetupModels(button) {
  const card=button.closest('[data-setup]');
  if (!card || card.closest('#intake-page')) return;
  const values=setupRead(card), projectId=card.dataset.setupProject, identity=authIdentity(ui), context=modelRequestContext(values);
  const generation=(setupModelGeneration.get(card) || 0)+1;setupModelGeneration.set(card,generation);
  const status=card.querySelector('[data-setup-model-status]');if(status)status.textContent=t('intake.models.checking');
  const params=new URLSearchParams({projectId,refresh:'1'});
  if(values.folder)params.set('folder',values.folder);
  if(values.kind==='existing' && values.sessionId)params.set('sessionId',values.sessionId);
  else if(values.kind==='new')params.set('new','1');
  let result,failed=null;
  try {result=(await api(`/agents/models?${params}`)).catalog;} catch(error) {failed=error.message||'';}
  if(!card.isConnected || setupModelGeneration.get(card)!==generation || authIdentity(ui)!==identity
    || card.dataset.setupProject!==projectId || modelRequestContext(setupRead(card))!==context) return;
  const now=setupRead(card), current={...values,...Object.fromEntries(Object.entries(now).filter(([,v])=>v!=='' && v!=null))};      // 불러오는 동안 지워진 값은 불러오기 전 값으로 채운다(설정이 기본값으로 돌아가지 않게)
  if(failed!==null){
    const provider=current.provider,previous=ui.models?.[provider] || {};
    ui.models={...ui.models,[provider]:{...previous,models:[],efforts:[],status:'failed',error:failed}};
  } else ui.models=result;
  const refocus=button===document.activeElement;
  paintSelection(card,current);paintRoles(card);setupCheck(card);
  const freshStatus=card.querySelector('[data-setup-model-status]');
  if(freshStatus)freshStatus.textContent=failed===null?'':[t('intake.models.failed'),failed].filter(Boolean).join(' ');
  if(refocus)card.querySelector('[data-models-refresh]')?.focus({preventScroll:true});
}

document.addEventListener('click', event => {
  const modelRetry=event.target.closest('[data-models-refresh]');
  if(modelRetry && !modelRetry.closest('#intake-page')) void refreshDecisionSetupModels(modelRetry);
  const kind = event.target.closest('[data-setup-kind]'), retry = event.target.closest('[data-setup-refresh]');
  if (kind) {
    const card = kind.closest('[data-setup]');
    paintSelection(card, { kind: kind.dataset.setupKind }); paintRoles(card); setupCheck(card); void loadSetupCandidates(card);
  }
  if (retry) void loadSetupCandidates(retry.closest('[data-setup]'), true);
  const inspect = event.target.closest('[data-setup-inspect]');
  if (inspect) { view('sessions'); document.querySelector(`#session-list [data-session-detail="${CSS.escape(inspect.dataset.setupInspect)}"]`)?.click(); }
});

document.addEventListener('click', event => { if (event.target.closest('[data-seat-open]')) view('sessions'); });      // 역할 카드 → 에이전트 화면(상세는 session-detail이 같은 클릭으로 연다)

document.addEventListener('intake-attachments-change', () => { for (const card of document.querySelectorAll('[data-setup]')) setupCheck(card); });

// 새로고침 직후 인증 확인보다 화면이 먼저 그려지면 저장해 둔 초안을 읽지 못하고 기본값(최근 폴더)을 채워 저장해 버린다. 범위가 정해지면 초안을 다시 읽어 입력한 값을 되살린다.
document.addEventListener('setup-draft-scope', () => {
  for (const card of document.querySelectorAll('[data-setup]')) {
    const saved = readSetupDraft(globalThis.sessionStorage, ui.setupDraftScope, card.dataset.setupProject, card.dataset.setup);
    if (saved?.values?.kind || saved?.values?.folder) restoreSetup(card, saved.values);
  }
});
