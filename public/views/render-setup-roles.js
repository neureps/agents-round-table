import { modelField, modelFieldFooter } from './render-model-field.js';
// 접수 setup 카드의 「작업 방식」과 실행·리뷰 선택(순수 함수: DOM·네트워크 없음). 방식을 고르면 칸이 기본값으로 채워져 나타나고(실행 = 총괄과 같은 공급자의 실행 모델,
// 리뷰 = 다른 공급자·설치·로그인된 것만) 사용자가 여기서 확정한다. 이 값이 project.roles가 되어 이후 모든 목표가 그대로 쓴다(서버 src/goals/project-roles.js와 같은 규칙).
import { reviewerProviderDefault } from './render-quick.js';
import { modelHelp, modelPlaceholder, modelStatus, modelEfforts } from './render-model-hint.js';
import { esc } from '../shared/esc.js';
import { readOnlyNote, readOnlyUnsupported, providerDisabled, providerNote, offReasonHint } from '../shared/labels.js';
import { t } from '../i18n/index.js';

// [방식, 이름, 설명]: 글자는 읽을 때 화면 언어로 만든다.
export const SETUP_MODES = Object.freeze(['lead', 'pair', 'solo', 'review'].map(id => Object.freeze(Object.defineProperties([id, '', ''], {
  1: { enumerable: true, get: () => t(`intake.mode.${id}`) }, 2: { enumerable: true, get: () => t(`intake.mode.${id}.hint`) } }))));
export function modelChoiceReady(provider,model,effort,entry) {
  if(provider!=='codex')return true;
  if(!entry || entry.status!=='ready')return false;
  if(!model)return true;
  const selected=entry.models?.find(m=>m.id===model);
  return Boolean(selected && (!effort || !Array.isArray(selected.efforts) || selected.efforts.includes(effort)));
}
const NAMES = { claude: 'Claude', codex: 'Codex', gemini: 'Gemini', antigravity: 'Antigravity' };
const usableOf = providers => (providers || []).filter(agent => agent.usable).map(agent => agent.provider);
const defaultsOf = (catalog, provider, purpose) => {
  const found = catalog?.[provider]?.defaults?.[purpose];
  return { model: found?.model ?? null, effort: found?.effort ?? null };
};

// 방식을 고를 때 채울 기본값. solo는 비어 있다. 반환: { workMode, worker?, reviewer? }(공급자·모델·추론 강도).
export function roleStateDefaults(workMode, { leadProvider, catalog, providers, recent = [] } = {}) {
  const state = { workMode };
  if (workMode === 'solo' || !SETUP_MODES.some(([id]) => id === workMode) || !leadProvider) return state;
  if (workMode === 'pair') return { workMode, worker: { provider: leadProvider, ...defaultsOf(catalog, leadProvider, 'actor') } };
  if (workMode === 'lead') state.worker = { provider: leadProvider, ...defaultsOf(catalog, leadProvider, 'actor') };
  const reviewer = reviewerProviderDefault(leadProvider, usableOf(providers).filter(id => !readOnlyUnsupported(id)), recent);      // 리뷰는 읽기 전용: 맡을 수 없는 에이전트는 기본으로 고르지 않는다
  if (reviewer) state.reviewer = { provider: reviewer, ...defaultsOf(catalog, reviewer, 'reviewer') };
  return state;
}
// 서버에 보낼 roles. 고르지 않았거나 필요한 칸이 비었으면 null.
export function rolesRequest(state) {
  if (!state?.workMode) return null;
  const pick = role => (role?.provider ? { provider: role.provider, model: role.model ?? null, effort: role.effort ?? null } : null);
  if (state.workMode === 'solo') return { workMode: 'solo' };
  if (state.workMode === 'pair') return pick(state.worker) ? { workMode: 'pair', worker: pick(state.worker) } : null;
  const reviewer = pick(state.reviewer), worker = pick(state.worker);
  if (!reviewer || (state.workMode === 'lead' && !worker)) return null;
  return { workMode: state.workMode, ...(state.workMode === 'lead' ? { worker } : {}), reviewer };
}
export function rolesReady(state,ctx={}) {
  const request=rolesRequest(state);if(!request)return false;
  return [request.worker,request.reviewer].filter(Boolean).every(role=>{
    if(Array.isArray(ctx.providers) && !ctx.providers.some(p=>p.provider===role.provider && p.usable))return false;
    const entry=(role.provider==='codex' ? ctx.catalog?.codexActor : null) || ctx.catalog?.[role.provider];
    if(role.provider==='codex' && Object.hasOwn(ctx,'catalog') && !modelChoiceReady(role.provider,role.model,role.effort,entry))return false;
    if(role.model && entry?.status==='ready' && Array.isArray(entry.models)) {
      const selected=entry.models.find(m=>m.id===role.model);
      if(!selected || (role.effort && Array.isArray(selected.efforts) && !selected.efforts.includes(role.effort)))return false;
    }
    return true;
  });
}

