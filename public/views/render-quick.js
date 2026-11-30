// 목표 빠른 시작의 선택 줄(폴더·에이전트·완료 조건·시간 상한)과 최근 목표 버튼을 그리는 순수 함수. DOM·네트워크 없음.
import { modelDisplayName } from '../shared/model-names.js';
import { modelField, modelFieldFooter } from './render-model-field.js';
import { folderLabels } from './render-home.js';
import { esc } from '../shared/esc.js';
import { readOnlyNote, readOnlyUnsupported, providerDisabled, providerNote, offReasonHint } from '../shared/labels.js';
import { t } from '../i18n/index.js';
import { preferredProvider } from '../shared/provider-default.js';

// 이름 표: 값은 읽을 때 화면 언어로 만든다.
const names = (group, ids) => Object.freeze(Object.defineProperties({}, Object.fromEntries(ids.map(id => [id, { enumerable: true, get: () => t(`goals.quick.${group}.${id}`) }]))));
export const COMPLETION_LABELS = names('completion', ['confirm', 'command', 'both']);
export const MINUTE_LABELS = names('minutes', ['30', '60', '180']);
// 협업 역할 프리셋(WO-7b). 서버의 src/goals/presets.js와 같은 규칙이다(동등성 테스트가 지킨다).
export const PRESET_LABELS = names('preset', ['solo', 'pair', 'review', 'lead']);
const PRESET_HINTS = names('hint', ['pair', 'solo', 'review', 'lead']);
export function reviewerProviderDefault(workProvider, allUsable, recentProviders = []) {      // src/goals/presets.js와 같은 규칙(2026-11-21 사용자 결정: 같은 공급자 우선)
  const usableProviders = allUsable.filter(p => !readOnlyUnsupported(p));      // 리뷰는 읽기 전용이다
  if (usableProviders.includes(workProvider)) return workProvider;
  return recentProviders.find(p => usableProviders.includes(p)) ?? preferredProvider(usableProviders);
}
// 눌러 정한 값(selection.reviewer·worker)이 없으면 기본값을 쓴다: 리뷰는 다른 공급자, 실행은 이 폴더의 첫 후보.
// 이 폴더·에이전트가 총괄을 맡을 수 없다고 서버가 알려 줬는가(알려 주지 않았으면 막지 않는다: 서버가 다시 검사한다).
export const leadBlocked = (options, selection) => options.canLead?.[selection.folder]?.[selection.provider] === false;
// 모델·추론 강도(WO-10). key: main(고른 주 에이전트 — 총괄 프리셋이면 총괄, 아니면 실행) / reviewer. purpose: 기본값 용도(lead / actor / reviewer).
// 눌러 정한 값(selection.models[key])이 없으면 서버 카탈로그의 용도별 기본값. 카탈로그가 없는 공급자는 공급자 기본(null).
export const mainPurpose = selection => (selection.preset === 'lead' ? 'lead' : 'actor');
export function modelChoiceFor(options, provider, purpose, selection, key = purpose) {
  const entry = options.models?.[provider], picked = selection.models?.[key] || {};
  const base = entry?.defaults?.[purpose] || { model: null, effort: null };
  return { model: picked.model === undefined ? base.model : picked.model, effort: picked.effort === undefined ? base.effort : picked.effort,
    models: entry?.models || [], efforts: entry?.efforts || [] };
}
// 요청에 넣을 models: 기본값과 다른 선택만 보낸다(없으면 undefined).
export function modelsRequest(options, selection, reviewerProvider) {
  const out = {};
  for (const [key, purpose, provider] of [['main', mainPurpose(selection), selection.provider], ['reviewer', 'reviewer', reviewerProvider]]) {
    if (!provider || !selection.models?.[key]) continue;
    const chosen = modelChoiceFor(options, provider, purpose, selection, key), base = options.models?.[provider]?.defaults?.[purpose] || {};
    if (chosen.model !== (base.model ?? null) || chosen.effort !== (base.effort ?? null)) out[key] = { model: chosen.model, effort: chosen.effort };
  }
  return Object.keys(out).length ? out : undefined;
}
const EFFORT_LABELS = names('effort', ['low', 'medium', 'high', 'xhigh', 'max']);
export const modelLine = (choice, provider) => {
  if (!choice.models.length && !choice.model) return t('goals.quick.defaultModel', provider);
  const label = choice.model ? modelDisplayName(provider, choice.model, choice.models.find(m => m.id === choice.model)?.label) : t('goals.quick.providerDefault');
  return choice.effort ? `${label} · ${EFFORT_LABELS[choice.effort] || choice.effort}` : label;
};
export function roleChoice(options, providers, selection, recentProviders = []) {
  const usable = (providers || []).filter(a => a.usable).map(a => a.provider), workers = options.workers?.[selection.folder] || [];
  const reviewer = usable.includes(selection.reviewer) && !readOnlyUnsupported(selection.reviewer) ? selection.reviewer : reviewerProviderDefault(selection.provider, usable, recentProviders);
  const worker = workers.some(w => w.id === selection.worker) ? selection.worker : workers[0]?.id ?? null;
  return { reviewer, worker, workers };
}

