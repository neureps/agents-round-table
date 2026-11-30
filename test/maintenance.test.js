import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { spawnSync } from 'node:child_process';
import { mkdtemp, mkdir, writeFile, rm, realpath, appendFile, symlink } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { Store } from '../src/core/store.js';
import { Engine } from '../src/engine.js';
import { CliAdapters } from '../src/agents/adapters.js';
import { startServer } from '../src/web/server.js';
import { ExternalAccess } from '../src/web/external-access.js';
import { checkUpdate, maskLogLine, tailLog } from '../src/web/maintenance.js';
import { dataPaths } from '../src/core/paths.js';

// WO-8b: 새 버전 확인(읽기 전용 ls-remote)과 서버 로그 보기. 임시 폴더·임시 원격 저장소만 쓴다(운영 데이터·live 워크트리·4317은 쓰지 않는다).
const tmp = async t => {
  const dir = await realpath(await mkdtemp(path.join(os.tmpdir(), 'roundtable-maint-')));
  t.after(() => rm(dir, { recursive: true, force: true }));
  return dir;
};
const git = (cwd, ...args) => {
  const result = spawnSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.com', ...args], { cwd, encoding: 'utf8' });
  assert.equal(result.status, 0, `git ${args.join(' ')}: ${result.stderr}`);
  return result.stdout.trim();
};
const SECRETS = {
  bootstrap: 'bootstrapTokenValue12345', bearer: 'bearerTokenValue67890', cookie: 'cookieValueABCDEF', password: 'hunter2hunter2',
  header: 'headerSecretValue999'
};
const logText = [
  'Agent Roundtable http://127.0.0.1:4317',
  `로그인(5분·1회): http://127.0.0.1:4317/#bootstrap=${SECRETS.bootstrap}`,
  `{"event":"request.failed","message":"Authorization: Bearer ${SECRETS.bearer}"}`,
  `Cookie: roundtable=${SECRETS.cookie}; other=1`,
  `{"event":"x","message":"password=${SECRETS.password} user@example.com"}`,
  `GET /api/state?session=${SECRETS.header} agent=codex-1 path=/api/goals`,
  `Authorization: Basic ${SECRETS.header}`,
  `opened http://127.0.0.1:4317/#bootstrap=${SECRETS.bootstrap}2 and set roundtable=${SECRETS.cookie}2 for the browser`
];

