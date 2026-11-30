// 모델 목록이 비어 있는 공급자(Codex·Gemini)의 모델 칸 안내(순수 함수): 서버가 로컬 설정에서 읽은 현재 모델 이름(catalog[provider].configured, 이름만)을 칩으로 보이고,
// 비워도 되는지·쓸 수 있는 글자를 알려 준다. 칩을 누르면 그 이름이 칸에 들어간다(app.js의 data-fill-model).
import { modelDisplayName } from '../shared/model-names.js';
import { esc } from '../shared/esc.js';
import { t, dateLocale } from '../i18n/index.js';

// 서버가 준 시각(ISO)은 화면 언어의 현지 시각으로. 시각으로 읽히지 않는 값은 그대로 둔다.
const localTime = value => (/^\d{4}-\d\d-\d\dT/.test(String(value)) ? new Date(value).toLocaleString(dateLocale()) : value);
export function modelStatus(provider, entry, model, effort) {
  if (provider === 'claude') {
    if (entry?.status === 'loading') return '<p class="hint" role="status">' + t('labels.model.claudeLoading') + '</p>';
    if (!entry?.origin) return '';
    const actual = Object.entries(entry.aliasActual || {}).map(([alias, id]) => `${modelDisplayName('claude', alias)} → ${modelDisplayName('claude', id)}`);
    return `<p class="hint" role="status">${esc(entry.origin)}${entry.failed ? t('labels.model.cliFailed') : ''}${t('labels.model.aliases')}`
      + `${actual.length ? t('labels.model.recent', esc(actual.join(', '))) : ''}</p>`;
  }
  if (provider === 'gemini') return `<p class="hint" role="status">${t('labels.model.gemini')}</p>`;
  if (provider !== 'codex') return '';
  const message = entry?.status === 'ready'
    ? `${entry.provisional ? t('labels.model.codexProvisional') : t('labels.model.codexReady')}${entry.checkedAt ? ` · ${localTime(entry.checkedAt)}` : ''}`
      + (model && !entry.models.some(m => m.id === model) ? t('labels.model.notListed') : '')
      + (effort && entry.models.find(m => m.id === model)?.efforts && !entry.models.find(m => m.id === model).efforts.includes(effort)
        ? t('labels.model.effortNotListed') : '')
    : entry?.status === 'loading' ? t('labels.model.codexLoading') : [t('labels.model.codexFailed'), entry?.error].filter(Boolean).join(' ');      // 서버가 알려 준 원인을 함께 보인다
  return `<p class="hint" role="status">${esc(message)}</p>`;
}

export function modelEfforts(entry, model, selected) {
  const available = entry?.models?.find(m => m.id === model)?.efforts ?? entry?.efforts ?? [];
  return selected && !available.includes(selected) ? [selected, ...available] : available;
}

// 공급자별 주의 한 줄(공개 사용자용): Codex는 명령을 실행 전에 막는 방법이 없고 실행 뒤에 감지한다. 에이전트를 고르는 모든 칸이 같은 문구를 쓴다.
export const codexCaution = () => t('labels.codexCaution');
export const providerCaution = provider => (provider === 'codex' ? `<p class="hint caution" data-provider-caution="codex">⚠ ${codexCaution()}</p>` : '');
export function modelPlaceholder(entry, { required = false, name = t('labels.model.provider') } = {}) {
  if (required) return entry?.configured ? t('labels.model.example', entry.configured) : t('labels.model.required');
  return entry?.configured ? t('labels.model.emptyUses', name, entry.configured) : t('labels.model.emptyDefault');
}
export function modelHelp(name, entry, { required = false } = {}) {
  const chip = entry?.configured
    ? `<button type="button" class="quiet" data-fill-model="${esc(entry.configured)}">${t('labels.model.current', esc(entry.configured))}</button> ` : '';
  const tail = required ? t('labels.model.cannotEmpty') : t('labels.model.tail', esc(name), entry?.configured ? esc(entry.configured) : '');
  return `<p class="hint" data-model-help>${chip}${t('labels.model.help', esc(name), tail)}</p>`;
}