// 같은 역할 선택을 미리보기와 실제 시작에 전달한다.
export function quickRoles(options, providers, selection, sessions = []) {
  const preset = selection.preset || 'solo';
  if (preset === 'solo') return { preset };
  const roles = roleChoice(options, providers, selection, sessions.map(x => x.provider));
  return { preset, reviewerProvider: roles.reviewer, ...(preset === 'lead' ? { workerIds: roles.worker ? [roles.worker] : [] } : {}) };
}
export function quickPlanRequest({ projectId, projectRoles, selection, roles, models, picked = {} }) {
  if (projectRoles) return { useProjectRoles: true, projectId };
  return { provider: selection.provider, ...(selection.folder ? { folder: selection.folder } : {}),
    ...(roles.preset === 'solo' ? {} : roles), ...(models ? { models } : {}), ...picked, ...(projectId ? { projectId } : {}) };
}
export function quickStartRequest({ requestId, text, projectId, projectRoles, selection, command, roles, models, picked = {} }) {
  const common = { requestId, text, completion: selection.completion, minutes: selection.minutes,
    ...(projectId ? { projectId } : {}), ...(selection.completion === 'confirm' ? {} : { command }) };
  if (projectRoles) return { ...common, useProjectRoles: true };
  return { ...common, provider: selection.provider, ...(selection.folder ? { folder: selection.folder } : {}),
    ...(roles.preset === 'solo' ? {} : roles), ...(models ? { models } : {}), ...picked };
}

const choice = (attribute, selected) => ([value, label, title]) => `<button type="button" data-${attribute}="${esc(value)}" `
  + `aria-pressed="${String(value) === String(selected)}"${title ? ` title="${esc(title)}"` : ''}>${esc(label)}</button>`;
const choices = (attribute, entries, selected) => `<div class="quick-choices">${entries.map(choice(attribute, selected)).join('')}</div>`;
// 리뷰(두 명 팀의 총괄)는 읽기 전용이다: 맡을 수 없는 에이전트는 보이되 누를 수 없고 이유를 적는다(서버도 거절한다).
const reviewerChoices = (usable, selected) => {
  const locked = usable.filter(a => readOnlyUnsupported(a.provider));
  return `<div class="quick-choices">${usable.map(a => (readOnlyUnsupported(a.provider)
    ? `<button type="button" disabled aria-pressed="false">${esc(a.label)}</button>`
    : choice('qs-reviewer', selected)([a.provider, a.label]))).join('')}</div>`
    + (locked.length ? `<p class="hint">${esc(locked.map(a => a.label).join('·'))}: ${esc(readOnlyNote())}</p>` : '');
};
const group = (title, body) => `<div class="quick-group"><h3>${esc(title)}</h3>${body}</div>`;

