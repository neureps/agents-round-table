// 프로젝트의 역할 구성(project.roles): 접수 setup에서 작업 방식(혼자 / 실행 + 리뷰 / 총괄 + 실행 + 리뷰)과 그에 따른 실행·리뷰의 공급자·모델을 **한 번** 정한다.
// 이후 이 프로젝트의 모든 목표(첫 목표 후보·사양대로 첫 목표·새 목표 기본값)는 이 값을 그대로 쓰고 시작할 때 필요한 세션을 자동으로 만든다(접수 총괄 세션은 다시 쓴다).
// 바꾸려면 「역할 바꾸기」다. 순수 규칙: 입력 검사와 기본값 채움(실행=총괄과 같은 공급자의 실행 모델, 리뷰=다른 공급자, 설치·로그인된 것만).
import { Fault, check } from '../core/util.js';
import { modelChoice, modelDefaults } from '../agents/models.js';
import { PROVIDERS } from '../agents/detect.js';
import { canTakeReadOnlyRoles, requireProviderOn } from '../agents/providers/index.js';
import { READ_ONLY_UNSUPPORTED } from '../agents/providers/antigravity.js';
import { PRESET_LABELS, QUICK_PRESETS, reviewerProviderDefault } from './presets.js';
import { m } from '../../public/i18n/index.js';

export const ROLE_PRESETS = QUICK_PRESETS;
export const roleLabel = preset => PRESET_LABELS[preset];

// 한 역할의 공급자·모델·추론 강도를 정한다. 입력(선택)이 없으면 용도별 기본값. usable에 없는 공급자는 이유와 함께 거절한다.
function pick(input, { fallbackProvider, purpose, usable, label }) {
  const given = input === undefined ? {} : input;
  check(given && typeof given === 'object' && !Array.isArray(given) && Object.keys(given).every(k => ['provider', 'model', 'effort'].includes(k)),
    m('srverrors.roles.format', label));
  const provider = given.provider ?? fallbackProvider;
  check(Object.hasOwn(PROVIDERS, provider), m('srverrors.roles.agent', label));
  requireProviderOn(provider);
  if (!usable.includes(provider)) {
    throw new Fault(m('srverrors.roles.notReady', label, PROVIDERS[provider].label), 409);
  }
  check(purpose !== 'reviewer' || canTakeReadOnlyRoles(provider), READ_ONLY_UNSUPPORTED, 409);      // 리뷰는 읽기 전용이다: 화면이 막은 것을 접수 서버도 막는다(첫 목표에서 늦게 터지지 않게)
  const base = modelDefaults(provider, purpose);
  const chosen = modelChoice(provider, { model: given.model === undefined ? base.model : given.model, effort: given.effort === undefined ? base.effort
    : given.effort });
  return { provider, model: chosen.model ?? null, effort: chosen.effort ?? null };
}

// input: { workMode, worker?, reviewer? }, lead: { provider, model, effort }(setup에서 고른 총괄).
// 반환: { preset, lead, worker?, reviewer? }. solo는 총괄 세션 하나가 실행까지 한다(실행·리뷰 없음), review는 총괄 세션이 실행하고 리뷰가 읽는다,
// lead는 총괄 + 새 실행 + 리뷰다.
export function resolveProjectRoles(input, { lead, usableProviders = [], recentProviders = [] } = {}) {
  check(input && typeof input === 'object' && !Array.isArray(input), m('srverrors.roles.mode'));
  check(Object.keys(input).every(k => ['workMode', 'worker', 'reviewer'].includes(k)), m('srverrors.roles.keys'));
  check(ROLE_PRESETS.includes(input.workMode), m('srverrors.roles.modeList'));
  const preset = input.workMode, out = { preset, lead: { provider: lead.provider, model: lead.model ?? null, effort: lead.effort ?? null } };
  if (preset === 'solo') {
    check(input.worker === undefined && input.reviewer === undefined, m('srverrors.roles.solo'));
    return out;
  }
  if (preset === 'pair') {
    check(input.reviewer === undefined, m('srverrors.roles.pairReview'));
    out.worker = pick(input.worker, { fallbackProvider: lead.provider, purpose: 'actor', usable: usableProviders, label: m('labels.role.worker') });
    return out;
  }
  if (preset === 'lead') out.worker = pick(input.worker, { fallbackProvider: lead.provider, purpose: 'actor', usable: usableProviders, label: m('labels.role.worker') });
  else check(input.worker === undefined, m('srverrors.roles.reviewNoWorker'));
  const reviewerDefault = reviewerProviderDefault(lead.provider, usableProviders.filter(canTakeReadOnlyRoles), recentProviders);
  check(input.reviewer?.provider || reviewerDefault, m('srverrors.preset.noReviewer'), 409);
  out.reviewer = pick(input.reviewer, { fallbackProvider: reviewerDefault, purpose: 'reviewer', usable: usableProviders, label: m('labels.role.reviewer') });
  return out;
}

// 화면이 setup 카드에 채울 기본값(서버 규칙과 같은 모양). 화면은 이 함수를 쓰지 않고 같은 규칙을 자체 구현하므로 시험이 둘을 맞춰 본다.
export function roleDefaults(workMode, { lead, usableProviders = [], recentProviders = [] }) {
  if (!ROLE_PRESETS.includes(workMode) || workMode === 'solo') return {};
  const out = {}, reviewerProvider = reviewerProviderDefault(lead.provider, usableProviders, recentProviders);
  if (workMode === 'pair') return { worker: { provider: lead.provider, ...modelDefaults(lead.provider, 'actor') } };
  if (workMode === 'lead') out.worker = { provider: lead.provider, ...modelDefaults(lead.provider, 'actor') };
  if (reviewerProvider) out.reviewer = { provider: reviewerProvider, ...modelDefaults(reviewerProvider, 'reviewer') };
  return out;
}
