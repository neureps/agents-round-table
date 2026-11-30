// 모델 선택 칸(하나의 컴포넌트)의 화면 조각: 순수 함수. 총괄(접수)·실행·리뷰·역할 바꾸기·빠른 시작·에이전트 「모델 · 추론 강도」 창이 모두 이것을 쓴다. 동작은 model-field.js.
import { modelStatus, providerCaution } from './render-model-hint.js';
import { modelDisplayName, isClaudeAlias } from '../shared/model-names.js';
import { esc } from '../shared/esc.js';
import { t } from '../i18n/index.js';

export const customLabel = () => t('labels.model.custom');
let seq = 0;

// 팝업에 쓸 항목: 사람이 읽는 이름 한 줄(정확한 ID는 title과 내부 값), 설명, 「기본값」, 「최근 확인된 실제 모델」. Claude 별칭(fable·opus…)은 목록에서 뺀다(저장된 값과 직접 입력은 계속 허용).
export function modelOptions(entry, defaultId = null, provider = null) {
  return (entry?.models || []).filter(m => !isClaudeAlias(m.id)).map(m => ({ id: m.id, label: modelDisplayName(provider, m.id, m.label), description: m.description || '',
    isDefault: Boolean(defaultId) && m.id === defaultId }));
}
// 다른 공급자의 목록에만 있는 모델 값(공급자를 바꾼 뒤 남은 값)은 이 공급자의 기본값으로 바꾼다. 어느 목록에도 없는 값(직접 입력)은 그대로 둔다.
export function ownModelValue(catalog, provider, value, defaultId = null) {
  if (!value || !catalog || !provider) return value;
  const idsOf = e => (e?.models || []).map(m => m.id);
  if ([provider, `${provider}Actor`].some(k => idsOf(catalog[k]).includes(value))) return value;
  const foreign = Object.entries(catalog).some(([key, e]) => key !== provider && key !== `${provider}Actor` && idsOf(e).includes(value));
  return foreign ? (defaultId || '') : value;
}
// 칸의 값(model 필드)은 숨은 input(attrs를 가진 쪽)에 있고, 사람이 보는 칸(role=combobox)에는 이름이 보인다. 목록이 없는 공급자는 글자를 받는 일반 칸 하나다.
export function modelField({ entry, attrs = '', value = '', label = t('labels.model.label'), placeholder = '', required = false, defaultId = null, catalog = null, provider = null } = {}) {
  value = ownModelValue(catalog, provider, value, defaultId) ?? '';
  const options = modelOptions(entry, defaultId, provider), has = options.length > 0;
  if (!has) return `<div class="model-field" data-model-field><input ${attrs} data-model-input class="model-field-input" maxlength="61" autocomplete="off" spellcheck="false" value="${esc(value)}" aria-label="${esc(label)}" placeholder="${esc(placeholder)}"${required ? ' required' : ''}></div>`;
  const known = options.find(o => o.id === value), alias = isClaudeAlias(value), custom = Boolean(value) && !known && !alias;
  const shown = known ? known.label : alias ? modelDisplayName('claude', value) : value;
  const id = `mf-${++seq}`;
  return `<div class="model-field" data-model-field data-model-options="${esc(JSON.stringify(options))}"${custom ? ' data-custom="1"' : ''}>`
    + `<input type="hidden" ${attrs} data-model-input value="${esc(value)}">`
    + `<input class="model-field-input" data-model-display maxlength="61" autocomplete="off" spellcheck="false" value="${esc(shown)}"${known ? ` title="${esc(known.id)}"` : ''} aria-label="${esc(label)}" placeholder="${esc(placeholder)}"`
    + ` role="combobox" aria-haspopup="listbox" aria-expanded="false" aria-autocomplete="none" aria-controls="${id}"${custom ? '' : ' readonly'}${required ? ' required' : ''}>`
    + '<button type="button" class="model-field-caret hit-area" tabindex="-1" aria-label="' + t('labels.model.openList') + '" data-model-caret>▾</button>'
    + `${custom ? `<small class="model-field-note">${t('labels.model.unknown')}</small>` : ''}</div>`;
}
// 칸 아래 한 줄(목록 상태)과 「모델 목록 다시 불러오기」: 모든 화면이 같은 위치·같은 문구 형식을 쓴다.
export function modelFieldFooter(provider, entry, model = '', effort = '', { refresh = true } = {}) {
  return `<div class="model-field-footer">${modelStatus(provider, entry, model, effort) || '<p class="hint" role="status"></p>'}`
    + `${refresh ? `<button type="button" class="quiet" data-models-refresh>${t('labels.model.reload')}</button>` : ''}</div>${providerCaution(provider)}`;
}

