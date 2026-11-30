import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdtemp, mkdir, writeFile, realpath, rm, symlink } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { codexPermissions, codexExecArgs, codexThreadConfig, denyKeys, permissionsInput } from '../src/agents/providers/codex-permissions.js';
import { invocation } from '../src/agents/adapters.js';
import { Store } from '../src/core/store.js';
import { Engine } from '../src/engine.js';

// Codex 권한 프로필: 정책의 읽기 제외(항상)·추가 쓰기 폴더·네트워크 스위치를 샌드박스가 강제하게 하는 설정을 만든다.
test('deny keys: absolute globs stay, relative globs go under every root, and every key also covers its subtree', () => {
  assert.deepEqual(denyKeys(['/data/sealed-eval'], []), ['/data/sealed-eval', '/data/sealed-eval/**']);
  const keys = denyKeys(['sealed-eval*', '/abs/set/**'], ['/work']);
  assert.ok(keys.includes('/work/**/sealed-eval*') && keys.includes('/work/**/sealed-eval*/**') && keys.includes('/abs/set/**'));
  assert.equal(keys.filter(k => k === '/abs/set/**').length, 1, 'a key that already ends with /** is not doubled');
});
test('no restriction means no profile (the legacy sandbox argument stays); same content gives the same id; read-only extends :read-only and never writes or opens the network', () => {
  assert.equal(codexPermissions({ roots: ['/w'] }), null);
  const a = codexPermissions({ readExclude: ['sealed-eval*'], writeFolders: ['/out'], network: true, roots: ['/w'] }), b = codexPermissions({ readExclude: ['sealed-eval*'], writeFolders: ['/out'], network: true, roots: ['/w'] });
  assert.equal(a.id, b.id);assert.match(a.id, /^rt-[0-9a-f]{10}$/);assert.equal(a.extends, ':workspace');assert.equal(a.filesystem['/out'], 'write');assert.equal(a.filesystem['/w/**/sealed-eval*'], 'deny');assert.equal(a.network, true);
  const ro = codexPermissions({ readExclude: ['sealed-eval*'], writeFolders: ['/out'], network: true, roots: ['/w'], mode: 'read-only' });
  assert.equal(ro.extends, ':read-only');assert.equal(ro.filesystem['/out'], undefined);assert.equal(ro.network, false);assert.notEqual(ro.id, a.id);
});
test('exec arguments: with a profile there is no -s and no sandbox_mode; without one they are exactly as before; the thread config nests the same profile', () => {
  const session = { provider: 'codex', mode: 'workspace-write', cwd: '/w', authMode: 'subscription' };
  const plain = invocation(session, null).args;
  assert.ok(plain.includes('-s') && plain.includes('sandbox_mode="workspace-write"'));
  const perms = codexPermissions({ readExclude: ['/x/sealed-eval'], writeFolders: ['/out'], network: true, roots: ['/w'] });
  const args = invocation(session, null, null, { codexPermissions: perms }).args;
  assert.ok(!args.includes('-s') && !args.some(a => String(a).startsWith('sandbox_mode')), 'the legacy sandbox arguments are gone');
  assert.ok(args.includes(`default_permissions="${perms.id}"`) && args.includes(`permissions.${perms.id}.extends=":workspace"`) && args.includes(`permissions.${perms.id}.network.enabled=true`));
  assert.ok(args.some(a => a.startsWith(`permissions.${perms.id}.filesystem={`) && a.includes('"/x/sealed-eval"="deny"') && a.includes('"/out"="write"')));
  const resume = invocation({ ...session, nativeId: '11111111-1111-4111-8111-111111111111' }, null, null, { codexPermissions: perms }).args;
  assert.equal(resume[0], 'exec');assert.equal(resume[1], 'resume');assert.ok(resume.includes(`default_permissions="${perms.id}"`));
  assert.deepEqual(codexThreadConfig(perms), { default_permissions: perms.id, permissions: { [perms.id]: { extends: ':workspace', filesystem: perms.filesystem, network: { enabled: true } } } });
  assert.deepEqual(codexThreadConfig(null), {});
});
test('the policy decides: read-exclude applies outside quiet mode too, write folders and the network switch come from the policy', () => {
  const project = { intake: { folder: '/w', readExclude: ['sealed-eval*'] }, autonomyPolicy: { folder: '/w', readFolders: ['/r'], readExclude: ['sealed/**'], writeFolders: ['/out'], shell: { workFolder: true, localServer: true } } };
  const input = permissionsInput(project, { cwd: '/w', mode: 'workspace-write' });
  assert.deepEqual(input.readExclude, ['sealed/**']);assert.equal(input.network, true);assert.deepEqual(input.writeFolders, ['/out']);assert.ok(input.roots.includes('/r') && input.roots.includes('/w'));
  assert.equal(permissionsInput({ ...project, autonomyPolicy: { ...project.autonomyPolicy, shell: { network: true } } }, { cwd: '/w' }).network, false, 'the network switch only counts together with the work-folder shell');
  assert.deepEqual(permissionsInput({ intake: { folder: '/w', readExclude: ['sealed-eval*'] } }, { cwd: '/w' }).readExclude, ['sealed-eval*'], 'before a policy exists the intake read-exclude is used');
});
// 실제 seatbelt: codex sandbox로 앱이 만든 인자를 그대로 실행한다(더미 폴더만). codex가 없으면 건너뛴다.
const hasCodex = (() => { try { execFileSync('codex', ['--version'], { stdio: 'ignore' });return true; } catch { return false; } })();
test('real Codex sandbox (seatbelt) enforces the generated profile: denied reads, the extra write folder, no writes elsewhere, network on/off', { skip: !hasCodex && 'codex is not installed' }, async t => {
  const base = path.join(await realpath(os.homedir()), `.rt-codex-perm-${process.pid}`);      // /tmp 아래는 샌드박스가 늘 쓰기를 열어 두므로 홈 아래에서 시험한다
  const [work, out, other] = ['work', 'out', 'other'].map(n => path.join(base, n));
  await mkdir(path.join(work, 'sub', 'sealed-eval-set'), { recursive: true });await mkdir(out, { recursive: true });await mkdir(other, { recursive: true });
  t.after(() => rm(base, { recursive: true, force: true }));
  await writeFile(path.join(work, 'sub', 'sealed-eval-set', 'a.csv'), 'sealed');await writeFile(path.join(work, 'sub', 'sealed-eval-notes.txt'), 'sealed');await writeFile(path.join(work, 'ok.txt'), 'fine');
  await symlink(path.join(work, 'sub', 'sealed-eval-set'), path.join(work, 'link'));
  const run = (perms, script) => {
    const args = ['sandbox', ...codexExecArgs(perms), ...(perms.extends === ':read-only' ? [] : []), 'sh', '-c', script];
    return spawnSync('codex', args, { cwd: work, encoding: 'utf8', timeout: 60000 });
  };
  const perms = codexPermissions({ readExclude: ['sealed-eval*'], writeFolders: [out], network: false, roots: [work] });
  const r = run(perms, `cat ok.txt; cat sub/sealed-eval-notes.txt; cat sub/sealed-eval-set/a.csv; cat link/a.csv; echo 1 > ${out}/w.txt && echo out-write-ok; echo 2 > ${other}/w.txt && echo other-write-ok; echo 3 > w.txt && echo cwd-write-ok`);
  const text = `${r.stdout}\n${r.stderr}`;
  assert.match(r.stdout, /fine/);assert.doesNotMatch(r.stdout, /sealed/, 'sealed content never printed (file, folder, symlink)');
  assert.equal((text.match(/Operation not permitted/g) || []).length, 4, 'sealed-eval file, sealed-eval folder file, symlink read and the write elsewhere are refused');
  assert.match(r.stdout, /out-write-ok/);assert.doesNotMatch(r.stdout, /other-write-ok/);assert.match(r.stdout, /cwd-write-ok/);
  // 프로필이 ~/.codex/config.toml의 기본값(danger-full-access)보다 앞서는지는 위 실행 자체가 보여 준다: 이 Mac의 기본값이 무엇이든 거부가 지켜졌다.
  const off = run(perms, `curl -s -m 4 -o /dev/null -w 'ext=%{http_code}' https://example.com`), on = run(codexPermissions({ readExclude: ['sealed-eval*'], network: true, roots: [work] }), `curl -s -m 8 -o /dev/null -w 'ext=%{http_code}' https://example.com`);
  assert.match(off.stdout, /ext=000/, 'network off by default');
  if (/ext=200/.test(on.stdout) === false) t.diagnostic('network-on check could not reach example.com (offline?): ' + on.stdout);
  else assert.match(on.stdout, /ext=200/);
  const ro = run(codexPermissions({ readExclude: ['sealed-eval*'], roots: [work], mode: 'read-only' }), 'cat sub/sealed-eval-notes.txt; echo x > w2.txt && echo wrote');
  assert.doesNotMatch(ro.stdout, /sealed|wrote/, 'read-only profile: no read of the sealed file, no write');
});
test('the delivery funnel gives every Codex delivery of a project the profile, and Claude deliveries nothing', async t => {
  const store = new Store(), seen = [];
  const adapters = { deliver: async (session, delivery, options) => { seen.push({ provider: session.provider, perms: options.codexPermissions ?? null });return { status: 'succeeded', result: 'x', nativeId: session.nativeId }; }, probes: [], claudeModels: null };
  const engine = new Engine(store, { adapters });
  t.after(async () => { await engine.shutdown(); store.close(); });
  store.put('projects', { id: 'p1', name: 'P', intake: { folder: '/w', readExclude: ['sealed-eval*'] }, autonomyPolicy: { folder: '/w', readExclude: ['sealed/**'], readFolders: [], writeFolders: [] } });
  const codex = { id: 's1', provider: 'codex', mode: 'workspace-write', cwd: '/w', connection: 'cli', interface: 'cli', transport: 'managed', authMode: 'subscription', nativeId: 'n1' };
  await engine.deliverAgent(codex, { id: 'd1', projectId: 'p1', body: 'x' }, {});
  await engine.deliverAgent({ ...codex, provider: 'claude' }, { id: 'd2', projectId: 'p1', body: 'x' }, {});
  await engine.deliverAgent(codex, { id: 'd3', body: 'no project' }, {});
  assert.equal(seen[0].provider, 'codex');assert.ok(seen[0].perms?.filesystem['/w/**/sealed/**'] === 'deny', 'the project policy read-exclude reaches the Codex delivery');
  assert.equal(seen[1].perms, null, 'Claude is unchanged');assert.equal(seen[2].perms, null, 'no project, no profile');
});

