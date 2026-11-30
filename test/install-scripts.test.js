import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { chmod, copyFile, mkdir, mkdtemp, readFile, readdir, realpath, rm, stat, symlink, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

// WO-8a: 설치 스크립트와 업데이트 스크립트. 시험은 임시 HOME·임시 클론·임시 원격 저장소로만 한다(운영 폴더·live 워크트리·운영 데이터·4317은 쓰지 않는다).
const repo = path.join(path.dirname(new URL(import.meta.url).pathname), '..');
const tmp = async t => {
  const dir = await realpath(await mkdtemp(path.join(os.tmpdir(), 'roundtable-install-')));
  t.after(() => rm(dir, { recursive: true, force: true }));
  return dir;
};
// 스크립트 안내의 언어는 시험 기기의 로케일에 기대지 않고 한국어로 정한다(영어는 아래 따로 확인한다).
const run = (command, args, options = {}) => spawnSync(command, args, { encoding: 'utf8', timeout: 60000, ...options, env: { ROUNDTABLE_LANG: 'ko', ...(options.env ?? process.env), ...(options.language === null ? { ROUNDTABLE_LANG: undefined } : {}) } });
const git = (cwd, ...args) => {
  const result = run('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.com', ...args], { cwd });
  assert.equal(result.status, 0, `git ${args.join(' ')}: ${result.stderr}`);
  return result.stdout.trim();
};
const tree = async root => {
  const out = [];
  const walk = async (dir, rel) => {
    for (const entry of await readdir(dir, { withFileTypes: true })) {
      const next = path.join(rel, entry.name);
      out.push(next);
      if (entry.isDirectory()) await walk(path.join(dir, entry.name), next);
    }
  };
  await walk(root, '');
  return out.sort();
};

test('the three scripts are valid shell and executable', async () => {
  for (const name of ['install.sh', 'roundtable-update.sh']) {
    const file = path.join(repo, 'scripts', name);
    assert.equal(run('bash', ['-n', file]).status, 0, name);
    assert.ok((await stat(file)).mode & 0o100, `${name} is executable`);
  }
});