test('log lines: login-link tokens, cookies, Authorization, password and e-mail values are masked; paths and agent names stay', () => {
  const masked = logText.map(maskLogLine).join('\n');
  for (const value of Object.values(SECRETS)) assert.equal(masked.includes(value), false, value);
  assert.equal(masked.includes('user@example.com'), false);
  assert.match(masked, /로그인\(5분·1회\): \[redacted\]/);
  assert.match(masked, /#bootstrap=\[redacted\]/);
  assert.match(masked, /roundtable=\[redacted\]/);
  assert.match(masked, /Authorization: \[redacted\]/);
  assert.match(masked, /agent=codex-1 path=\/api\/goals/, 'agent names and paths are kept');
  assert.match(maskLogLine('child exited exit code=1 status=ok'), /exit code=1 status=ok/, 'a plain code=1 is not a secret');
  for (const line of ['invite_code=ab12cd', 'joinCode=654321', 'pairing-code=998877']) assert.match(maskLogLine(line), /=\[redacted\]$/, line);
  assert.match(masked, /Agent Roundtable http:\/\/127\.0\.0\.1:4317/);
});

test('tailLog: last N lines, cap of 500, last-512KB window, control characters flattened, missing file reported', async t => {
  const dir = await tmp(t), file = path.join(dir, 'server.log');
  assert.deepEqual(await tailLog(file), { exists: false, lines: [], truncated: false });
  const target = path.join(dir, 'elsewhere.txt'), link = path.join(dir, 'linked.log');
  await writeFile(target, 'must not be read\n');
  await symlink(target, link);
  assert.deepEqual(await tailLog(link), { exists: false, refused: 'symlink', lines: [], truncated: false }, 'a symbolic link is not followed');
  await writeFile(file, Array.from({ length: 700 }, (_, i) => `line ${i}`).join('\n') + '\n');
  const some = await tailLog(file, { lines: 5 });
  assert.deepEqual(some.lines, ['line 695', 'line 696', 'line 697', 'line 698', 'line 699']);
  assert.equal(some.truncated, true);
  assert.equal((await tailLog(file, { lines: 100000 })).lines.length, 500, 'the cap holds');
  assert.equal((await tailLog(file, { lines: -3 })).lines.length >= 1, true);
  assert.equal((await tailLog(file, { lines: 'x' })).lines.length, 200, 'a non-number falls back to the default');
  await writeFile(file, `a\u0000b\u001b[31mred\nlast\n`);
  assert.deepEqual((await tailLog(file)).lines, ['a b [31mred', 'last']);
  await writeFile(file, 'x'.repeat(5000) + '\n');
  assert.equal((await tailLog(file)).lines[0].length, 2000, 'one line is cut at 2000 characters');
  await writeFile(file, ''.padEnd(600 * 1024, 'y\n'));
  const big = await tailLog(file, { lines: 500 });
  assert.equal(big.truncated, true);
  await writeFile(file, logText.join('\n') + '\n');
  await writeFile(file, 'start\n-----BEGIN PRIVATE KEY-----\nMIIEvQIBADANBgkqhkiG9w0BAQEFAASC\n-----END PRIVATE KEY-----\nend\n');
  assert.deepEqual((await tailLog(file)).lines, ['start', '[redacted-pem]', 'end'], 'a PEM block over several lines is masked as one');
  await writeFile(file, '-----BEGIN PRIVATE KEY-----\nMIIEvQIBADANBgkqhkiG9w0BAQEFAASC\n-----END PRIVATE KEY-----\nafter\n');
  assert.deepEqual((await tailLog(file, { lines: 3 })).lines, ['[redacted-pem]', 'after'], 'a window that starts inside a PEM block masks up to its END');
  assert.deepEqual((await tailLog(file, { lines: 2 })).lines, ['[redacted-pem]', 'after'], 'lines:2 starts at the END line itself');
  await writeFile(file, logText.join('\n') + '\n');
  const text = (await tailLog(file)).lines.join('\n');
  for (const value of Object.values(SECRETS)) assert.equal(text.includes(value), false, `${value} is masked in what the screen receives`);
});

async function origin(t) {
  const root = await tmp(t), bare = path.join(root, 'origin.git'), seed = path.join(root, 'seed'), clone = path.join(root, 'clone');
  await mkdir(seed);
  git(root, 'init', '--bare', '-q', '-b', 'main', bare);
  git(seed, 'init', '-q', '-b', 'main');
  await writeFile(path.join(seed, 'a.txt'), '1\n');
  git(seed, 'add', '-A');
  git(seed, 'commit', '-q', '-m', 'one');
  git(seed, 'remote', 'add', 'origin', bare);
  git(seed, 'push', '-q', 'origin', 'main');
  git(root, 'clone', '-q', bare, clone);
  const push = async text => {
    await writeFile(path.join(seed, 'a.txt'), text);
    git(seed, 'commit', '-q', '-am', text.trim());
    git(seed, 'push', '-q', 'origin', 'main');
    return git(seed, 'rev-parse', 'HEAD');
  };
  return { root, bare, seed, clone, push };
}

test('update check: current, behind (copyable command, no fetch), unknown on a dead remote or a non-repository — and the clone is never changed', async t => {
  const o = await origin(t), head = git(o.clone, 'rev-parse', 'HEAD');
  const same = await checkUpdate({ root: o.clone });
  assert.equal(same.state, 'current');
  assert.equal(same.current, head.slice(0, 7));
  const latest = await o.push('2\n');
  const behind = await checkUpdate({ root: o.clone });
  assert.equal(behind.state, 'behind');
  assert.equal(behind.latest, latest.slice(0, 7));
  assert.equal(behind.command, 'scripts/roundtable-update.sh COMMIT_HASH', 'the newest commit is not offered as a ready-to-run command');
  assert.equal(behind.behind, null, 'the count is unknown while the commit is not local, and nothing is fetched to find out');
  assert.equal(git(o.clone, 'rev-parse', 'HEAD'), head);
  assert.equal(git(o.clone, 'status', '--porcelain'), '');
  assert.throws(() => git(o.clone, 'cat-file', '-e', latest), /cat-file/, 'the new commit object was not downloaded');
  git(o.clone, 'fetch', '-q');
  const counted = await checkUpdate({ root: o.clone });
  assert.equal(counted.behind, 1, 'once the object is local the count is shown');
  assert.equal(counted.ahead, 0);
  git(o.clone, 'remote', 'set-url', 'origin', path.join(o.root, 'gone.git'));
  const dead = await checkUpdate({ root: o.clone });
  assert.equal(dead.state, 'unknown');
  assert.match(dead.reason, /확인하지 못했습니다/);
  assert.equal(dead.command, undefined, 'no command is suggested when the state is unknown');
  const none = await checkUpdate({ root: await tmp(t) });
  assert.equal(none.state, 'unknown');
  assert.match(none.reason, /git 저장소가 아니어서/);
});

test('update check: the release tag is reported with the running commit — none, behind (command), current, annotated, and never fetched', async t => {
  const o = await origin(t), head = git(o.clone, 'rev-parse', 'HEAD');
  assert.deepEqual((await checkUpdate({ root: o.clone })).release, { state: 'none' });
  const latest = await o.push('2\n');
  git(o.seed, 'tag', 'release', latest);
  git(o.seed, 'push', '-q', 'origin', 'refs/tags/release');
  const behind = (await checkUpdate({ root: o.clone })).release;
  assert.deepEqual(behind, { state: 'behind', short: latest.slice(0, 7), command: 'scripts/roundtable-update.sh release' });
  assert.throws(() => git(o.clone, 'cat-file', '-e', latest), /cat-file/, 'nothing was fetched to find out');
  assert.equal(git(o.clone, 'tag', '--list'), '', 'no tag was made locally');
  git(o.seed, 'tag', '-f', '-a', '-m', 'r', 'release', head);
  git(o.seed, 'push', '-q', '-f', 'origin', 'refs/tags/release');
  assert.deepEqual((await checkUpdate({ root: o.clone })).release, { state: 'current', short: head.slice(0, 7) }, 'an annotated tag is read as its commit');
});

test('update check: the release field comes from the git answers (fake runner), and a failing lookup is unknown without breaking the check', async t => {
  const full = 'a'.repeat(40), other = 'b'.repeat(40);
  const answers = tag => async (root, args) => {
    if (args[0] === 'rev-parse') return full;
    if (args.includes('refs/heads/main')) return `${full}\trefs/heads/main`;
    if (args.includes('refs/tags/release')) return tag(args);
    throw new Error(`unexpected ${args.join(' ')}`);
  };
  const same = await checkUpdate({ root: '/x', run: answers(() => `${full}\trefs/tags/release`) });
  assert.deepEqual([same.state, same.release], ['current', { state: 'current', short: 'aaaaaaa' }]);
  const peeled = await checkUpdate({ root: '/x', run: answers(() => `${other}\trefs/tags/release\n${full}\trefs/tags/release^{}`) });
  assert.equal(peeled.release.state, 'current', 'the peeled line is the commit');
  const broken = await checkUpdate({ root: '/x', run: answers(() => { throw new Error('boom'); }) });
  assert.deepEqual([broken.state, broken.release], ['current', { state: 'unknown' }]);
  const junk = await checkUpdate({ root: '/x', run: answers(() => 'not a hash\trefs/tags/release') });
  assert.deepEqual(junk.release, { state: 'none' });
});

test('update check: a checkout ahead of the remote says so and suggests no update command', async t => {
  const o = await origin(t);
  await writeFile(path.join(o.clone, 'b.txt'), 'x\n');
  git(o.clone, 'add', '-A');
  git(o.clone, 'commit', '-q', '-m', 'local only');
  const ahead = await checkUpdate({ root: o.clone });
  assert.equal(ahead.state, 'ahead');
  assert.equal(ahead.command, undefined);
});

function call(web, { path: target, host, headers = {} }) {
  const port = Number(new URL(web.origin).port);
  return new Promise((resolve, reject) => {
    http.get({ host: '127.0.0.1', port, path: target, headers: { Host: host || `127.0.0.1:${port}`, ...headers } }, res => {
      const parts = [];
      res.on('data', c => parts.push(c));
      res.on('end', () => {
        const text = Buffer.concat(parts).toString();
        resolve({ status: res.statusCode, text, json: (() => { try { return JSON.parse(text); } catch { return null; } })() });
      });
    }).on('error', reject);
  });
}

test('routes: local admin reads logs (masked) and the update check; a public host is refused; nothing here can write', async t => {
  const dir = await tmp(t);
  await mkdir(path.join(dir, 'auth'), { mode: 0o700 });
  await writeFile(path.join(dir, 'auth', 'public.json'), JSON.stringify({ publicOrigins: ['https://table.example.com'] }), { mode: 0o600 });
  const store = new Store(), engine = new Engine(store, { adapters: new CliAdapters() });
  const external = await new ExternalAccess({ store, dataDir: dir }).init();
  const web = await startServer({ store, engine, port: 0, defaultCwd: dir, external, dataDir: dir, onDiagnostic: () => {} });
  t.after(async () => {
    external.close();
    await engine.shutdown();
    await web.close();
    store.close();
  });
  const admin = { Authorization: `Bearer ${web.adminToken}` };
  const missing = await call(web, { path: '/api/maintenance/logs', headers: admin });
  assert.equal(missing.status, 200);
  assert.deepEqual([missing.json.exists, missing.json.lines], [false, []]);
  assert.match(missing.json.hint, /로그 파일 없음\(systemd면 journalctl --user -u <서비스>로 보세요\)/);
  const elsewhere = path.join(dir, 'elsewhere.log');
  await writeFile(elsewhere, 'secret-looking content\n');
  await symlink(elsewhere, dataPaths(dir).serverLog);
  const linked = await call(web, { path: '/api/maintenance/logs', headers: admin });
  assert.equal(linked.json.exists, false);
  assert.match(linked.json.hint, /심볼릭 링크라 읽지 않았습니다/);
  assert.equal(linked.text.includes('secret-looking'), false);
  await rm(dataPaths(dir).serverLog);
  await writeFile(dataPaths(dir).serverLog, logText.join('\n') + '\n', { mode: 0o600 });
  const read = await call(web, { path: '/api/maintenance/logs?lines=50', headers: admin });
  assert.equal(read.status, 200);
  assert.equal(read.json.lines.length, logText.length);
  for (const value of Object.values(SECRETS)) assert.equal(read.text.includes(value), false, `${value} never leaves the server`);
  await appendFile(dataPaths(dir).serverLog, 'one more\n');
  assert.equal((await call(web, { path: '/api/maintenance/logs?lines=1', headers: admin })).json.lines[0], 'one more');
  const update = await call(web, { path: '/api/maintenance/update-check', headers: admin });
  assert.equal(update.status, 200);
  assert.ok(['current', 'behind', 'ahead', 'unknown'].includes(update.json.state));
  // a public host is refused before anything is read, even with the admin token
  for (const target of ['/api/maintenance/logs', '/api/maintenance/update-check']) {
    const outside = await call(web, { path: target, host: 'table.example.com', headers: { ...admin, Origin: 'https://table.example.com' } });
    assert.equal(outside.status, 403, target);
    assert.equal(outside.text.includes('[redacted]') || outside.text.includes('line'), false);
  }
  // no token: not served
  assert.notEqual((await call(web, { path: '/api/maintenance/logs' })).status, 200);
  // read-only: other methods are refused
  const post = await new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port: Number(new URL(web.origin).port), path: '/api/maintenance/update-check', method: 'POST',
      headers: { ...admin, 'Content-Type': 'application/json', 'Content-Length': 2 } }, res => { res.resume(); res.on('end', () => resolve(res.statusCode)); });
    req.on('error', reject);
    req.end('{}');
  });
  assert.equal(post, 405);
});

test('a server started without a data folder offers no log view', async t => {
  const dir = await tmp(t);
  const store = new Store(), engine = new Engine(store, { adapters: new CliAdapters() });
  const web = await startServer({ store, engine, port: 0, defaultCwd: dir, onDiagnostic: () => {} });
  t.after(async () => {
    await engine.shutdown();
    await web.close();
    store.close();
  });
  const result = await call(web, { path: '/api/maintenance/logs', headers: { Authorization: `Bearer ${web.adminToken}` } });
  assert.equal(result.status, 403);
});

test('log masking covers port-specific local session cookies',()=>{
  const line=maskLogLine('roundtable-local-4317=SECRET123; roundtable=SECRET456');
  assert.doesNotMatch(line,/SECRET123|SECRET456/);
  assert.match(line,/roundtable-local-4317=\[redacted\]/);
});
