// 화면에 쓰는 이름 표 한 벌: 공급자 이름과 역할 이름. 파일마다 보이는 글자는 그대로다(다른 글자는 따로 둔 표로 구분한다).
import { t } from '../i18n/index.js';
// 읽기 전용 역할(총괄·리뷰)을 아직 맡을 수 없는 공급자(서버의 canTakeReadOnlyRoles와 같다). 선택지는 보이되 고를 수 없고 이유를 짧게 적는다.
export const READ_ONLY_UNSUPPORTED_PROVIDERS = Object.freeze(['antigravity']);
export const readOnlyNote = () => t('labels.readOnly');
export const readOnlyUnsupported = provider => READ_ONLY_UNSUPPORTED_PROVIDERS.includes(provider);
// 실행 전에 막을 수 없고 사후 감지만 되는 공급자(서버의 연결 능력 값 중 사전 승인 없음과 같다).
export const postOnlyNote = () => t('labels.postOnly');
export const isPostOnlyProvider = provider => provider === 'antigravity';
// 새로 고를 수 있는 공급자 이름(Gemini는 숨겼다: CLI를 지원하지 않고 Antigravity로 쓴다). 이미 그 공급자인 에이전트·역할은 이름 표(PROVIDER_NAMES)로 계속 보인다.
export const HIDDEN_PROVIDERS = Object.freeze(['gemini']);
export const selectableProviderNames = (names, current = null) => Object.entries(names).filter(([id]) => !HIDDEN_PROVIDERS.includes(id) || id === current);
// 이름 표: 값은 읽을 때 화면 언어로 만든다.
const names = keys => Object.freeze(Object.defineProperties({}, Object.fromEntries(Object.entries(keys).map(([id, key]) => [id, { enumerable: true, get: () => t(key) }]))));
export const PROVIDER_NAMES = Object.freeze({ claude: 'Claude', codex: 'Codex', gemini: 'Gemini', antigravity: 'Antigravity' });
// 에이전트 이름·좌석에 쓰는 역할 이름.
export const ROLE_NAMES = names({ coordinator: 'labels.role.coordinator', actor: 'labels.role.actor', reviewer: 'labels.role.reviewer' });
// 에이전트 목록·상세에서 쓰는 역할 이름(직접 지정 포함).
export const SESSION_ROLE_NAMES = names({ actor: 'labels.role.actor', reviewer: 'labels.role.reviewer', coordinator: 'labels.role.coordinator', custom: 'labels.role.custom' });
// 프로젝트 대화의 대상 이름(실행 역할의 키가 worker다).
export const CHAT_ROLE_NAMES = names({ coordinator: 'labels.role.coordinator', worker: 'labels.role.worker', reviewer: 'labels.role.reviewer' });
// 접수 총괄 선택 화면의 역할 이름: 에이전트 화면과 같은 표를 쓴다(전에는 「검토」「사용자 지정」으로 달랐다, D24).
export const INTAKE_ROLE_NAMES = SESSION_ROLE_NAMES;
// 에이전트 상태 이름 한 벌: 상태 배지, 에이전트 목록, 접수 총괄 선택이 같은 말을 쓴다(전에는 세 가지였다, D24).
export const AGENT_STATE_NAMES = names({ prepared: 'labels.state.prepared', idle: 'labels.state.idle', working: 'labels.state.working', disconnected: 'labels.state.disconnected', unknown: 'labels.state.unknown', approval_required: 'labels.state.approval_required', terminal: 'labels.state.terminal' });
// 필요한 접근·허용한 접근의 종류 이름(계획 카드·방해금지 기록·자율 정책 화면이 같이 쓴다). 표에 없는 종류는 내부 코드를 보이지 않고 기본 문구로 적는다.
export const ACCESS_KIND_NAMES = names({ readFolder: 'labels.access.readFolder', writeFolder: 'labels.access.writeFolder', safeCommand: 'labels.access.safeCommand', allowedCommand: 'labels.access.allowedCommand', shell: 'labels.access.shell', network: 'labels.access.network', modelCopy: 'labels.access.modelCopy', ssh: 'labels.access.ssh', command: 'labels.access.command' });
export const accessKindName = kind => (Object.hasOwn(ACCESS_KIND_NAMES, kind) ? ACCESS_KIND_NAMES[kind] : t('labels.access.other'));
// Antigravity는 실험 기능이며 기본으로 꺼져 있다(서버 상태의 disabledProviders가 정한다). 선택지는 보이되 고를 수 없고 이유를 적는다. 켜도 「실험 기능」 표시는 남는다.
export const offProviderReason = () => t('labels.offReason');
let disabledProviders = new Set(['antigravity']);
export const setDisabledProviders = list => { disabledProviders = new Set(Array.isArray(list) ? list : ['antigravity']); };
export const providerDisabled = id => disabledProviders.has(id);
export const providerNote = id => (id !== 'antigravity' ? '' : providerDisabled(id) ? t('labels.experimentalOff') : t('labels.experimental'));
export const offReasonHint = ids => (ids.some(providerDisabled) ? `<p class="hint">Antigravity: ${offProviderReason()}</p>` : '');
// 공급자 약관 안내(에이전트를 고르는 곳에 한 번).
export const termsNotice = () => t('labels.terms');