// options: { folders, minutes, completions }, providers: 감지된 에이전트 목록, selection: { folder, provider, completion, minutes }
export function renderQuickOptions(options, providers, selection) {
  if (options.projectRoles) return renderProjectRolesOptions(options, selection);      // 접수에서 정한 역할 구성을 쓰는 프로젝트: 에이전트·역할·모델·폴더를 다시 묻지 않는다
  const labels = folderLabels(options.folders || []), names = options.folderNames;      // 외부 주소에서는 경로 대신 이름과 임시 ID가 온다
  const folder = (options.folders || []).length
    ? group(t('goals.quick.folder'), choices('qs-folder', options.folders.map(path => [path, names ? names[path] : labels.get(path), names ? names[path] : path]),
      selection.folder))
    : group(t('goals.quick.folder'), `<p class="hint">${t('goals.quick.noFolder')}</p>`);
  // 이 기기 앞(로컬)에서는 목록에 없는 새 폴더를 직접 적거나 찾아서 고를 수 있다(서버가 실제 폴더인지 검사한다). 공개 주소에는 이 칸이 없다.
  const typed = names || (options.folders || []).includes(selection.folder) || !selection.folder ? ''
    : esc(selection.folder), direct = names ? '' : `<div class="input-action"><input id="qs-folder-input" autocomplete="off" value="${typed}"`
    + ` placeholder="${t('goals.quick.folderPlaceholder')}" aria-label="${t('goals.quick.folderLabel')}"><button type="button" data-browse="#qs-folder-input">${t('goals.quick.browse')}</button></div>`;
  const usable = (providers || []).filter(agent => agent.usable);
  const agent = usable.length
    ? group(t('goals.quick.agent'), choices('qs-provider', usable.map(a => [a.provider, `${a.label}${providerNote(a.provider)}`]), selection.provider).replace(/<\/div>$/, `${(providers || []).filter(a => providerDisabled(a.provider))
      .map(a => `<button type="button" disabled aria-pressed="false">${esc(a.label)}${providerNote(a.provider)}</button>`).join('')}</div>`) + offReasonHint((providers || []).map(a => a.provider)))
    : group(t('goals.quick.agent'), `<p class="hint">${t('goals.quick.noAgent')}</p>`
      + `<button type="button" data-view="sessions">${t('goals.quick.prepareAgent')}</button>`);
  const done = group(t('goals.quick.done'), choices('qs-completion', (options.completions || []).map(c => [c, COMPLETION_LABELS[c]]), selection.completion));
  const time = group(t('goals.quick.time'), choices('qs-minutes', (options.minutes || []).map(m => [m, MINUTE_LABELS[m]]), selection.minutes));
  const picked = selection.preset || 'solo', roles = roleChoice(options, providers, selection);
  const presets = (options.presets || ['solo']).map(id => [id, PRESET_LABELS[id] || id, PRESET_HINTS[id]]);
  const reviewerRow = picked === 'solo' ? '' : group(picked === 'pair' ? t('goals.line.pairLead') : t('labels.role.reviewer'), usable.length
    ? reviewerChoices(usable, roles.reviewer) : `<p class="hint">${t('goals.quick.noReviewer')}</p>`);
  const workerRow = picked !== 'lead' ? '' : group(t('labels.role.worker'), roles.workers.length
    ? choices('qs-worker', roles.workers.map(w => [w.id, w.name]), roles.worker)
    : `<p class="hint">${t('goals.quick.noWorker')}</p>`);
  // 총괄을 맡을 수 있는 다른 에이전트가 있으면 고르라고 하고, 없으면 할 수 있는 일(프리셋 바꾸기·에이전트 연결)을 안내한다.
  const otherLead = usable.some(a => a.provider !== selection.provider && options.canLead?.[selection.folder]?.[a.provider] !== false);
  const blocked = picked === 'lead' && leadBlocked(options, selection)
    ? `<p class="warning-box" role="status">${otherLead ? t('goals.quick.leadBlocked.other') : t('goals.quick.leadBlocked.none')}</p>` : '';
  const preset = `<details class="quick-group quick-roles"${picked !== 'solo' ? ' open' : ''}><summary>${t('goals.quick.teamTitle')} · ${esc(PRESET_LABELS[picked] || picked)}</summary>`
    + `${choices('qs-preset', presets, picked)}<p class="hint">${esc(PRESET_HINTS[picked] || '')}</p>${blocked}${reviewerRow}${workerRow}</details>`;
  return folder.replace(/<\/div>$/, `${direct}</div>`) + agent + done + time + preset + renderModels(options, selection, picked, roles.reviewer);
}
// 모델·추론 강도 요약 한 줄 + 접힘(바꾸기). 총괄(혼자·리뷰 프리셋에서는 실행이 곧 그 에이전트)·리뷰의 새 세션에 적용되는 값이다.
function renderModels(options, selection, picked, reviewerProvider) {
  if (!selection.provider) return '';
  const rows = [['main', mainPurpose({ preset: picked }), picked === 'lead' ? t('labels.role.coordinator') : t('labels.role.worker'), selection.provider],
    ...(picked !== 'solo' && reviewerProvider ? [['reviewer', 'reviewer', picked === 'pair' ? t('goals.line.pairLead') : t('labels.role.reviewer'), reviewerProvider]] : [])];
  const line = ([key, purpose, label, provider]) => `${label} ${modelLine(modelChoiceFor(options, provider, purpose, selection, key), provider)}`;
  const summary = rows.map(line).join(' / ');
  const body = rows.map(([key, purpose, label, provider]) => {
    const c = modelChoiceFor(options, provider, purpose, selection, key);
    const entry = options.models?.[provider] || { models: c.models, efforts: c.efforts };
    const input = `<div class="model-field-wrap"><span>${t('goals.quick.modelId')}</span>${modelField({ entry: { ...entry, models: c.models }, attrs: `data-qs-model-input="${esc(key)}"`, value: c.model || '', label: t('goals.quick.modelOf', label), defaultId: options.models?.[provider]?.defaults?.[purpose]?.model, catalog: options.models, provider })}</div>`
      + modelFieldFooter(provider, entry, c.model, c.effort);
    return group(t('goals.quick.modelOf', label), input) + (c.efforts.length ? group(t('goals.quick.effortOf', label), choices(`qs-${key}-effort`, c.efforts.map(e => [e, EFFORT_LABELS[e] || e]), c.effort)) : '');
  }).join('');
  return `<details class="quick-group quick-models"><summary>${t('goals.quick.modelSummary', esc(summary))} <span class="hint">${t('goals.quick.changeHint')}</span></summary>`
    + `<p class="hint">${t('goals.quick.modelHint')}</p>${body}</details>`;
}