test('install: checks Node, makes only the local settings example (0700 folder, 0600 file, every value commented) and writes nothing else', async t => {
  const home = await tmp(t), before = run('git', ['status', '--porcelain'], { cwd: repo }).stdout;
  const first = run('bash', [path.join(repo, 'scripts', 'install.sh')], { env: { ...process.env, HOME: home } });
  assert.equal(first.status, 0, first.stderr);
  assert.match(first.stdout, /Node: \d+\.\d+\.\d+ \(필요: 24\.19 이상\) 확인/);
  assert.match(first.stdout, /로컬 설정: 예시를 만들었습니다/);
  assert.match(first.stdout, /npm start/);
  assert.match(first.stdout, /git pull|갱신하지 않고/);
  const dir = path.join(home, '.config', 'agent-roundtable'), file = path.join(dir, 'local.env');
  assert.equal((await stat(dir)).mode & 0o777, 0o700);
  assert.equal((await stat(file)).mode & 0o777, 0o600);
  const text = await readFile(file, 'utf8');
  assert.equal(text, await readFile(path.join(repo, 'config', 'local.env.example'), 'utf8'));
  assert.equal(text.split('\n').every(line => /^\s*(#.*)?$/.test(line)), true, 'every value is a comment');
  assert.deepEqual(await tree(home), ['.config', '.config/agent-roundtable', '.config/agent-roundtable/local.env'], 'nothing else was created under HOME');
  assert.equal(run('git', ['status', '--porcelain'], { cwd: repo }).stdout, before, 'the repository was not written to');
  // running it again changes nothing, and a file the user already edited is never touched
  const stamp = (await stat(file)).mtimeMs;
  const again = run('bash', [path.join(repo, 'scripts', 'install.sh')], { env: { ...process.env, HOME: home } });
  assert.equal(again.status, 0);
  assert.match(again.stdout, /로컬 설정: 이미 있어 그대로 둡니다/);
  assert.equal((await stat(file)).mtimeMs, stamp);
  await writeFile(file, 'ROUNDTABLE_PORT=4400\n', { mode: 0o600 });
  assert.equal(run('bash', [path.join(repo, 'scripts', 'install.sh')], { env: { ...process.env, HOME: home } }).status, 0);
  assert.equal(await readFile(file, 'utf8'), 'ROUNDTABLE_PORT=4400\n', 'the user\'s file is left as it is');
});

test('install: without Node or with a lower version it explains and stops without installing or writing anything (exit 2 and 3)', async t => {
  const bin = await tmp(t), versions = async version => {
    const home = await tmp(t);
    await writeFile(path.join(bin, 'node'), `#!/bin/sh\necho ${version}\n`);
    await chmod(path.join(bin, 'node'), 0o755);
    const result = run('/bin/bash', [path.join(repo, 'scripts', 'install.sh')], { env: { HOME: home, PATH: `${bin}:/usr/bin:/bin` } });
    return { result, home };
  };
  const old = await versions('v22.4.0');
  assert.equal(old.result.status, 3);
  assert.match(old.result.stderr, /너무 낮습니다.*24\.19 이상/);
  assert.deepEqual(await tree(old.home), [], 'nothing written');
  const near = await versions('v24.18.9');
  assert.equal(near.result.status, 3);
  assert.deepEqual(await tree(near.home), []);
  for (const ok of ['v24.19.0', 'v24.21.0', 'v25.9.0', 'v26.0.1']) assert.equal((await versions(ok)).result.status, 0, ok);
  const home = await tmp(t);
  const none = run('/bin/bash', [path.join(repo, 'scripts', 'install.sh')], { env: { HOME: home, PATH: '/usr/bin:/bin' } });
  assert.equal(none.status, 2);
  assert.match(none.stderr, /node를 찾을 수 없습니다.*brew install node/);
  assert.deepEqual(await tree(home), [], 'nothing written without Node');
  const garbage = await versions('banana');
  assert.equal(garbage.result.status, 3, 'an unreadable version is refused too');
});

// ---- 업데이트 스크립트: 임시 원격(bare) 저장소와 임시 클론, down·up·lsof·uname은 호출을 기록하고 상태 파일만 바꾸는 대용품이다 --------
const OLD_PID = '1111';
async function world(t) {
  const root = await tmp(t), origin = path.join(root, 'origin.git'), seed = path.join(root, 'seed'), live = path.join(root, 'live');
  const log = path.join(root, 'calls.log'), state = path.join(root, 'state'), bin = path.join(root, 'bin'), data = path.join(root, 'data');
  await mkdir(seed);
  await mkdir(state);
  await mkdir(bin);
  await mkdir(data);
  git(root, 'init', '--bare', '-q', '-b', 'main', origin);
  git(seed, 'init', '-q', '-b', 'main');
  await mkdir(path.join(seed, 'scripts'));
  for (const name of ['roundtable-update.sh', 'local-env.sh', 'backup-db.mjs']) {
    await copyFile(path.join(repo, 'scripts', name), path.join(seed, 'scripts', name));
  }
  await mkdir(path.join(seed, 'src', 'core'), { recursive: true });      // backup-db.mjs가 터미널 언어 규칙을 읽어 온다
  await copyFile(path.join(repo, 'src', 'core', 'system-language.js'), path.join(seed, 'src', 'core', 'system-language.js'));
  await writeFile(path.join(seed, 'package.json'), '{"type":"module"}\n');
  const stub = (name, body) => `#!/bin/bash\nroot=$(cd "$(dirname "\${BASH_SOURCE[0]}")/.." && pwd)\n`
    + `echo "${name} $* data=\${ROUNDTABLE_DATA_DIR:-} port=\${ROUNDTABLE_PORT:-} head=$(git -C "$root" rev-parse --short HEAD)" >> "$UPDATE_TEST_LOG"\n`
    + `[[ "\${STUB_${name.toUpperCase()}_FAIL:-}" == 1 ]] && exit 1\n${body}exit 0\n`;
  const writeApp = pid => `echo ${pid} > "$STUB_STATE/listen"; printf '{"pid":%s}' ${pid} > "$ROUNDTABLE_DATA_DIR/connection.json"\n`;
  await writeFile(path.join(seed, 'scripts', 'roundtable-down.sh'), stub('down',
    '[[ "${STUB_LOCK_INDEX:-}" == 1 ]] && touch "$root/.git/index.lock"\n'
    + 'downs=$(( $(cat "$STUB_STATE/downs" 2>/dev/null || echo 0) + 1 )); echo $downs > "$STUB_STATE/downs"\n'
    + '[[ "${STUB_DOWN_NOOP_AFTER:-}" == 1 && $downs -ge 2 ]] && exit 0\n'
    + 'if [[ "${STUB_DOWN_NOOP:-}" != 1 ]]; then : > "$STUB_STATE/listen"; rm -f "$ROUNDTABLE_DATA_DIR/connection.json"; fi\n'));
  await writeFile(path.join(seed, 'scripts', 'roundtable-up.sh'), stub('up',
    'if [[ "${STUB_REQUIRE_BACKUP:-}" == 1 ]] && ! ls "$ROUNDTABLE_DATA_DIR"/backups/pre-*.sqlite >/dev/null 2>&1; then exit 1; fi\n'      // 올리기 전에 백업이 있어야 한다
    + 'ups=$(( $(cat "$STUB_STATE/ups" 2>/dev/null || echo 0) + 1 )); echo $ups > "$STUB_STATE/ups"\n'
    + '[[ "${STUB_UP_NOOP:-}" == 1 ]] && exit 0\n'
    + `if [[ "\${STUB_UP_RELISTEN_OLD:-}" == 1 ]]; then ${writeApp(OLD_PID)}exit 0; fi\n`
    + 'if [[ "${STUB_UP_FOREIGN:-}" == 1 && $ups -le 1 ]]; then\n'
    + '  echo 9999 > "$STUB_STATE/listen"; printf \'{"pid":2222}\' > "$ROUNDTABLE_DATA_DIR/connection.json"; exit 0\nfi\n'
    + 'if [[ "${STUB_UP_DELAY:-}" == 1 ]]; then\n'
    + '  ( sleep 1.5; echo 3333 > "$STUB_STATE/listen"; printf \'{"pid":3333}\' > "$ROUNDTABLE_DATA_DIR/connection.json" ) >/dev/null 2>&1 &\n'
    + '  exit 0\nfi\n'
    + '[[ -s "$STUB_STATE/listen" ]] && exit 0\n'
    + 'n=$(( $(cat "$STUB_STATE/counter" 2>/dev/null || echo 2000) + 1 )); echo $n > "$STUB_STATE/counter"\n'
    + writeApp('$n')
    + '[[ "${STUB_UP_BADCONN:-}" == 1 ]] && printf \'{"pid":4242}\' > "$ROUNDTABLE_DATA_DIR/connection.json"\n'));
  for (const name of ['roundtable-update.sh', 'roundtable-down.sh', 'roundtable-up.sh']) await chmod(path.join(seed, 'scripts', name), 0o755);
  await writeFile(path.join(bin, 'lsof'), '#!/bin/bash\n[[ -s "$STUB_STATE/listen" ]] && cat "$STUB_STATE/listen"\nexit 0\n');
  await writeFile(path.join(bin, 'uname'), '#!/bin/bash\necho "${STUB_UNAME:-Darwin}"\n');
  await chmod(path.join(bin, 'lsof'), 0o755);
  await chmod(path.join(bin, 'uname'), 0o755);
  await writeFile(path.join(seed, 'app.txt'), 'one\n');
  git(seed, 'add', '-A');
  git(seed, 'commit', '-q', '-m', 'one');
  const first = git(seed, 'rev-parse', 'HEAD');
  git(seed, 'remote', 'add', 'origin', origin);
  git(seed, 'push', '-q', 'origin', 'main');
  git(root, 'clone', '-q', origin, live);
  await writeFile(path.join(seed, 'app.txt'), 'two\n');
  git(seed, 'commit', '-q', '-am', 'two');
  const second = git(seed, 'rev-parse', 'HEAD');
  git(seed, 'push', '-q', 'origin', 'main');
  git(live, 'checkout', '-q', '--detach', first);      // the live checkout sits on the old commit, detached
  const runApp = async pid => {      // an app that is listening with this pid (and says so in its connection file)
    await writeFile(path.join(state, 'listen'), `${pid}\n`);
    await writeFile(path.join(data, 'connection.json'), JSON.stringify({ pid: Number(pid) }));
  };
  await runApp(OLD_PID);
  const update = (args, env = {}) => run('bash', [path.join(live, 'scripts', 'roundtable-update.sh'), ...args], { cwd: live, env: {
    ...process.env, PATH: `${bin}:${process.env.PATH}`, UPDATE_TEST_LOG: log, STUB_STATE: state, ROUNDTABLE_DATA_DIR: data, ROUNDTABLE_PORT: '4999',
    ROUNDTABLE_ENV_FILE: path.join(root, 'none.env'), ROUNDTABLE_NODE: process.execPath, ROUNDTABLE_UPDATE_WAIT: '1', ...env } });
  const calls = async () => (await readFile(log, 'utf8').catch(() => '')).split('\n').filter(Boolean);
  const names = async () => (await calls()).map(c => c.split(' ')[0]);
  return { root, seed, live, first, second, update, calls, names, runApp, state, data, head: () => git(live, 'rev-parse', 'HEAD') };
}

test('update: down, then fetch and checkout (detached), then up; data folder and port reach both scripts unchanged; the new pid is reported', async t => {
  const w = await world(t);
  const result = w.update([w.second.slice(0, 10)]);
  assert.equal(result.status, 0, result.stderr + result.stdout);
  const calls = await w.calls();
  assert.equal(calls.length, 2);
  assert.match(calls[0], /^down --keep-tunnel .*head=/);
  assert.match(calls[1], /^up /);
  assert.ok(calls[0].endsWith(`head=${w.first.slice(0, 7)}`), 'the app was brought down while the old files were still in place');
  assert.ok(calls[1].endsWith(`head=${w.second.slice(0, 7)}`), 'and brought up only after the checkout');
  const dataFolder = `data=${w.data} port=4999`;
  for (const call of calls) assert.ok(call.includes(dataFolder), `same data folder and port for both: ${call}`);
  assert.equal(w.head(), w.second);
  assert.equal(git(w.live, 'rev-parse', '--abbrev-ref', 'HEAD'), 'HEAD', 'detached');
  assert.match(result.stdout, new RegExp(`${w.first.slice(0, 7)} → ${w.second.slice(0, 7)}. 새 pid 2001`));
  assert.match(result.stdout, /데이터 폴더·포트는 바꾸지 않았습니다/);
  assert.match(result.stdout, new RegExp(`이전 커밋.*${w.first.slice(0, 7)}`), 'the previous commit is printed');
  assert.equal(result.stderr.includes('경고'), false, 'a commit on origin/main raises no warning');
});

test('update: with no app running it moves and starts one; running it again for the same commit changes nothing and does not restart the app', async t => {
  const w = await world(t);
  await writeFile(path.join(w.state, 'listen'), '');
  await rm(path.join(w.data, 'connection.json'));
  assert.equal(w.update([w.second]).status, 0);
  const before = await w.calls();
  const again = w.update([w.second.slice(0, 8)]);
  assert.equal(again.status, 0);
  assert.match(again.stdout, /이미 .* 입니다\. 아무것도 바꾸지 않았습니다/);
  assert.deepEqual(await w.calls(), before, 'no down, no up');
  assert.equal(w.head(), w.second);
});

test('update: refuses without a commit hash, with a branch name, with a short or extra argument, or with a dirty tree, before touching the app', async t => {
  const w = await world(t);
  for (const args of [[], ['main'], ['HEAD'], ['abc'], ['--force'], [w.second, w.first], ['zzzzzzzz']]) {
    const result = w.update(args);
    assert.equal(result.status, 2, JSON.stringify(args));
    assert.match(result.stderr, /사용법: scripts\/roundtable-update\.sh COMMIT_HASH/);
  }
  assert.deepEqual(await w.calls(), [], 'the app was never touched');
  await writeFile(path.join(w.live, 'app.txt'), 'edited\n');
  const dirty = w.update([w.second]);
  assert.equal(dirty.status, 3);
  assert.match(dirty.stderr, /커밋되지 않은 변경이 있어 옮기지 않았습니다/);
  assert.deepEqual(await w.calls(), []);
  assert.equal(w.head(), w.first);
  assert.equal(await readFile(path.join(w.live, 'app.txt'), 'utf8'), 'edited\n', 'the user\'s edit is untouched (no reset, no clean)');
});

test('update: an app started some other way is refused before anything is touched (port held by another pid, or no connection file)', async t => {
  const foreign = await world(t);
  await foreign.runApp('9999');
  await writeFile(path.join(foreign.data, 'connection.json'), JSON.stringify({ pid: 1111 }));      // the folder\'s app is not the one listening
  const other = foreign.update([foreign.second]);
  assert.equal(other.status, 10);
  assert.match(other.stderr, /roundtable-up\.sh로 띄운 앱만 옮깁니다/);
  assert.deepEqual(await foreign.calls(), [], 'neither down nor up ran');
  assert.equal(foreign.head(), foreign.first, 'nothing was checked out');
  const bare = await world(t);
  await rm(path.join(bare.data, 'connection.json'));      // something listens on the port, but this folder has no app (e.g. a systemd service)
  const systemd = bare.update([bare.second]);
  assert.equal(systemd.status, 10);
  assert.deepEqual(await bare.calls(), []);
  assert.equal(bare.head(), bare.first);
});

test('update: not on a Mac it only explains and changes nothing', async t => {
  const w = await world(t);
  const result = w.update([w.second], { STUB_UNAME: 'Linux' });
  assert.equal(result.status, 9);
  assert.match(result.stderr, /Mac에서 roundtable-up\.sh로 띄운 앱만/);
  assert.match(result.stderr, /systemctl --user restart <서비스>는 직접 실행하세요/);
  assert.deepEqual(await w.calls(), []);
  assert.equal(w.head(), w.first);
});

test('update: down that leaves the port alive stops before the checkout (exit 4); a failed down does too', async t => {
  const w = await world(t);
  const result = w.update([w.second], { STUB_DOWN_NOOP: '1' });
  assert.equal(result.status, 4);
  assert.match(result.stderr, /포트 4999 를 pid 1111 가 잡고 있어 아무것도 옮기지 않았습니다/);
  assert.deepEqual(await w.names(), ['down'], 'no fetch-side effects, no up');
  assert.equal(w.head(), w.first, 'nothing was moved');
  const stuck = await world(t);
  assert.equal(stuck.update([stuck.second], { STUB_DOWN_FAIL: '1' }).status, 4);
  assert.deepEqual(await stuck.names(), ['down']);
  assert.equal(stuck.head(), stuck.first);
});

test('update: an unknown commit, a failed fetch and a failed checkout each put the old commit back up and move nothing', async t => {
  const unknown = await world(t);
  const missing = unknown.update(['deadbeef'.repeat(5)]);
  assert.equal(missing.status, 6);
  assert.match(missing.stderr, /찾지 못했습니다/);
  assert.deepEqual(await unknown.names(), ['down', 'up'], 'the app was brought back at the old commit');
  assert.equal(unknown.head(), unknown.first);
  const noFetch = await world(t);
  git(noFetch.live, 'remote', 'set-url', 'origin', path.join(noFetch.root, 'does-not-exist.git'));
  const dead = noFetch.update([noFetch.second]);
  assert.equal(dead.status, 5);
  assert.match(dead.stderr, /git fetch에 실패했습니다/);
  assert.deepEqual(await noFetch.names(), ['down', 'up']);
  assert.equal(noFetch.head(), noFetch.first);
  const locked = await world(t);
  const lock = path.join(locked.live, '.git', 'index.lock');
  const blocked = locked.update([locked.second], { STUB_LOCK_INDEX: '1' });
  await rm(lock, { force: true });
  assert.equal(blocked.status, 7);
  assert.match(blocked.stderr, /checkout에 실패했습니다/);
  assert.deepEqual(await locked.names(), ['down', 'up'], 'restored at the old commit');
  assert.equal(locked.head(), locked.first);
});

test('update: an up that fails, starts nothing, or leaves the old process behind is rolled back to the previous commit and restarted', async t => {
  for (const [label, env] of [['up fails', { STUB_UP_FAIL: '1' }], ['up exits 0 without a new process', { STUB_UP_NOOP: '1' }],
    ['the old pid is back', { STUB_UP_RELISTEN_OLD: '1' }], ['the port holder is not the pid in connection.json', { STUB_UP_BADCONN: '1' }],
    ['another process holds the port', { STUB_UP_FOREIGN: '1' }]]) {
    const w = await world(t);
    const result = w.update([w.second], env);
    assert.equal(result.status, 8, label);
    assert.deepEqual(await w.names(), ['down', 'up', 'down', 'up'], `${label}: down, the failed up, down again to free the port, then the restore`);
    assert.equal(w.head(), w.first, `${label}: the files are back at the previous commit`);
    assert.match(result.stderr, new RegExp(`이전 커밋\\(${w.first.slice(0, 7)}\\)으로 되돌립니다`), label);
    assert.equal(result.stdout.includes('완료:'), false, `${label}: never reports success`);
  }
  const stale = await world(t);
  const result = stale.update([stale.second], { STUB_UP_NOOP: '1' });
  assert.match(result.stderr, /새 프로세스가 올라왔는지 확인하지 못했습니다\(포트 4999 의 pid: 없음, 이전 pid: 1111\)/);
});

test('update: a rollback reports its own result, and a port that stays held after the second down is never rolled back over (no mixed state)', async t => {
  const w = await world(t);
  const result = w.update([w.second], { STUB_UP_FOREIGN: '1' });
  assert.equal(result.status, 8);
  assert.match(result.stderr, /이전 커밋\(.{7}\)으로 되돌려 다시 올렸습니다\(pid 2001\)\. 새 커밋 적용은 실패했습니다/);
  assert.deepEqual(await w.names(), ['down', 'up', 'down', 'up']);
  assert.equal(w.head(), w.first);
  const held = await world(t);
  const mixed = held.update([held.second], { STUB_UP_FOREIGN: '1', STUB_DOWN_NOOP_AFTER: '1' });
  assert.equal(mixed.status, 8);
  assert.match(mixed.stderr, new RegExp(`수동 확인 필요: 포트 4999 를 pid 9999 가 잡고 있어 되돌리지 않았습니다\\(현재 커밋 ${held.second.slice(0, 7)}\\)`));
  assert.deepEqual(await held.names(), ['down', 'up', 'down'], 'down was called, but there was no checkout and no second up');
  assert.equal(held.head(), held.second, 'the files stay where they are instead of mixing old files with a running server');
  const unverified = await world(t);
  const open = unverified.update([unverified.second], { STUB_UP_NOOP: '1' });
  assert.match(open.stderr, /수동 확인 필요: 이전 커밋\(.{7}\)으로 되돌렸지만 앱이 올라왔는지 확인하지 못했습니다/, 'a failed second up says so');
});

test('update: it waits for the new process to take the port before judging (ROUNDTABLE_UPDATE_WAIT)', async t => {
  const w = await world(t);
  const slow = w.update([w.second], { STUB_UP_DELAY: '1', ROUNDTABLE_UPDATE_WAIT: '6' });
  assert.equal(slow.status, 0, slow.stderr + slow.stdout);
  assert.match(slow.stdout, /새 pid 3333/);
  assert.equal(w.head(), w.second);
  assert.deepEqual(await w.names(), ['down', 'up']);
  const impatient = await world(t);
  const early = impatient.update([impatient.second], { STUB_UP_DELAY: '1', ROUNDTABLE_UPDATE_WAIT: '1' });
  assert.equal(early.status, 8, 'with too short a wait the new process is not seen in time and the update is rolled back');
});

test('update: ROUNDTABLE_UPDATE_WAIT must be an integer from 1 to 120, checked before anything is touched', async t => {
  const w = await world(t);
  for (const value of ['0', '121', 'abc', '1.5', '-1', '5s', '08', '007', '1e1', '1000', '99999999999999999999', '18446744073709551617']) {
    const result = w.update([w.second], { ROUNDTABLE_UPDATE_WAIT: value });
    assert.equal(result.status, 2, value);
    assert.match(result.stderr, /ROUNDTABLE_UPDATE_WAIT는 1~120 사이 정수\(초\)여야 합니다/, value);
  }
  assert.deepEqual(await w.calls(), [], 'the app was never touched');
  assert.equal(w.head(), w.first);
  for (const value of ['1', '120']) assert.notEqual(w.update(['zzzzzzzz'], { ROUNDTABLE_UPDATE_WAIT: value }).status, 0, 'a valid value passes the check');
});

test('update: fetch is narrowed to origin main, a commit that is not on main is fetched by itself and warned about, not refused', async t => {
  const w = await world(t);
  git(w.seed, 'checkout', '-q', '-b', 'review');
  await writeFile(path.join(w.seed, 'side.txt'), 'side\n');
  git(w.seed, 'add', '-A');
  git(w.seed, 'commit', '-q', '-m', 'side');
  const side = git(w.seed, 'rev-parse', 'HEAD');
  git(w.seed, 'push', '-q', 'origin', 'review');
  const result = w.update([side]);
  assert.equal(result.status, 0, result.stderr + result.stdout);
  assert.equal(w.head(), side);
  assert.match(result.stderr, new RegExp(`경고: ${side.slice(0, 7)} 은 origin/main에 포함된 커밋이 아닙니다`));
  assert.equal(git(w.live, 'branch', '-r', '--list', 'origin/review'), '', 'other branches were not fetched');
  const abbreviated = await world(t);
  git(abbreviated.seed, 'checkout', '-q', '-b', 'review');
  await writeFile(path.join(abbreviated.seed, 'side.txt'), 'side\n');
  git(abbreviated.seed, 'add', '-A');
  git(abbreviated.seed, 'commit', '-q', '-m', 'side');
  const sideFull = git(abbreviated.seed, 'rev-parse', 'HEAD');
  git(abbreviated.seed, 'push', '-q', 'origin', 'review');
  const short = abbreviated.update([sideFull.slice(0, 10)]);
  assert.equal(short.status, 6);
  assert.match(short.stderr, /main에 없는 커밋은 40자리 해시를 쓰세요/);
  assert.deepEqual(await abbreviated.names(), ['down', 'up'], 'the old commit was put back up');
  assert.equal(abbreviated.head(), abbreviated.first);
});

test('the update test never touches the operating data folder or the operating port', async t => {
  const w = await world(t);
  w.update([w.second]);
  const calls = (await w.calls()).join('\n');
  assert.equal(calls.includes('Application Support'), false);
  assert.equal(calls.includes('port=4317'), false);
});

// ---- release 태그: 기획이 두 리뷰를 통과한 커밋에 붙여 올린 원격 태그를 해시로 풀어 같은 길로 옮긴다 ------------------------------------------
const tagRelease = (w, commit, ...extra) => {
  git(w.seed, 'tag', '-f', ...extra, 'release', commit);
  git(w.seed, 'push', '-q', '-f', 'origin', 'refs/tags/release');
};

test('update release: only the exact name release is accepted next to a hash (other names and extra words are refused untouched)', async t => {
  const w = await world(t);
  tagRelease(w, w.second);
  for (const args of [['Release'], ['releases'], ['v1'], ['origin/release'], ['refs/tags/release'], ['release', 'release'], ['release', w.second]]) {
    const result = w.update(args);
    assert.equal(result.status, 2, JSON.stringify(args));
    assert.match(result.stderr, /COMMIT_HASH \| release/);
  }
  assert.deepEqual(await w.calls(), []);
  assert.equal(w.head(), w.first);
});

test('update release: the tag is resolved from origin and then the move is the same as with the hash; run again it changes nothing', async t => {
  const w = await world(t);
  tagRelease(w, w.second);
  const result = w.update(['release']);
  assert.equal(result.status, 0, result.stderr + result.stdout);
  assert.equal(w.head(), w.second);
  assert.match(result.stdout, new RegExp(`release 태그: ${w.second.slice(0, 7)}`));
  assert.deepEqual(await w.names(), ['down', 'up']);
  const again = w.update(['release']);
  assert.equal(again.status, 0);
  assert.match(again.stdout, /이미 .* 입니다/);
  assert.deepEqual(await w.names(), ['down', 'up'], 'nothing was restarted');
});

test('update release: an annotated tag works, and a tag that was moved (forced) is followed on the next run', async t => {
  const w = await world(t);
  tagRelease(w, w.first, '-a', '-m', 'release one');
  const same = w.update(['release']);
  assert.equal(same.status, 0, same.stderr);
  assert.match(same.stdout, /이미 /, 'the tag is on the commit the app already runs');
  tagRelease(w, w.second, '-a', '-m', 'release two');
  const moved = w.update(['release']);
  assert.equal(moved.status, 0, moved.stderr + moved.stdout);
  assert.equal(w.head(), w.second);
  assert.match(moved.stdout, new RegExp(`release 태그: ${w.second.slice(0, 7)}`), 'the commit is named, not the tag object');
});

test('update release: no tag at origin stops with 6 before the app is touched; an unreachable origin stops with 5 the same way', async t => {
  const w = await world(t);
  const none = w.update(['release']);
  assert.equal(none.status, 6);
  assert.match(none.stderr, /release 태그가 아직 없습니다/);
  assert.deepEqual(await w.calls(), [], 'the app was never touched');
  assert.equal(w.head(), w.first);
  git(w.live, 'remote', 'set-url', 'origin', path.join(w.root, 'gone.git'));
  const dead = w.update(['release']);
  assert.equal(dead.status, 5);
  assert.deepEqual(await w.calls(), []);
  assert.equal(w.head(), w.first);
});

test('update release: a tag on a commit that is not on main is fetched with the tag and warned about, and the script never creates a tag', async t => {
  const w = await world(t);
  git(w.seed, 'checkout', '-q', '-b', 'review');
  await writeFile(path.join(w.seed, 'side.txt'), 'side\n');
  git(w.seed, 'add', '-A');
  git(w.seed, 'commit', '-q', '-m', 'side');
  const side = git(w.seed, 'rev-parse', 'HEAD');
  git(w.seed, 'push', '-q', 'origin', 'review');
  tagRelease(w, side);
  const result = w.update(['release']);
  assert.equal(result.status, 0, result.stderr + result.stdout);
  assert.equal(w.head(), side);
  assert.match(result.stderr, /origin\/main에 포함된 커밋이 아닙니다/);
  const created = run('git', ['ls-remote', '--tags', path.join(w.root, 'origin.git')], { cwd: w.root }).stdout.trim().split('\n');
  assert.equal(created.length, 1, 'origin has only the tag the test made');
});

test('update: fetch takes no tags and no other refs (nothing else on origin is downloaded), except the release tag when asked', async t => {
  const w = await world(t);
  git(w.seed, 'tag', 'v-extra');
  git(w.seed, 'checkout', '-q', '-b', 'review-extra');
  await writeFile(path.join(w.seed, 'side.txt'), 's\n');
  git(w.seed, 'add', '-A');
  git(w.seed, 'commit', '-q', '-m', 'side');
  git(w.seed, 'tag', 'v-side');
  git(w.seed, 'push', '-q', 'origin', 'review-extra', 'refs/tags/v-extra', 'refs/tags/v-side');
  const byHash = w.update([w.second]);
  assert.equal(byHash.status, 0, byHash.stderr);
  assert.equal(git(w.live, 'tag', '--list'), '', 'no tag came with the update');
  assert.equal(git(w.live, 'branch', '-r', '--list', 'origin/review-extra'), '', 'no other branch either');
  const again = await world(t);
  git(again.seed, 'tag', 'v-extra');
  git(again.seed, 'push', '-q', 'origin', 'refs/tags/v-extra');
  tagRelease(again, again.second);
  const viaTag = again.update(['release']);
  assert.equal(viaTag.status, 0, viaTag.stderr);
  assert.deepEqual(git(again.live, 'tag', '--list').split('\n'), ['release'], 'only the release tag, not the other tag');
});

// ---- DB 온라인 백업(내리기 전, 실패하면 중단) ------------------------------------------------------------------------------------
async function liveDatabase(w) {
  const { DatabaseSync } = await import('node:sqlite');
  const db = new DatabaseSync(path.join(w.data, 'roundtable.sqlite'));
  db.exec('PRAGMA journal_mode=WAL; CREATE TABLE sessions (id TEXT PRIMARY KEY, data TEXT NOT NULL); INSERT INTO sessions VALUES (\'s1\', \'one\')');
  await mkdir(path.join(w.data, 'journal-history', 'sub'), { recursive: true });
  await writeFile(path.join(w.data, 'journal-history', 'a.json'), '{"a":1}');
  await writeFile(path.join(w.data, 'journal-history', 'sub', 'b.json'), '{"b":2}');
  return db;
}

test('update: the database is backed up after the commit is confirmed and before the checkout (WAL included, checked, private, '
  + 'journal-history copied) and the new commit is still applied', async t => {
  const w = await world(t), db = await liveDatabase(w);
  t.after(() => db.close());
  db.exec("INSERT INTO sessions VALUES ('s2', 'written while the app is up and still only in the WAL')");
  const result = w.update([w.second.slice(0, 10)], { STUB_REQUIRE_BACKUP: '1' });      // up 대용품은 백업이 없으면 실패한다
  assert.equal(result.status, 0, result.stderr + result.stdout);
  const folder = path.join(w.data, 'backups'), files = (await readdir(folder)).filter(n => n.endsWith('.sqlite'));
  assert.equal(files.length, 1);
  assert.match(files[0], new RegExp(`^pre-${w.second.slice(0, 7)}-\\d{8}-\\d{6}\\.sqlite$`), 'named by the new commit and the time');
  assert.equal((await stat(folder)).mode & 0o777, 0o700);
  assert.equal((await stat(path.join(folder, files[0]))).mode & 0o777, 0o600);
  const { DatabaseSync } = await import('node:sqlite');
  const copy = new DatabaseSync(path.join(folder, files[0]), { readOnly: true });
  assert.deepEqual(copy.prepare('PRAGMA integrity_check').all().map(r => r.integrity_check), ['ok']);
  assert.deepEqual(copy.prepare('SELECT id FROM sessions ORDER BY id').all().map(r => r.id), ['s1', 's2'], 'the snapshot includes what was only in the WAL');
  copy.close();
  const history = path.join(folder, files[0].replace(/\.sqlite$/, '.journal-history'));
  assert.equal(await readFile(path.join(history, 'sub', 'b.json'), 'utf8'), '{"b":2}');
  assert.equal((await stat(history)).mode & 0o777, 0o700);
  assert.equal((await stat(path.join(history, 'a.json'))).mode & 0o777, 0o600);
  assert.match(result.stdout, /DB 백업: .*pre-/);
  assert.equal(w.head(), w.second, 'the commit moved');
  assert.deepEqual(await w.names(), ['down', 'up'], 'down then up, the backup is not an app script');
});

test('update: a failing backup stops before the checkout (exit 11), the app is brought back up on the old commit, '
  + 'and nothing half-written is left', async t => {
  const w = await world(t);
  await writeFile(path.join(w.data, 'roundtable.sqlite'), 'this is not a database');
  const broken = w.update([w.second]);
  assert.equal(broken.status, 11, broken.stderr + broken.stdout);
  assert.match(broken.stderr, /중단: DB 백업에 실패해 커밋을 옮기지 않았습니다\(앱은 이전 커밋 그대로 다시 올렸습니다\)/);
  assert.deepEqual(await w.names(), ['down', 'up'], 'it was down for the backup and is up again');
  assert.match(broken.stderr, /이전 커밋\(\w+\) 그대로 다시 올렸습니다\(pid \d+\)/, 'and it says the app is confirmed up (every failure path)');
  const stuck = await world(t);
  await writeFile(path.join(stuck.data, 'roundtable.sqlite'), 'this is not a database');
  const notUp = stuck.update([stuck.second], { STUB_UP_NOOP: '1' });      // 다시 올려도 앱이 올라오지 않는다
  assert.equal(notUp.status, 11, notUp.stderr);
  assert.match(notUp.stderr, /수동 확인 필요: 앱이 올라왔는지 확인하지 못했습니다/);
  assert.equal(w.head(), w.first, 'no checkout');
  assert.ok((await w.calls())[1].endsWith(`head=${w.first.slice(0, 7)}`), 'brought up on the old files');
  const leftovers = await readdir(path.join(w.data, 'backups')).catch(() => []);
  assert.deepEqual(leftovers.filter(n => n.endsWith('.sqlite')), [], 'no backup file of a failed backup is kept');
  // 열리고 복사도 되지만 integrity_check가 ok가 아닌 DB(한 페이지의 셀 오프셋이 깨졌다)도 같은 중단이고 그 사본은 남기지 않는다.
  const damaged = await world(t);
  const { DatabaseSync } = await import('node:sqlite');
  const file = path.join(damaged.data, 'roundtable.sqlite'), source = new DatabaseSync(file);
  source.exec('PRAGMA journal_mode=WAL; CREATE TABLE sessions (id TEXT PRIMARY KEY, data TEXT NOT NULL)');      // 운영 DB와 같은 WAL 모드 원본
  for (let n = 0; n < 300; n++) source.prepare('INSERT INTO sessions VALUES (?, ?)').run(`id${n}`, 'x'.repeat(50));
  source.exec('PRAGMA wal_checkpoint(TRUNCATE)');      // 페이지를 본 파일로 옮긴 뒤 한 페이지를 깨뜨린다
  source.close();
  const { openSync, writeSync, closeSync } = await import('node:fs');
  const fd = openSync(file, 'r+');
  writeSync(fd, Buffer.from([0xff, 0xff, 0xff, 0xff, 0xff, 0xff]), 0, 6, 3 * 4096 + 8);
  closeSync(fd);
  const unchecked = damaged.update([damaged.second]);
  assert.equal(unchecked.status, 11, unchecked.stderr + unchecked.stdout);
  assert.match(unchecked.stderr, /백업 파일 검사에 실패해 지웠습니다/);
  assert.deepEqual((await readdir(path.join(damaged.data, 'backups'))).filter(n => /\.sqlite(-shm|-wal)?$/.test(n)), [], 'no copy and no side files');
  assert.equal(damaged.head(), damaged.first);
  // backups가 파일이거나 심볼릭 링크여도 같은 중단이고 링크가 가리키는 폴더에는 아무것도 쓰지 않는다.
  const other = await world(t), db = await liveDatabase(other);
  t.after(() => db.close());
  await writeFile(path.join(other.data, 'backups'), 'a file');
  const blocked = other.update([other.second]);
  assert.equal(blocked.status, 11, blocked.stderr);
  assert.equal(other.head(), other.first);
  const linked = await world(t), linkedDb = await liveDatabase(linked), elsewhere = path.join(linked.root, 'elsewhere');
  t.after(() => linkedDb.close());
  await mkdir(elsewhere);
  await symlink(elsewhere, path.join(linked.data, 'backups'));
  const viaLink = linked.update([linked.second]);
  assert.equal(viaLink.status, 11, viaLink.stderr);
  assert.deepEqual(await readdir(elsewhere), [], 'nothing was written through the link');
});

test('update: a commit that does not exist stops with exit 6 and leaves no backup behind; a finished backup leaves no -shm/-wal files', async t => {
  const w = await world(t), db = await liveDatabase(w);
  t.after(() => db.close());
  const missing = w.update(['0123456789abcdef0123456789abcdef01234567']);
  assert.equal(missing.status, 6, missing.stderr + missing.stdout);
  assert.deepEqual(await readdir(path.join(w.data)).then(names => names.filter(n => n === 'backups')), [], 'no backup folder for a hash that is not there');
  const ok = w.update([w.second]);
  assert.equal(ok.status, 0, ok.stderr);
  const names = await readdir(path.join(w.data, 'backups'));
  assert.deepEqual(names.filter(n => /-(shm|wal)$/.test(n)), [], 'no side files of the checking connection are left');
});

test('backup: symbolic links inside journal-history are not followed or changed, and a linked journal-history is skipped with a warning', async t => {
  const w = await world(t), db = await liveDatabase(w), outside = path.join(w.root, 'outside');
  t.after(() => db.close());
  await mkdir(outside);
  await writeFile(path.join(outside, 'secret.txt'), 'not ours');
  await chmod(path.join(outside, 'secret.txt'), 0o644);
  await chmod(outside, 0o755);
  await symlink(path.join(outside, 'secret.txt'), path.join(w.data, 'journal-history', 'link-to-file'));
  await symlink(outside, path.join(w.data, 'journal-history', 'link-to-folder'));
  const run1 = spawnSync(process.execPath, [path.join(w.live, 'scripts', 'backup-db.mjs'), w.data, w.second.slice(0, 7)], { encoding: 'utf8' });
  assert.equal(run1.status, 0, run1.stderr);
  assert.equal((await stat(path.join(outside, 'secret.txt'))).mode & 0o777, 0o644, 'the file the link points at keeps its mode');
  assert.equal((await stat(outside)).mode & 0o777, 0o755, 'and so does the folder');
  const copies = (await readdir(path.join(w.data, 'backups'))).filter(n => n.endsWith('.journal-history'));
  assert.deepEqual(await readdir(path.join(w.data, 'backups', copies[0])).then(n => n.sort()), ['a.json', 'sub'], 'links are not copied');
  await rm(path.join(w.data, 'journal-history'), { recursive: true });
  await symlink(outside, path.join(w.data, 'journal-history'));
  const run2 = spawnSync(process.execPath, [path.join(w.live, 'scripts', 'backup-db.mjs'), w.data, w.second.slice(0, 7)], { encoding: 'utf8' });
  assert.equal(run2.status, 0, run2.stderr);
  assert.match(run2.stderr, /journal-history가 심볼릭 링크라 복사하지 않았습니다/);
  assert.equal((await stat(outside)).mode & 0o777, 0o755);
});

test('update: no database yet means the backup is skipped with a line and the update goes on; a rollback names the backup and never restores it', async t => {
  const w = await world(t);
  const fresh = w.update([w.second]);
  assert.equal(fresh.status, 0, fresh.stderr);
  assert.match(fresh.stdout, /DB 백업: SKIP 데이터베이스가 없어 백업을 건너뜁니다/);
  const x = await world(t), db = await liveDatabase(x);
  t.after(() => db.close());
  const failed = x.update([x.second], { STUB_UP_RELISTEN_OLD: '1' });      // 새 프로세스가 확인되지 않아 되돌린다
  assert.equal(failed.status, 8, failed.stderr);
  assert.match(failed.stderr, /데이터 백업은 .*pre-.*\.sqlite 에 있습니다\(자동으로 복원하지 않습니다\)/);
  const [backup] = (await readdir(path.join(x.data, 'backups'))).filter(n => n.endsWith('.sqlite'));
  const { DatabaseSync } = await import('node:sqlite');
  const live = new DatabaseSync(path.join(x.data, 'roundtable.sqlite'), { readOnly: true });
  assert.equal(live.prepare('SELECT COUNT(*) AS n FROM sessions').get().n, 1, 'the live database was not replaced by the backup');
  live.close();
  assert.ok(backup, 'and the backup is still there');
});

// 2026-11-28: 전체 커밋 해시를 넘기자 배포 전후 백업이 실패했는데 스크립트가 말없이 서버를 내리고 새 release를 띄웠다.
// 운영과 떼어 놓는다: 임시 데이터·release 폴더, 임시 HOME, 아무도 안 듣는 포트, 「node」 대신 호출만 적는 대체 실행 파일(서버를 띄우지 않는다).
async function deployWorld(t) {
  const base = await tmp(t), data = path.join(base, 'data'), releases = path.join(base, 'releases'), home = path.join(base, 'home'), calls = path.join(base, 'calls.log'), stub = path.join(base, 'node-stub');
  await mkdir(data);await mkdir(path.join(releases, 'old'), { recursive: true });await mkdir(home);
  await writeFile(stub, `#!/bin/sh\necho "$@" >> '${calls}'\n`);await chmod(stub, 0o755);
  const { createServer } = await import('node:net');
  const port = await new Promise(resolve => { const server = createServer().listen(0, '127.0.0.1', () => { const { port } = server.address();server.close(() => resolve(port)); }); });
  const full = git(repo, 'rev-parse', 'HEAD');
  const deploy = () => run('/bin/zsh', [path.join(repo, 'scripts/deploy-release.sh'), full, 'probe', 'old'], { env: { ...process.env, HOME: home, RT_DATA: data, RT_RELEASES: releases, RT_NODE: stub, RT_START_WAIT: '1', RT_PUBLIC_URL: '', ROUNDTABLE_PORT: String(port), ROUNDTABLE_SERVER_LABEL: 'com.roundtable.test.none' } });
  const called = () => readFile(calls, 'utf8').catch(() => '');
  return { data, releases, full, deploy, called };
}
const deployable = { skip: process.platform !== 'darwin' || spawnSync('git', ['-C', repo, 'rev-parse', 'HEAD']).status !== 0 };

test('deploy-release: a failed backup stops the deploy before the running server is touched', deployable, async t => {
  const w = await deployWorld(t);
  await writeFile(path.join(w.data, 'roundtable.sqlite'), 'this is not a database'.repeat(100));
  const r = w.deploy();
  assert.equal(r.status, 5, `${r.stdout}\n${r.stderr}`);
  assert.match(r.stdout + r.stderr, /백업 실패/);
  assert.match(r.stderr, /배포 중단: 배포 전 DB 백업.*구 버전 유지/);
  assert.equal(await w.called(), '', 'no stop and no start');
});

test('deploy-release: a full commit hash is shortened to 7 for the backup and the release folder', deployable, async t => {
  const w = await deployWorld(t);
  const { DatabaseSync } = await import('node:sqlite');
  const db = new DatabaseSync(path.join(w.data, 'roundtable.sqlite'));db.exec('CREATE TABLE sessions(id TEXT)');db.close();
  const r = w.deploy(), short = w.full.slice(0, 7);
  assert.match(r.stdout, new RegExp(`BACKUP .*pre-${short}-\\d{8}-\\d{6}.*\\.sqlite`), r.stderr);
  assert.match(await w.called(), /src\/cli\.js stop/);
  assert.deepEqual((await readdir(w.releases)).sort(), ['old', `release-${short}-probe`]);
});

test('deploy-release: a step over its time limit stops the deploy with code 3 and says which step ran over', async () => {
  const script = await readFile(path.join(repo, 'scripts/deploy-release.sh'), 'utf8');
  const helper = script.slice(script.indexOf('SERVER_NOTE='), script.indexOf('  wait $pid')) + '}\n';
  const probe = `set -e\n${helper}X=$(limited "시험 단계" 2 sleep 30 | tail -1)\necho SHOULD-NOT-REACH\n`;
  const r = spawnSync('/bin/zsh', ['-c', probe], { encoding: 'utf8', timeout: 20000 });
  assert.equal(r.status, 3);
  assert.match(r.stderr, /배포 중단: \[시험 단계\].*구 버전 유지/);
  assert.doesNotMatch(r.stdout, /SHOULD-NOT-REACH/);
  assert.match(script, /limited "배포 전 DB 백업" 300/);
  // 정지 대기는 도는 작업이 끝날 때까지다: 90초에 포기하면 서버가 나중에 내려간 채 남는다.
  assert.match(script, /STOP_WAIT=\$\{RT_STOP_WAIT:-2400\}/);assert.match(script, /abort_step "서버 정지 대기" \$STOP_WAIT/);
});

test('install: messages follow ROUNDTABLE_LANG, then LC_ALL, LC_MESSAGES and LANG; anything but Korean is English, including the stop message', async t => {
  const script = path.join(repo, 'scripts', 'install.sh'), hangul = /[가-힣]/;
  const out = async env => { const home = await tmp(t);return spawnSync('bash', [script], { encoding: 'utf8', timeout: 60000, env: { HOME: home, PATH: process.env.PATH, ...env } }); };
  for (const env of [{ LANG: 'en_US.UTF-8' }, { LANG: 'ko_KR.UTF-8', LC_ALL: 'de_DE.UTF-8' }, { LANG: 'ko_KR.UTF-8', ROUNDTABLE_LANG: 'en' }]) {
    const result = await out(env);
    assert.equal(result.status, 0, result.stderr);assert.doesNotMatch(result.stdout + result.stderr, hangul, JSON.stringify(env));assert.match(result.stdout, /Next steps/);
  }
  for (const env of [{ LANG: 'ko_KR.UTF-8' }, { LANG: 'en_US.UTF-8', LC_MESSAGES: 'ko_KR.UTF-8' }, { LANG: 'en_US.UTF-8', ROUNDTABLE_LANG: 'ko' }])
    assert.match((await out(env)).stdout, /다음에 할 일/, JSON.stringify(env));
  const bin = await tmp(t);await writeFile(path.join(bin, 'node'), '#!/bin/sh\necho v22.4.0\n');await chmod(path.join(bin, 'node'), 0o755);
  const old = await out({ LANG: 'en_US.UTF-8', PATH: `${bin}:/usr/bin:/bin` });
  assert.equal(old.status, 3);assert.match(old.stderr, /Stopped: node 22\.4\.0 is too old/);assert.doesNotMatch(old.stderr, hangul);
});

// ---- 영어 터미널: 네 스크립트의 보이는 글에는 한글이 없다(언어는 영어 로케일 또는 로컬 설정 파일의 ROUNDTABLE_LANG) -------------------------
const hangul = /[가-힣]/;
const ENGLISH = { ROUNDTABLE_LANG: '', LANG: 'en_US.UTF-8', LC_ALL: '', LC_MESSAGES: '' };
const english = (result, status, pattern, label = String(pattern)) => {
  const text = result.stdout + result.stderr;
  assert.equal(result.status, status, `${label}: ${text}`);
  assert.doesNotMatch(text, hangul, label);
  assert.match(text, pattern, label);
};

// up·down: 실제 스크립트를 임시 폴더에 복사해 돌린다. lsof·launchctl·ps·curl·sleep·start-server.sh는 대용품이고, 앱 pid는 시험이 띄운 sleep 프로세스다.
async function appWorld(t) {
  const root = await tmp(t), live = path.join(root, 'live'), bin = path.join(root, 'bin'), data = path.join(root, 'data'), home = path.join(root, 'home'), state = path.join(root, 'state');
  for (const dir of [path.join(live, 'scripts'), bin, data, state, path.join(home, 'Library', 'LaunchAgents')]) await mkdir(dir, { recursive: true });
  for (const name of ['roundtable-up.sh', 'roundtable-down.sh', 'local-env.sh']) await copyFile(path.join(repo, 'scripts', name), path.join(live, 'scripts', name));
  const fake = async (file, body) => { await writeFile(file, `#!/bin/bash\n${body}\n`); await chmod(file, 0o755); };
  await fake(path.join(live, 'scripts', 'start-server.sh'), '[[ "${STUB_START_FAIL:-}" == 1 ]] && exit 1\n[[ "${STUB_START_NOOP:-}" == 1 ]] && exit 0\n'
    + 'echo 2001 > "$STUB_STATE/listen"; printf \'{"pid":2001}\' > "$ROUNDTABLE_DATA_DIR/connection.json"');
  await fake(path.join(bin, 'lsof'), '[[ -s "$STUB_STATE/listen" ]] && cat "$STUB_STATE/listen"\nexit 0');
  await fake(path.join(bin, 'curl'), 'printf 200');
  await fake(path.join(bin, 'sleep'), 'exit 0');
  await fake(path.join(bin, 'ps'), 'echo "${STUB_COMMAND:-node src/cli.js serve --no-open}"');
  await fake(path.join(bin, 'git'), '[[ "${STUB_DIRTY:-}" == 1 ]] && echo " M app.txt"\nexit 0');
  await fake(path.join(bin, 'launchctl'), 'case "$1" in\n  print) [[ -f "$STUB_STATE/loaded" ]] || exit 1; echo "  state = running" ;;\n'
    + '  bootstrap) [[ "${STUB_BOOT_FAIL:-}" == 1 ]] && exit 1; touch "$STUB_STATE/loaded" ;;\n'
    + '  bootout) [[ "${STUB_BOOT_FAIL:-}" == 1 ]] && exit 1; rm -f "$STUB_STATE/loaded" ;;\nesac\nexit 0');
  const base = { HOME: home, PATH: `${bin}:/usr/bin:/bin`, STUB_STATE: state, ROUNDTABLE_DATA_DIR: data, ROUNDTABLE_PORT: '4999', ROUNDTABLE_NODE: process.execPath,
    ROUNDTABLE_TUNNEL_LABEL: 'com.roundtable.test.none', ROUNDTABLE_ENV_FILE: path.join(root, 'none.env') };
  const script = name => (env = {}, args = [], language = ENGLISH) => spawnSync('/bin/bash', [path.join(live, 'scripts', name), ...args], { cwd: root, encoding: 'utf8', timeout: 60000, env: { ...base, ...language, ...env } });
  const plist = () => writeFile(path.join(home, 'Library', 'LaunchAgents', 'com.roundtable.test.none.plist'), '');
  // 살아 있는 pid를 가진 「앱」. 시험 프로세스의 자식이 아니게 띄운다(자식이면 spawnSync가 도는 동안 거두지 못해 끝나도 살아 있게 보인다).
  const app = async ({ ignoreTerm = false } = {}) => {
    const pid = Number(spawnSync('/bin/bash', ['-c', `${ignoreTerm ? 'trap "" TERM; ' : ''}/bin/sleep 60 >/dev/null 2>&1 & echo $!`], { encoding: 'utf8' }).stdout);
    assert.ok(pid > 1);
    t.after(() => { try { process.kill(pid, 'SIGKILL'); } catch { /* 이미 끝났다 */ } });
    await writeFile(path.join(state, 'listen'), `${pid}\n`);
    await writeFile(path.join(data, 'connection.json'), JSON.stringify({ pid }));
  };
  return { root, state, data, up: script('roundtable-up.sh'), down: script('roundtable-down.sh'), plist, app };
}

test('up: an English locale gets English output for starting, the tunnel, an app already running and every refusal', async t => {
  const w = await appWorld(t);
  english(w.up({ ROUNDTABLE_PORT: 'x' }), 1, /Stopped: Check the port: x/);
  english(w.up({ ROUNDTABLE_TUNNEL_LABEL: 'a b' }), 1, /Check the tunnel label/);
  english(w.up({ ROUNDTABLE_NODE: '/nonexistent' }), 1, /node was not found/);
  english(w.up({ STUB_START_FAIL: '1' }), 1, /Could not start the server/);
  english(w.up({ STUB_START_NOOP: '1' }), 1, /not ready within 30 seconds/);
  english(w.up({ STUB_DIRTY: '1' }), 0, /uncommitted changes[\s\S]*RUNNING\.en\.md[\s\S]*App started: pid 2001[\s\S]*Tunnel: skipped[\s\S]*Log: /);
  english(w.up(), 0, /Already running: pid 2001/);
  await w.plist();
  english(w.up({ STUB_BOOT_FAIL: '1' }), 1, /Could not start the tunnel/);
  english(w.up(), 0, /Tunnel: started com\.roundtable\.test\.none[\s\S]*Tunnel state: state = running/);
  english(w.up(), 0, /Tunnel: already loaded/);
});

test('down: an English locale gets English output for usage, no app, a normal stop, a forced stop and the tunnel', async t => {
  const w = await appWorld(t);
  english(w.down({}, ['--nope']), 2, /Usage: .*roundtable-down\.sh \[--force\] \[--keep-tunnel\]/);
  english(w.down({ ROUNDTABLE_PORT: 'x' }), 1, /Stopped: Check the port/);
  english(w.down(), 0, /No running app[\s\S]*Tunnel: skipped/);
  await w.plist();
  english(w.down(), 0, /No tunnel/);
  await writeFile(path.join(w.state, 'loaded'), '');
  english(w.down({ STUB_BOOT_FAIL: '1' }), 1, /Could not stop the tunnel/);
  english(w.down(), 0, /Tunnel: stopped com\.roundtable\.test\.none/);
  await w.app();
  english(w.down({ STUB_COMMAND: 'something else' }), 1, /is not 'src\/cli\.js serve'\. Nothing was stopped/);
  english(w.down(), 0, /Asking the app to stop[\s\S]*App: stopped normally/);
  await w.app({ ignoreTerm: true });      // SIGTERM을 무시하는 앱: sleep 대용품이 곧바로 돌아와 기다리는 시간은 들지 않는다.
  english(w.down(), 1, /still running after 90 seconds[\s\S]*Use --force/);
  english(w.down({}, ['--force']), 0, /killed with SIGKILL[\s\S]*App: killed/);
});

test('up and down: ROUNDTABLE_LANG from the local settings file decides the language, the permission warning included; a Korean locale stays Korean', async t => {
  const w = await appWorld(t), file = path.join(w.root, 'local.env');
  await writeFile(file, 'ROUNDTABLE_LANG=en\nOTHER=1\n');
  await chmod(file, 0o644);
  const korean = { LANG: 'ko_KR.UTF-8', LC_ALL: '', LC_MESSAGES: '' };
  for (const run of [w.up, w.down]) english(run({ ROUNDTABLE_ENV_FILE: file }, [], korean), 0, /Check the permissions[\s\S]*Ignored entries/);
  assert.match(w.down({}, [], korean).stdout, /실행 중인 앱 없음|앱 종료 요청|터널/);
});

test('update: an English locale gets English output from the update script and the backup, on success, refusals and rollbacks', async t => {
  const w = await world(t);
  english(w.update([], ENGLISH), 2, /Stopped: Usage: scripts\/roundtable-update\.sh COMMIT_HASH \| release/);
  english(w.update([w.second], { ...ENGLISH, STUB_UNAME: 'Linux' }), 9, /systemctl --user restart <service> yourself/);
  english(w.update([w.second], { ...ENGLISH, ROUNDTABLE_PORT: 'x' }), 2, /Check the port/);
  english(w.update([w.second], { ...ENGLISH, ROUNDTABLE_UPDATE_WAIT: '0' }), 2, /integer from 1 to 120/);
  english(w.update([w.second], { ...ENGLISH, ROUNDTABLE_NODE: '/nonexistent' }), 2, /node was not found/);
  english(w.update(['release'], ENGLISH), 6, /There is no release tag yet/);
  english(w.update([w.second], { ...ENGLISH, STUB_DOWN_FAIL: '1' }), 4, /Could not stop the app/);
  english(w.update([w.second], { ...ENGLISH, STUB_DOWN_NOOP: '1' }), 4, /still held by pid 1111/);
  english(w.update(['deadbeef'.repeat(5)], ENGLISH), 6, /was not found \(check the hash\)/);
  english(w.update(['deadbeef'], ENGLISH), 6, /use the 40 character hash/);
  english(w.update([w.second], ENGLISH), 0, /Previous commit: [\s\S]*Database backup: SKIP There is no database[\s\S]*Moved to: [\s\S]*Done: .* New pid \d+/);
  english(w.update([w.second], ENGLISH), 0, /Already at /);
  const broken = await world(t);
  await writeFile(path.join(broken.data, 'roundtable.sqlite'), 'this is not a database');
  english(broken.update([broken.second], ENGLISH), 11, /The database backup failed[\s\S]*Backup failed: /);
  const back = await world(t), db = await liveDatabase(back);
  t.after(() => db.close());
  english(back.update([back.second], { ...ENGLISH, STUB_UP_RELISTEN_OLD: '1' }), 8, /Could not confirm that a new process started[\s\S]*Rolling back[\s\S]*The data backup is at[\s\S]*Applying the new commit failed/);
  const held = await world(t);
  english(held.update([held.second], { ...ENGLISH, STUB_UP_FOREIGN: '1', STUB_DOWN_NOOP_AFTER: '1' }), 8, /Manual check needed: port 4999 is held by pid 9999[\s\S]*checkout --detach/);
  const unverified = await world(t);
  english(unverified.update([unverified.second], { ...ENGLISH, STUB_UP_NOOP: '1' }), 8, /pid on port 4999: none, previous pid: 1111[\s\S]*could not confirm that the app started/);
  // 로컬 설정 파일의 ROUNDTABLE_LANG은 갱신 스크립트와 그것이 부르는 백업에도 닿는다.
  const chosen = await world(t), file = path.join(chosen.root, 'local.env');
  await writeFile(file, 'ROUNDTABLE_LANG=en\n', { mode: 0o600 });
  const environment = { LANG: 'ko_KR.UTF-8', LC_ALL: '', LC_MESSAGES: '', ROUNDTABLE_ENV_FILE: file };
  english(chosen.update([chosen.second], { ...environment, ROUNDTABLE_LANG: undefined }), 0, /SKIP There is no database/);
});

test('backup: run from the repository with an English locale, every message is English', async t => {
  const data = await tmp(t), script = path.join(repo, 'scripts', 'backup-db.mjs');
  const backup = (args) => spawnSync(process.execPath, [script, ...args], { encoding: 'utf8', timeout: 60000, env: { PATH: process.env.PATH, ...ENGLISH } });
  english(backup([]), 1, /Backup failed: Usage: backup-db\.mjs/);
  english(backup([data, '0123456']), 0, /^SKIP There is no database/);
  await writeFile(path.join(data, 'roundtable.sqlite'), 'this is not a database');
  english(backup([data, '0123456']), 1, /Backup failed: Could not copy the database|Backup failed: The backup file failed the check/);
  const { DatabaseSync } = await import('node:sqlite');
  await rm(path.join(data, 'roundtable.sqlite'));
  new DatabaseSync(path.join(data, 'roundtable.sqlite')).close();
  await symlink(data, path.join(data, 'journal-history'));
  english(backup([data, '0123456']), 0, /journal-history is a symbolic link/);
  await rm(path.join(data, 'backups'), { recursive: true });
  await writeFile(path.join(data, 'backups'), 'a file');
  english(backup([data, '0123456']), 1, /Backup failed: Could not create the backup folder/);
});
