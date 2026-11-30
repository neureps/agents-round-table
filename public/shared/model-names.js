// 모델 이름 함수(서버와 화면이 함께 쓴다): 정확한 ID는 내부 값으로만 두고 사람이 읽는 이름을 만든다.
// Claude: claude-opus-5-5 → Opus 5.5, 별칭 opus → Opus (최신). Codex: CLI의 display_name을 정리(GPT-6-Astra → GPT 6 Astra), 없으면 ID에서 같은 규칙으로 만든다. Gemini도 같은 원칙이다.
import { t } from '../i18n/index.js';
export const CLAUDE_FAMILIES = Object.freeze({ fable: 'Fable', opus: 'Opus', sonnet: 'Sonnet', haiku: 'Haiku' });
export const isClaudeAlias = id => Object.hasOwn(CLAUDE_FAMILIES, String(id));
const CLAUDE_ID = /^claude-(fable|opus|sonnet|haiku)-(\d{1,2})(?:-(\d{1,2}))?(?:-\d{8})?(?:-fast)?$/;
const word = token => (/^\d/.test(token) ? token : /^(gpt|glm|llm|ai)$/i.test(token) ? token.toUpperCase() : token.charAt(0).toUpperCase() + token.slice(1));
const fromId = id => String(id).split(/[-_]/).filter(Boolean).map(word).join(' ');
// 설명 꼬리(「(정확한 ID)」·「(별칭 …)」)와 하이픈 이음을 정리한다.
const tidy = text => String(text).replace(/\s*\((?:정확한 ID|별칭[^)]*)\)\s*$/u, '').replace(/^Claude\s+/, '').replace(/(?<=\S)-(?=\S)/g, ' ').replace(/\s+/g, ' ').trim();
export function modelDisplayName(provider, id, displayName = '') {
  const value = String(id ?? '');
  if (!value) return '';
  if (provider === 'claude' || /^claude-/.test(value) || isClaudeAlias(value)) {
    if (isClaudeAlias(value)) return t('labels.model.latest', CLAUDE_FAMILIES[value]);
    const m = CLAUDE_ID.exec(value);
    if (m) return `${CLAUDE_FAMILIES[m[1]]} ${m[2]}${m[3] !== undefined ? `.${m[3]}` : ''}`;
  }
  const given = displayName && displayName !== value ? tidy(displayName) : '';
  return given || fromId(value);
}
// 계열별 최신 정확한 ID(고정 목록, 확인 날짜 2026-11-21). 설치된 CLI에서 더 새 ID를 읽으면 그것이 우선한다(claude-models.js). 서버와 화면이 같은 함수를 쓴다.
export const CLAUDE_FIXED_IDS = Object.freeze({ fable: 'claude-fable-5-2', opus: 'claude-opus-5-5', sonnet: 'claude-sonnet-5-5', haiku: 'claude-haiku-5-5' });
// 기본값은 계열(opus 등)로 정하고, 그 계열의 최신 정확한 ID로 바꿔서 쓴다(ids: CLI에서 읽은 계열별 최신 ID, 없으면 고정 목록). 계열이 아닌 값은 그대로 돌려준다.
export const resolveClaudeFamily = (model, ids = null) => (isClaudeAlias(model) ? (ids?.[model] || CLAUDE_FIXED_IDS[model]) : model);
// 목록에서 빼는 별칭 항목과 이름 정렬에 쓰는 계열 순서.
export const CLAUDE_FAMILY_ORDER = Object.freeze(Object.keys(CLAUDE_FAMILIES));