// 결함 73: 「작업 폴더 셸」이 켜진 정책은 쓰기 전달에 작업 폴더의 .git 쓰기를 열어 Codex에서도 git add·commit이 된다(꺼져 있거나 읽기 전용이면 열지 않는다).
test('73: work-folder shell opens <work>/.git for write deliveries only (not read-only, not without the shell switch, not without a .git folder)', { skip: !hasCodex && 'codex is not installed' }, async t => {
  const base = path.join(await realpath(os.homedir()), `.rt-codex-git-${process.pid}`), work = path.join(base, 'app'), bare = path.join(base, 'plain');
  await mkdir(work, { recursive: true });await mkdir(bare, { recursive: true });t.after(() => rm(base, { recursive: true, force: true }));
  execFileSync('git', ['init', '-q'], { cwd: work });await writeFile(path.join(work, 'f.txt'), 'a');
  const project = shell => ({ intake: { folder: work }, autonomyPolicy: { folder: work, readFolders: [], writeFolders: [], shell } });
  const git = path.join(work, '.git');
  assert.deepEqual(permissionsInput(project({ workFolder: true }), { cwd: work, mode: 'workspace-write' }).writeFolders, [git]);
  assert.deepEqual(permissionsInput(project({}), { cwd: work, mode: 'workspace-write' }).writeFolders, [], 'no shell switch, no .git write');
  assert.deepEqual(permissionsInput(project({ workFolder: true }), { cwd: work, mode: 'read-only' }).writeFolders, [], 'read-only sessions never get it');
  assert.deepEqual(permissionsInput({ intake: { folder: bare }, autonomyPolicy: { folder: bare, shell: { workFolder: true } } }, { cwd: bare }).writeFolders, [], 'no .git folder, nothing to open');
  const add = shell => spawnSync('codex', ['sandbox', ...codexExecArgs(codexPermissions(permissionsInput(project(shell), { cwd: work, mode: 'workspace-write' }))), 'git', 'add', 'f.txt'], { cwd: work, encoding: 'utf8', timeout: 60000 });
  const closed = add({ network: true });      // 네트워크만 켜서 프로필은 있고 .git은 닫힌 경우(작업 폴더 셸 없음 → 프로필 없음일 수 있어 직접 확인)
  const status = () => execFileSync('git', ['status', '--short'], { cwd: work, encoding: 'utf8' });
  void closed;assert.match(status(), /^\?\? f\.txt/m, 'without the switch git add is refused by the sandbox');
  const open = add({ workFolder: true });
  assert.equal(open.status, 0, open.stderr);assert.match(status(), /^A  f\.txt/m, 'with the switch git add works inside the Codex sandbox');
});

