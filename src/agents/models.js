// 공급자별 모델·추론 강도 카탈로그(WO-10). 정적 목록이며 "직접 입력"은 언제나 허용한다.
// 카탈로그에 없는 값은 공급자 CLI가 거절하면 그 오류가 연결 테스트에 드러난다.
// Codex의 모델 ID·추론 강도 값은 사용자가 확인해 채웠다(WO-10 Q1 해결). 목록이 비어 있는 공급자(Gemini)만 직접 입력과 설정 칩을 쓴다.
// 앱 연결 세션(Claude 앱·Codex 데스크톱)은 라운드테이블이 모델을 정하지 못하므로 저장하지 않는다("앱에서 정함").
import { check } from '../core/util.js';
import { configuredModel } from './configured-model.js';
import { resolveClaudeFamily } from '../../public/shared/model-names.js';
import { m } from '../../public/i18n/index.js';
// 설치된 Claude CLI에서 읽은 계열별 최신 ID(claude-models.js가 갱신한다). 없으면 고정 목록.
let latestClaudeIds = null;
export const setLatestClaudeIds = ids => { latestClaudeIds = ids && typeof ids === 'object' ? { ...ids } : null; };

export const EFFORTS = Object.freeze(['low', 'medium', 'high', 'xhigh', 'max']);
// 역할 기본값의 키: lead(총괄) / reviewer(리뷰) / actor(실행). 세션 role과의 대응은 purposeOf()가 정한다.
export const PURPOSES = Object.freeze(['lead', 'reviewer', 'actor']);
export const CATALOG = Object.freeze({
  // Claude 정확한 ID: https://platform.claude.com/docs/en/models/opus-5-5/whats-new-opus-5-5
  claude: {
    // 고정 목록(대체용). 확인 날짜 2026-11-21, 출처: Anthropic 모델 문서·Claude Code 2.1.330. 설치된 CLI에서 읽은 최신 ID는 claude-models.js가 덮어쓴다. 별칭(fable·opus·sonnet·haiku, 항상 최신)은 목록에서 빼고 저장된 값·직접 입력으로만 받는다. 기본값은 계열의 최신 정확한 ID이고, 설치된 CLI에서 읽은 최신 ID로 화면 카탈로그에서 바뀐다.
    models: [{ id: 'claude-fable-5-2', label: 'Fable 5.2' }, { id: 'claude-opus-5-5', label: 'Opus 5.5' }, { id: 'claude-sonnet-5-5', label: 'Sonnet 5.5' }, { id: 'claude-haiku-5-5', label: 'Haiku 5.5' }],
    efforts: EFFORTS,
    defaults: { lead: { model: 'opus', effort: 'high' }, reviewer: { model: 'fable', effort: 'medium' }, actor: { model: 'sonnet', effort: 'medium' } }      // 기본값은 계열로 정하고 modelDefaults()가 그 계열의 CLI 최신 ID(없으면 고정 목록)로 바꿔 내준다
  },
  // 사용자가 2026-10-20 Codex CLI의 /model 출력으로 확인한 목록이다(추측 아님): 현재 세대 astra·sol·luna와 이전 세대 5.6 sol·terra·luna.
  // 추론 강도는 앱 표시(High/Medium)에 맞춰 기존 `-c model_reasoning_effort` 값 low/medium/high를 쓴다. 기본값은 사용자 희망: 총괄 sol, 실행 luna, 리뷰 astra.
  codex: {
    models: [{ id: 'gpt-6.1-sol', label: 'GPT-6.1 Sol' }, { id: 'gpt-6.1-terra', label: 'GPT-6.1 Terra' }, { id: 'gpt-6-astra', label: 'GPT-6 Astra' }, { id: 'gpt-6-sol', label: 'GPT-6 Sol' }, { id: 'gpt-6-luna', label: 'GPT-6 Luna' },
      { id: 'gpt-5.6-sol', label: 'GPT-5.6 Sol' }, { id: 'gpt-5.6-terra', label: 'GPT-5.6 Terra' }, { id: 'gpt-5.6-luna', label: 'GPT-5.6 Luna' }],
    efforts: ['low', 'medium', 'high'],
    defaults: { lead: { model: 'gpt-6-sol', effort: 'high' }, reviewer: { model: 'gpt-6-astra', effort: 'high' }, actor: { model: 'gpt-6-luna',
      effort: 'medium' } }
  },
  // Antigravity(agy): `agy models`가 주는 목록 전체(2026-11-23 실측 27개, 회사·이름과 상관없이 거르지 않는다 — Gemini 4 계열·3.8 Flash·오케스트레이터·Claude·GPT-OSS 모두 이 공급자의 모델이다). 모델 ID 끝의 -low/-medium/-high/-xhigh가 추론 강도라 추론 강도 칸은 없다.
  // 기본값은 사용자 결정(2026-11-23): 총괄 gemini-4-neon-medium, 리뷰 gemini-4-carbon-medium, 실행 gemini-4-hydrogen-medium. 지금은 실행 역할에만 쓰인다.
  antigravity: {
    models: [{ id: 'gemini-4-neon-high', label: 'Gemini 4 Neon (High)' }, { id: 'gemini-4-neon-xhigh', label: 'Gemini 4 Neon (XHigh)' }, { id: 'gemini-4-neon-medium', label: 'Gemini 4 Neon (Medium)' }, { id: 'gemini-4-neon-low', label: 'Gemini 4 Neon (Low)' }, { id: 'gemini-4-carbon-medium', label: 'Gemini 4 Carbon (Medium)' }, { id: 'gemini-4-carbon-high', label: 'Gemini 4 Carbon (High)' }, { id: 'gemini-4-carbon-low', label: 'Gemini 4 Carbon (Low)' }, { id: 'gemini-4-argon-medium', label: 'Gemini 4 Argon (Medium)' }, { id: 'gemini-4-argon-high', label: 'Gemini 4 Argon (High)' }, { id: 'gemini-4-argon-low', label: 'Gemini 4 Argon (Low)' }, { id: 'gemini-4-hydrogen-high', label: 'Gemini 4 Hydrogen (High)' }, { id: 'gemini-4-hydrogen-xhigh', label: 'Gemini 4 Hydrogen (XHigh)' }, { id: 'gemini-4-hydrogen-medium', label: 'Gemini 4 Hydrogen (Medium)' }, { id: 'gemini-4-hydrogen-low', label: 'Gemini 4 Hydrogen (Low)' }, { id: 'gemini-pro-orchestrator-neon', label: 'Orchestrator (Neon)' }, { id: 'gemini-pro-orchestrator', label: 'Orchestrator (Carbon)' }, { id: 'gemini-pro-orchestrator-argon', label: 'Orchestrator (Argon)' }, { id: 'gemini-3.8-flash-high', label: 'Gemini 3.8 Flash (High)' }, { id: 'gemini-3.8-flash-medium', label: 'Gemini 3.8 Flash (Medium)' }, { id: 'gemini-3.8-flash-low', label: 'Gemini 3.8 Flash (Low)' }, { id: 'claude-opus-5-5-low', label: 'Claude Opus 5.5 (Low)' }, { id: 'claude-opus-5-5-medium', label: 'Claude Opus 5.5 (Medium)' }, { id: 'claude-opus-5-5-high', label: 'Claude Opus 5.5 (High)' }, { id: 'claude-sonnet-5-5-low', label: 'Claude Sonnet 5.5 (Low)' }, { id: 'claude-sonnet-5-5-medium', label: 'Claude Sonnet 5.5 (Medium)' }, { id: 'claude-sonnet-5-5-high', label: 'Claude Sonnet 5.5 (High)' }, { id: 'gpt-oss-120b-medium', label: 'GPT-OSS 120B (Medium)' }],
    efforts: [], noEffort: true,
    defaults: { lead: { model: 'gemini-4-neon-medium', effort: null }, reviewer: { model: 'gemini-4-carbon-medium', effort: null }, actor: { model: 'gemini-4-hydrogen-medium', effort: null } }
  },
  gemini: { models: [], efforts: [], defaults: {}, noEffort: true }      // Gemini CLI에는 추론 강도 인자가 없다
});
const CUSTOM = /^[a-z0-9][a-z0-9._-]{0,60}$/i;

