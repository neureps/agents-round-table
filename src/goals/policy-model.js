// 정책 모델 한 곳(구조 개선 7번, 최소 범위): 프로젝트 정책(`autonomyPolicy`)과 접수 값에서 「폴더·읽기 제외·셸·네트워크」를 한 번에 정규화한다.
// 이 단계에서는 Codex 권한 프로필(`codex-permissions.js permissionsInput`)만 이 결과에서 파생한다. 다른 소비자(`needsGap`·판정기·문구·Claude 허용 목록)는 아직 옛 곳을 읽는다(docs/STRUCTURE-2026-11-25.md 7번 (3)~(5)).
// 규칙은 옛 `permissionsInput`을 그대로 옮긴 것이다: 정책 필드가 배열이 아니면 읽기 제외는 접수 값, 쓰기 폴더는 빈 목록.
// 알려진 소비자별 차이(합치지 않음): `quiet/needs.js`는 정책이 없으면 접수의 읽기 폴더(`intake.readFolders`)를 쓰지만 Codex 프로필은 정책의 `readFolders`만 본다.
const unique = list => [...new Set(list)];
const absolute = value => typeof value === 'string' && value.startsWith('/');

export function compilePolicy(project, { cwd } = {}) {
  const policy = project?.autonomyPolicy || {}, shell = policy.shell || {};
  // 읽기 폴더: 프로젝트에 자율 정책이 있으면 그 정책의 것만, 정책이 없으면 접수에서 정한 읽기 폴더(needsGap과 같은 규칙, 7번에서 맞춤).
  const source = project?.autonomyPolicy ? policy.readFolders : project?.intake?.readFolders;
  const readFolders = Array.isArray(source) ? source : [];
  const writeFolders = Array.isArray(policy.writeFolders) ? policy.writeFolders : [];
  const readExclude = Array.isArray(policy.readExclude) ? policy.readExclude : project?.intake?.readExclude || [];
  const work = [cwd, project?.intake?.folder, policy.folder].filter(absolute);
  return {
    roots: { work: unique(work), read: readFolders, write: writeFolders },
    workFolder: project?.intake?.folder || policy.folder || '',      // 「작업 폴더」 하나(접수 폴더가 먼저, 없으면 정책 폴더): 폴더 안은 이미 읽고 쓸 수 있는 곳
    safeCommands: unique([...(policy.tools?.safeCommands || []), ...(policy.tools?.testCommands || [])]), allowedCommands: Array.isArray(policy.allowedCommands) ? policy.allowedCommands : [],
    readExclude,
    shell: { workFolder: shell.workFolder === true, network: shell.network === true, localServer: shell.localServer === true },
    // 샌드박스가 열 수 있는 모든 폴더(절대 경로만, 중복 제거): 작업·읽기·쓰기 순.
    allRoots: unique([cwd, project?.intake?.folder, policy.folder, ...readFolders, ...writeFolders].filter(absolute)),
    // 셸 네트워크: 작업 폴더 셸과 함께 켠 network 또는 localServer 스위치(Codex는 둘 다 network_access로 연다).
    networkWanted: shell.workFolder === true && (shell.network === true || shell.localServer === true)
  };
}