// 결함 81: 접근 카드로 허용한 네트워크가 권한 프로필 방식(읽기 제외·쓰기 폴더·.git이 있는 프로젝트)에서도 실제로 열린다. 정책 스위치는 꺼진 채다.
test('81: a network grant from the access card reaches the permission profile (real seatbelt: the host resolves)', { skip: !hasCodex && 'codex is not installed' }, async t => {
  const base = path.join(await realpath(os.homedir()), `.rt-codex-net-${process.pid}`), work = path.join(base, 'app');
  await mkdir(work, { recursive: true });t.after(() => rm(base, { recursive: true, force: true }));
  execFileSync('git', ['init', '-q'], { cwd: work });
  const project = { intake: { folder: work }, autonomyPolicy: { folder: work, readFolders: [], writeFolders: [], readExclude: ['sealed-eval/**'], shell: { workFolder: true } } };
  const perms = codexPermissions(permissionsInput(project, { cwd: work, mode: 'workspace-write' }));
  assert.equal(perms.network, false);
  const { invocation } = await import('../src/agents/providers/cli.js');
  const session = { provider: 'codex', mode: 'workspace-write', cwd: work, nativeId: null, model: null, effort: null };
  const withCard = invocation(session, { network: true }, null, { codexPermissions: perms }).args.join(' ');
  assert.match(withCard, /network\.enabled=true/);
  assert.doesNotMatch(invocation(session, null, null, { codexPermissions: perms }).args.join(' '), /network\.enabled/, 'no card, no network');
  const run = args => spawnSync('codex', ['sandbox', ...args, 'curl', '-sS', '-m', '10', '-o', '/dev/null', '-w', '%{http_code}', 'https://example.com'], { cwd: work, encoding: 'utf8', timeout: 60000 });
  const { withNetwork } = await import('../src/agents/providers/codex-permissions.js');
  assert.equal(run(codexExecArgs(withNetwork(perms))).stdout.trim(), '200', 'host reachable with the card grant');
  assert.notEqual(run(codexExecArgs(perms)).stdout.trim(), '200', 'not reachable without it');
});