// 접수에서 역할 구성을 정한 프로젝트의 새 목표 화면: 완료 조건과 시간 상한만 고른다. 구성은 시작 버튼 위 줄(미리보기)이 보이고, 바꾸려면 「역할 바꾸기」다.
function renderProjectRolesOptions(options, selection) {
  const done = group(t('goals.quick.done'), choices('qs-completion', (options.completions || []).map(c => [c, COMPLETION_LABELS[c]]), selection.completion));
  const time = group(t('goals.quick.time'), choices('qs-minutes', (options.minutes || []).map(m => [m, MINUTE_LABELS[m]]), selection.minutes));
  return `<p class="hint">${t('goals.quick.projectRoles', esc(PRESET_LABELS[options.projectRoles.preset] || options.projectRoles.preset))}</p>` + done + time;
}

// 최근 목표 문장 버튼: 눌러서 입력칸을 채운다(첫 줄만 보이고 전체는 title).
export function renderRecent(texts) {
  if (!texts?.length) return '';
  return `<span class="hint">${t('goals.quick.recent')}</span>` + texts.map((value, index) => `<button type="button" class="quiet" data-qs-recent="${index}" title="${esc(value)}">`
    + `${esc(String(value).split('\n').find(line => line.trim())?.trim().slice(0, 30) || t('goals.quick.emptyText'))}</button>`).join('');
}