function modelFields(role, who, catalog) {
  const entry = (role.provider === 'codex' ? catalog?.codexActor : null) || catalog?.[role.provider] || { models: [], efforts: [] };
  const attribute = field => `data-setup-role="${who}" data-setup-role-field="${field}"`;
  const model = modelField({ entry, attrs: attribute('model'), value: role.model ?? '', label: who === 'worker' ? t('intake.role.workerModel') : t('intake.role.reviewerModel'), placeholder: modelPlaceholder(entry, { name: NAMES[role.provider] }), defaultId: entry.defaults?.[who === 'worker' ? 'actor' : 'reviewer']?.model, catalog, provider: role.provider });
  const effortList = modelEfforts(entry, role.model, role.effort);
  const efforts = effortList.length
    ? `<select ${attribute('effort')} aria-label="${t('intake.effort')}"><option value=""${role.effort ? '' : ' selected'}>${t('intake.effort.default')}</option>${effortList
      .map(e => `<option value="${esc(e)}"${e === role.effort ? ' selected' : ''}>${esc(e)}</option>`).join('')}</select>` : '';
  const help = entry.models.length ? '' : modelHelp(NAMES[role.provider] || t('intake.provider'), entry);
  return `<label>${t('intake.model')}${model}</label>${efforts ? `<label>${t('intake.effort')}${efforts}</label>` : ''}${modelFieldFooter(role.provider, entry, role.model, role.effort)}${help}`;
}
function roleRow(who, title, role, { providers, catalog }) {
  const options = (providers || []).map(agent => {
    const off = providerDisabled(agent.provider), noReadOnly = !off && who !== 'worker' && readOnlyUnsupported(agent.provider), ok = agent.usable && !noReadOnly && !off;
    return `<option value="${esc(agent.provider)}"${agent.provider === role.provider ? ' selected' : ''}${ok ? '' : ' disabled'}>`
      + `${esc(NAMES[agent.provider] || agent.label || agent.provider)}${providerNote(agent.provider)}${off ? '' : noReadOnly ? ` — ${readOnlyNote()}` : ok ? '' : ` — ${t('intake.unusable', esc(agent.line || t('intake.needInstall')))}`}</option>`;
  }).join('');
  return `<div class="quick-group" data-setup-role-row="${who}"><h3>${esc(title)}</h3><label>${t('intake.agent')}<select data-setup-role="${who}" ` +
    `data-setup-role-field="provider" `
    + `aria-label="${t('intake.agentOf', esc(title))}">${options}</select></label>${offReasonHint((providers || []).map(a => a.provider))}<div class="two-col">${modelFields(role, who, catalog)}</div></div>`;
}
// state: { workMode, worker?, reviewer? } (없으면 아직 고르지 않음). ctx: { leadProvider, catalog, providers }.
export function renderSetupRoles(state, ctx = {}) {
  const picked = state?.workMode;
  const buttons = SETUP_MODES.map(([id, label]) => `<button type="button" data-setup-workmode="${id}" aria-pressed="${picked === id}">${esc(label)}</button>`)
    .join('');
  const hint = SETUP_MODES.find(([id]) => id === picked)?.[2] ?? t('intake.pickMode');
  let rows = '';
  const quietNote = `<p class="hint">${t('intake.quietNeedsReview')}</p>`;
  if (picked && picked !== 'solo') {
    if (!ctx.providers) rows = `<p class="hint" role="status">${t('intake.checkingAgents')}</p>`;
    else if (!usableOf(ctx.providers).length) rows = `<p class="warning-box" role="status">${t('intake.noAgents')}</p>`;
    else {
      if (picked === 'lead' || picked === 'pair') rows += state.worker ? roleRow('worker', t('labels.role.worker'), state.worker, ctx) : '';
      // 총괄을 아직 고르지 않았으면 리뷰 기본값을 정할 수 없다: 「쓸 수 있는 에이전트가 없다」가 아니라 「총괄을 먼저 고르세요」라고 알린다.
      rows += picked === 'pair' ? `<p class="hint">${t('intake.pairNote')}</p>` : state.reviewer ? roleRow('reviewer', t('intake.role.reviewerTitle'), state.reviewer, ctx)
        : !ctx.leadProvider ? `<p class="hint" role="status">${t('intake.leadFirst')}</p>`
        : `<p class="warning-box" role="status">${t('intake.noReviewer')}</p>`;
      rows += `<p class="hint">${t('intake.defaults')}</p>`;
    }
  }
  return `<div class="quick-group" data-setup-roles><h3>${t('intake.teamTitle')}</h3><div class="quick-choices">${buttons}</div><p class="hint">${esc(hint)}</p>${quietNote}${rows}</div>`;
}
