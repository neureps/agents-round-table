// 공급자 이름과 실행 파일 이름, 읽기 전용 역할을 맡을 수 있는지(순환 import를 피하려고 index.js 밖에 둔다).
// 공급자 CLI 실행 파일 이름: 대부분 공급자 이름과 같고 Antigravity만 다르다(agy).
import { check } from '../../core/util.js';
import { m } from '../../../public/i18n/index.js';
export const cliCommand = provider => (provider === 'antigravity' ? 'agy' : provider);
// 읽기 전용 역할(총괄·리뷰·대화 전용)과 읽기 전용 전달을 맡을 수 있는 공급자인가. Antigravity는 아직 아니다(헤드리스에서 파일 쓰기·명령·웹 도구를 모두 막는 방법이 없다).
export const canTakeReadOnlyRoles = provider => provider !== 'antigravity';
// 새로 고르거나 만들 수 없는 공급자(2026-11-23 사용자 결정: Gemini는 CLI를 지원하지 않고 Antigravity를 통해 쓴다). 코드 경로·시험·이미 있는 세션과 옛 백업의 provider:'gemini' 읽기는 그대로다.
// 숨기는 것은 공급자 선택지뿐이다: Gemini 계열 모델은 Antigravity의 모델 목록에 그대로 보인다(모델 ID를 이름으로 거르지 않는다).
export const HIDDEN_PROVIDERS = Object.freeze(['gemini']);
export const isSelectableProvider = provider => !HIDDEN_PROVIDERS.includes(provider);
// Antigravity는 실험 기능이며 기본으로 꺼 둔다(2026-11-26 사용자 결정: 외부 도구에서 쓴 계정을 Google이 정지한 사례). local.env의 ROUNDTABLE_ENABLE_ANTIGRAVITY=1일 때만 켠다.
export const antigravityEnabled = (env = process.env) => env.ROUNDTABLE_ENABLE_ANTIGRAVITY === '1';
export const providerOff = provider => provider === 'antigravity' && !antigravityEnabled();
export const PROVIDER_OFF_MSG = m('srvagents.antigravity.off');
export const PROVIDER_OFF_REASON = String(PROVIDER_OFF_MSG);
export const requireProviderOn = provider => check(!providerOff(provider), PROVIDER_OFF_MSG, 409);