// 세션 role → 기본값 키. 총괄은 role이 actor여도 빠른 시작의 lead 선택이 purpose='lead'를 명시한다.
export function purposeOf(role, { lead = false } = {}) {
  if (lead || role === 'coordinator') return 'lead';
  return role === 'reviewer' ? 'reviewer' : 'actor';
}
// 공급자·용도의 기본 모델·추론 강도. 카탈로그에 기본값이 없으면(Codex·Gemini) {model:null, effort:null}이다.
export function modelDefaults(provider, purpose) {
  const found = CATALOG[provider]?.defaults?.[purpose];
  return { model: provider === 'claude' ? resolveClaudeFamily(found?.model ?? null, latestClaudeIds) ?? null : found?.model ?? null, effort: found?.effort ?? null };
}
// 세션에 저장할 model/effort를 정한다. 입력이 없으면 null(공급자 기본). 카탈로그 값이거나 직접 입력 형식이어야 한다.
export function modelChoice(provider, input = {}) {
  check(input !== null && typeof input === 'object' && !Array.isArray(input), m('srvagents.model.choiceShape'));
  const { model, effort } = input;
  const catalog = CATALOG[provider];
  check(catalog, m('srvagents.agent.chooseProvider'));
  const chosen = { model: null, effort: null };
  if (model !== undefined && model !== null && model !== '') {
    check(typeof model === 'string' && CUSTOM.test(model), m('srvagents.model.name'));
    chosen.model = model;
  }
  if (effort !== undefined && effort !== null && effort !== '') {
    check(!catalog.noEffort, m('srvagents.model.noEffort'));
    check(typeof effort === 'string' && (provider === 'codex' ? CUSTOM.test(effort) : catalog.efforts.length ? catalog.efforts.includes(effort) : CUSTOM.test(effort)),
      catalog.efforts.length ? m('srvagents.model.pickEffort', catalog.efforts.join('/')) : m('srvagents.model.checkEffort'));
    chosen.effort = effort;
  }
  return chosen;
}
// 화면·CLI용 목록: 공급자별 모델·추론 강도 선택지와 용도별 기본값.
// 목록이 비어 있는 공급자는 로컬 설정에서 읽은 현재 모델 이름(configured, 이름만)을 함께 준다. home: 시험용 홈 폴더.
export function modelCatalog({ home } = {}) {
  return Object.fromEntries(Object.entries(CATALOG).map(([provider, entry]) => {
    const configured = entry.models.length ? null : configuredModel(provider, home ? { home } : undefined);
    return [provider, {
      models: entry.models.map(m => ({ ...m })), efforts: [...entry.efforts],
      defaults: Object.fromEntries(PURPOSES.map(p => [p, modelDefaults(provider, p)])), ...(configured ? { configured } : {})
    }];
  }));
}
export const modelLabel = (provider, model) => CATALOG[provider]?.models.find(m => m.id === model)?.label || model;
