// 비밀 폴더·비밀 파일 이름 규칙 한 벌(D12·D42, 사용자 결정 2026-11-22: 넓은 쪽으로 하나로 합친다).
//   · isSecretName(name, { templates }) : 반드시 멈출 일 판정·경로 첨부·「작업 폴더로 옮기기」가 모두 쓰는 파일 이름 규칙(예전 세 규칙의 합).
//     templates: true이면 .example/.sample/.template 끝 이름은 비밀이 아니다(반드시 멈출 일 판정이 읽기에 쓴다). 첨부·옮기기는 템플릿도 막는다.
//   · SENSITIVE_DIRS·ANY_DEPTH_DIRS·GIT_SECRET_FILES : 비밀 위치(홈 기준 폴더, core/sensitive-paths.js가 경로 검사에 쓰고 반드시 멈출 일 판정도 같은 폴더를 본다).
//   · READ_OK_DIRS : 이 폴더 아래를 「읽기만」 하는 명령은 반드시 멈출 일이 아니다(.codex·.claude). 쓰기·삭제·이동·외부 전송은 멈춘다.

// ---------- 홈의 자격 파일, 이름 규칙의 한 부분(경로 끝의 .env·credentials·id_*·.pem·.key·.p12·.pfx) ----------
export const SECRET_HOME_FILES = ['.netrc', '.npmrc', '.git-credentials', '.pypirc'];
const HARD_STOP_SECRET_NAME = /(^|\/)(\.env(\.[^/]*)?|credentials(\.json)?|\.git-credentials|id_(rsa|ed25519|ecdsa)[^/]*|[^/]+\.(pem|key|p12|pfx))$/i;
const TEMPLATE_NAME = /\.(example|sample|template)$/i;
export const READ_OK_DIRS = Object.freeze(['.codex', '.claude']);

// ---------- 첨부·옮기기가 막는 위치 ----------
export const SENSITIVE_DIRS = Object.freeze(['.ssh', '.aws', '.gnupg', '.kube', '.docker', '.config/gcloud', '.config/gh', '.config/agent-roundtable', '.config/op', '.azure', '.netrc.d', '.codex', '.claude', '.gemini', '.cloudflared', '.openai', '.anthropic',
  '.npm', '.pypi', '.cargo/credentials.toml', 'Library/Keychains', 'Library/Application Support/Google/Chrome', 'Library/Application Support/AgentRoundtable']);
// 어느 깊이에 있어도 자격 정보가 들어 있는 폴더(프로젝트 폴더 안쪽 포함). 나머지 SENSITIVE_DIRS는 홈 기준이다(프로젝트 안의 .claude·.codex-attachments 등은 정상).
export const ANY_DEPTH_DIRS = Object.freeze(['.ssh', '.aws', '.gnupg', '.kube', '.azure']);
export const GIT_SECRET_FILES = new Set(['config', 'credentials']);

// ---------- 첨부 파일 이름 ----------
// 비밀 이름: 단어 경계로 본다(tokenizer.md 같은 정상 이름은 통과). 확장자 앞의 점도 경계다.
const ATTACH_STRONG_WORDS = '(credentials?|creds?|secrets?|tokens?|keychain|wallet|mnemonic|service[-_]?accounts?|kubeconfig|passwords?|private[-_]?keys?)';      // passwd-policy.md 같은 문서 이름은 막지 않는다
// auth·key·cert·cookie 같은 흔한 낱말은 이름만으로는 막지 않는다(src/auth.ts, useAuth.ts, docs/keys.md는 정상 파일): 자격 파일 확장자이거나 api-key·auth-token·client_cert 같은 조합일 때만 막는다.
const ATTACH_WEAK_WORDS = '(oauth|auth|keys?|certs?|certificates?|cookies?)';
const ATTACH_CRED_EXT = /\.(json|env|pem|key|p12|pfx|crt|cer|jks|keystore|ya?ml|toml|ini|cfg|conf|txt)$/i;
const ATTACH_SECRET_NAME = new RegExp(`^(id_|\\.env|\\.netrc|\\.npmrc|\\.pypirc)|(^|[-_. ])${ATTACH_STRONG_WORDS}([-_. ]|$)`, 'i');
const ATTACH_WEAK_COMBO = new RegExp(`(^|[-_. ])(api|private|secret|access|ssh|client|signing|auth|oauth|service|session)[-_. ]?${ATTACH_WEAK_WORDS}([-_. ]|$)|(^|[-_. ])oauth([-_. ]|$)`, 'i');
const ATTACH_WEAK_ALONE = new RegExp(`(^|[-_. ])${ATTACH_WEAK_WORDS}([-_. ]|$)`, 'i');
const attachSecretFileName = name => ATTACH_SECRET_NAME.test(name) || ATTACH_WEAK_COMBO.test(name) || (ATTACH_WEAK_ALONE.test(name) && ATTACH_CRED_EXT.test(name));

// ---------- 옮기기 파일 이름 ----------
const OUTSIDE_SECRET_FILE = /^(id_|\.env|\.netrc|\.npmrc|\.pypirc)|(^|[-_. ])(credentials?|secrets?|tokens?|service[-_]?accounts?|kubeconfig|passwords?|private[-_]?keys?)([-_. ]|$)|\.(pem|key|p12|pfx|keystore)$/i;

// ---------- 한 벌 ----------
export const isSecretName = (name, { templates = false } = {}) => {
  const value = String(name ?? '');
  if (templates && TEMPLATE_NAME.test(value)) return false;
  return HARD_STOP_SECRET_NAME.test(value) || attachSecretFileName(value) || OUTSIDE_SECRET_FILE.test(value);
};