// 시작 버튼을 눌러도 되는 상태: 문장이 있고, 사용할 에이전트가 있고, 테스트 명령을 고르면 명령이 있다.
export function canStart(text, selection, providers, command, options = null) {
  if (options?.projectRoles) return Boolean(String(text ?? '').trim()) && (selection.completion === 'confirm' || String(command ?? '').trim().length > 0);
  if (!String(text ?? '').trim() || !selection.provider || !(providers || []).some(a => a.usable && a.provider === selection.provider)) return false;
  if (selection.preset && selection.preset !== 'solo' && options) {
    const roles = roleChoice(options, providers, selection);
    if (!roles.reviewer || (selection.preset === 'lead' && leadBlocked(options, selection))) return false;      // 실행이 없으면 시작할 때 자동으로 만든다
  }
  return selection.completion === 'confirm' || String(command ?? '').trim().length > 0;
}

// 기본 선택: 가장 최근 폴더, 가장 최근에 쓴 공급자(사용 가능할 때) 아니면 첫 번째 사용 가능 공급자, 사용자 확인, 1시간.
export function defaultSelection(options, providers, sessions) {
  const usable = (providers || []).filter(a => a.usable).map(a => a.provider);
  const recent = [...(sessions || [])].sort((a, b) => (b.createdAt || 0) - (a.createdAt || 0)).map(s => s.provider).find(p => usable.includes(p));
  return { folder: options.folders?.[0] ?? null, provider: recent ?? preferredProvider(usable), completion: 'confirm', minutes: 60, preset: 'solo',
    reviewer: null, worker: null };
}

// 확정된 사양이 있는 프로젝트의 「사양대로 첫 목표 만들기」 카드(순수 함수). defaults: 서버 specDefaultsFor(프로젝트 사양에서 규칙으로 정한 값).
const clip = (value, max) => (String(value).length > max ? `${String(value).slice(0, max)}…` : String(value));
export function renderSpecGoal(defaults, { fromProject = false } = {}) {
  if (!defaults) return '';
  const rows = [[t('goals.quick.spec.scope'), clip(defaults.title, 140)], [t('goals.quick.teamTitle'), PRESET_LABELS[defaults.preset] || defaults.preset],
    [t('goals.quick.time'), MINUTE_LABELS[defaults.minutes] || t('goals.quick.minutes', defaults.minutes)],
    [t('goals.quick.done'), `${t('goals.quick.completion.confirm')}${defaults.done ? t('goals.quick.spec.doneSentence') : ''}`]];
  const list = rows.map(([label, value]) => `<div><dt>${esc(label)}</dt><dd>${esc(value)}</dd></div>`).join('');
  // 체크 칸과 안내가 필요한 이유: package.json 같은 폴더 안의 파일이 실행 내용을 정할 수 있다.
  // 완료 조건 문장에서 찾은 테스트 명령 후보: 원문을 보여 주고 체크했을 때만 테스트 명령으로 쓴다(서버가 직접 실행하는 명령이므로 기본은 꺼짐).
  const candidate = defaults.commandCandidate
    ? `<label class="spec-command"><input type="checkbox" data-spec-command> ${t('goals.quick.spec.command')} <code>${esc(defaults.commandCandidate)}</code></label>`
      + `<p class="hint">${t('goals.quick.spec.commandHint')}</p>` : '';
  return `<div class="spec-goal"><h3>${t('goals.quick.spec.title')}</h3><dl class="spec-goal-facts">` + list + '</dl>' + candidate
    + `<p class="hint">${t('goals.quick.spec.noModel')} ${fromProject ? t('goals.quick.spec.projectRoles') : t('goals.quick.spec.defaultRoles')}</p>`
    + `<button type="button" class="primary" data-spec-goal>${t('goals.quick.spec.create')}</button></div>`;
}
// 사양의 시간만 제안한다. 빠른 시작의 역할 선택은 혼자 기본값과 사용자의 선택을 유지한다.
// 별도 사양대로 시작과 확정된 프로젝트 팀은 서버의 기존 경로를 사용한다.
export function applySpecDefaults(selection, defaults) {
  if (!defaults) return selection;
  return { ...selection, minutes: defaults.minutes };      // 완료 조건은 바꾸지 않는다(명령 후보는 사용자가 체크했을 때만)
}
