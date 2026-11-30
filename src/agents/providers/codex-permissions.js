// Codex 권한 프로필: 프로젝트 정책의 읽기 제외 경로·추가 쓰기 폴더·네트워크 스위치를 Codex 샌드박스(seatbelt)가 실제로 강제하게 한다.
// 실측(codex-cli 0.171.0, 2026-11-25): `default_permissions="<id>"` + `permissions.<id>.extends=":workspace"|":read-only"` + `permissions.<id>.filesystem={"<경로>"="deny"|"write"}` +
// `permissions.<id>.network.enabled=true`. deny한 경로는 cat·python·cp·find·ls·심볼릭 링크 모두 「Operation not permitted」이고, 글롭은 deny만 가능하며
// 폴더 안 전부를 막으려면 `경로`와 `경로/**`를 함께 적어야 한다. 관리(app-server) 세션은 thread config에 같은 설정을 중첩 형태로 보내고 sandbox 인자는 보내지 않아야 프로필이 켜진다
// (응답 activePermissionProfile로 확인). 이미 열려 있는 스레드는 resume이 설정을 바꾸지 못하므로 thread/unsubscribe 뒤 다시 resume해야 한다.
import { createHash } from 'node:crypto';
import { realpathSync, statSync } from 'node:fs';
import path from 'node:path';
import { compilePolicy } from '../../goals/policy-model.js';

const real = value => { try { return realpathSync(value); } catch { return path.resolve(value); } };
const unique = list => [...new Set(list)];

// 정책 글롭(readExclude): 절대 경로로 시작하면 그대로, 아니면 「어느 폴더 아래든」 맞는 뜻이라 각 루트 아래 `**/`를 붙인다. 매번 `K`와 `K/**`를 함께 낸다.
export function denyKeys(readExclude, roots) {
  const keys = [];
  const bases = unique(roots.flatMap(r => [r, real(r)]).filter(Boolean));
  for (const given of Array.isArray(readExclude) ? readExclude : []) {
    const glob = String(given ?? '').trim().replace(/\/+$/, '');
    if (!glob) continue;
    const full = glob.startsWith('/') ? [glob] : bases.map(root => `${root}/**/${glob}`);
    for (const key of full) { keys.push(key); if (!key.endsWith('/**')) keys.push(`${key}/**`); }
  }
  return unique(keys);
}

// 입력: { readExclude, writeFolders, network, roots(작업·읽기·쓰기 폴더), mode }. 아무 제한도 없으면 null(기존 sandbox 인자 방식 그대로).
export function codexPermissions({ readExclude = [], writeFolders = [], network = false, roots = [], mode = 'workspace-write' } = {}) {
  const deny = denyKeys(readExclude, roots), writes = mode === 'read-only' ? [] : unique((writeFolders || []).flatMap(f => [f, real(f)]).filter(f => typeof f === 'string' && f.startsWith('/')));
  const net = network === true && mode !== 'read-only';
  if (!deny.length && !writes.length && !net) return null;
  const filesystem = {};
  for (const key of writes) filesystem[key] = 'write';
  for (const key of deny) filesystem[key] = 'deny';      // deny가 write보다 앞선다(같은 경로면)
  const extendsFrom = mode === 'read-only' ? ':read-only' : ':workspace';
  return { id: profileId(extendsFrom, filesystem, net), extends: extendsFrom, filesystem, network: net };
}
const profileId = (extendsFrom, filesystem, net) => `rt-${createHash('sha256').update(JSON.stringify({ extendsFrom, filesystem, net })).digest('hex').slice(0, 10)}`;      // 내용이 같으면 같은 id: 열려 있는 스레드의 프로필이 맞는지 id로 확인한다
// 접근 카드로 네트워크를 허용했는데 정책 스위치는 꺼져 있는 경우(결함 81): 권한 프로필 방식에서는 sandbox_workspace_write.network_access가 무시되므로 프로필에 네트워크를 넣는다(실측: 프로필 없이 카드 인자만 보내면 호스트를 찾지 못한다).
export function withNetwork(perms) {
  if (!perms || perms.network || perms.extends === ':read-only') return perms;
  return { ...perms, network: true, id: profileId(perms.extends, perms.filesystem, true) };
}

const toml = value => JSON.stringify(value);
// codex exec -c 인자. sandbox_mode·-s는 같이 보내지 않는다(보내면 프로필이 무시된다).
export function codexExecArgs(perms) {
  if (!perms) return [];
  const table = `{${Object.entries(perms.filesystem).map(([key, access]) => `${toml(key)}=${toml(access)}`).join(',')}}`;
  return ['-c', `default_permissions=${toml(perms.id)}`, '-c', `permissions.${perms.id}.extends=${toml(perms.extends)}`, '-c', `permissions.${perms.id}.filesystem=${table}`,
    ...(perms.network ? ['-c', `permissions.${perms.id}.network.enabled=true`] : [])];
}

// app-server thread config(중첩 형태).
export function codexThreadConfig(perms) {
  if (!perms) return {};
  return { default_permissions: perms.id, permissions: { [perms.id]: { extends: perms.extends, filesystem: perms.filesystem, ...(perms.network ? { network: { enabled: true } } : {}) } } };
}

// 결함 73: Codex workspace-write는 작업 폴더 안의 .git을 읽기 전용으로 둔다(실측: `git add`가 「index.lock을 만들 수 없습니다: Operation not permitted」).
// 「작업 폴더 셸」이 켜진 정책은 Claude에서 git add·commit이 되는 것과 같은 뜻이므로, 쓰기 전달(읽기 전용 세션 제외)에는 작업 폴더의 .git을 쓰기로 연다(`<폴더>/.git`="write"로 실측 확인).
function gitDirs(compiled, mode) {
  if (mode === 'read-only' || compiled.shell?.workFolder !== true) return [];
  return compiled.roots.work.map(root => path.join(root, '.git')).filter(dir => { try { return statSync(dir).isDirectory(); } catch { return false; } });
}

// 정책에서 이 전달에 쓸 입력을 만든다(프로젝트 정책이 없으면 접수에서 정한 읽기 제외만).
export function permissionsInput(project, session) {
  const compiled = compilePolicy(project, { cwd: session?.cwd });      // 정책 해석은 policy-model.js 한 곳(7번)
  const mode = session?.mode === 'read-only' ? 'read-only' : 'workspace-write';
  return { readExclude: compiled.readExclude, writeFolders: [...compiled.roots.write, ...gitDirs(compiled, mode)], network: compiled.networkWanted, roots: compiled.allRoots, mode };
}
