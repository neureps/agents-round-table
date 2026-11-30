import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, writeFile, mkdir, rm, readFile, readdir } from 'node:fs/promises';
import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync, realpathSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const SCRIPT = new URL('../scripts/start-server.sh', import.meta.url).pathname;
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
// 가짜 서버: src/cli.js가 받은 환경 변수 이름과 자신의 부모·그룹을 파일에 적고 잠깐 산다(진짜 서버를 띄우지 않는다).
async function rig(t) {
  const root = await mkdtemp(path.join(os.tmpdir(), 'rt-start-')), release = path.join(root, 'release-abc1234-x');
  await mkdir(path.join(release, 'src'), { recursive: true });t.after(() => rm(root, { recursive: true, force: true }));
  const fake = path.join(root, 'fake-node');
  await writeFile(path.join(release, 'src', 'cli.js'), `import { writeFileSync } from 'node:fs';writeFileSync(${JSON.stringify(path.join(root, 'child.json'))}, JSON.stringify({ args: process.argv.slice(2), cwd: process.cwd(), env: Object.keys(process.env), ppid: process.ppid, values: { ROUNDTABLE_X: process.env.ROUNDTABLE_X, SSH_AUTH_SOCK: process.env.SSH_AUTH_SOCK } }));setTimeout(() => {}, Number(process.env.FAKE_LIFE_MS || 1500));`);
  const run = (env = {}) => spawnSync('/bin/bash', [SCRIPT, release, path.join(root, 'server.log'), process.execPath], { encoding: 'utf8', env: { PATH: process.env.PATH, HOME: root, ...env } });
  const child = async () => { for (let i = 0; i < 60 && !existsSync(path.join(root, 'child.json')); i++) await sleep(100);return JSON.parse(readFileSync(path.join(root, 'child.json'), 'utf8')); };
  return { root, release, run, child };
}

test('start-server starts the server from the release folder, detached, and does not pass the agent session variables on; other variables (PATH, SSH agent, ROUNDTABLE_) arrive', async t => {
  const r = await rig(t);
  const out = r.run({ ROUNDTABLE_X: 'keep', SSH_AUTH_SOCK: '/sock', CLAUDE_CODE_SESSION_ID: 'secret-session', CLAUDE_CODE_MESSAGING_TOKEN: 'tok', CLAUDE_CODE_MESSAGING_SOCKET: '/x', CLAUDECODE: '1', CLAUDE_PID: '9', CLAUDE_EFFORT: 'high', AI_AGENT: 'x' });
  assert.equal(out.status, 0, out.stderr);
  const child = await r.child();
  assert.deepEqual(child.args, ['serve', '--no-open']);assert.equal(child.cwd, realpathSync(r.release));
  for (const name of ['CLAUDE_CODE_SESSION_ID', 'CLAUDE_CODE_MESSAGING_TOKEN', 'CLAUDE_CODE_MESSAGING_SOCKET', 'CLAUDECODE', 'CLAUDE_PID', 'CLAUDE_EFFORT', 'AI_AGENT']) assert.ok(!child.env.includes(name), `${name} is not passed to the server`);
  assert.ok(child.env.includes('PATH') && child.env.includes('HOME'));assert.equal(child.values.ROUNDTABLE_X, 'keep');assert.equal(child.values.SSH_AUTH_SOCK, '/sock');
  assert.equal(child.ppid === process.pid, false, 'not our child');
});

test('start-server returns at once (the server keeps running without the caller) and a bad folder stops early with status 2', async t => {
  const r = await rig(t);
  const started = Date.now(), out = r.run();assert.equal(out.status, 0);assert.ok(Date.now() - started < 3000, 'does not wait for the server');
  await r.child();
  const bad = spawnSync('/bin/bash', [SCRIPT, '/no/such/dir', '/tmp/x.log'], { encoding: 'utf8' });assert.equal(bad.status, 2);
  assert.match(bad.stderr, /중단/);
});

// 2026-11-29: 부르는 셸의 프로세스 그룹에 start-server.sh의 bash가 남아 호출자의 출력을 서버가 끝날 때까지 붙들었다.
test('start-server leaves no launcher process behind: the caller gets its output back and the server is nobody\'s child', async t => {
  const r = await rig(t);
  const started = Date.now(), out = r.run({ FAKE_LIFE_MS: '6000' }), took = Date.now() - started;
  assert.equal(out.status, 0, out.stderr);assert.ok(took < 3000, `returned after ${took} ms while the server lives 6000 ms`);
  await r.child();
  const left = spawnSync('ps', ['-axo', 'command='], { encoding: 'utf8' }).stdout.split('\n').filter(line => line.includes(SCRIPT) && line.includes(r.release));
  assert.deepEqual(left, []);
});

test('start-server no longer uses launchd; the deploy script drops an old keep-alive job only where launchctl exists and no LaunchAgent plist is installed, and its deploy lock does not share a variable with the archive lock', async () => {
  const script = readFileSync(SCRIPT, 'utf8').replace(/^#.*$/gm, '');
  assert.doesNotMatch(script, /launchctl/);
  const deploy = readFileSync(new URL('../scripts/deploy-release.sh', import.meta.url), 'utf8');
  assert.match(deploy, /command -v launchctl >\/dev\/null 2>&1 && \{ \[ -f .*LaunchAgents.*\.plist" \] \|\| launchctl remove /);
  assert.match(deploy, /DEPLOY_LOCK=.*deploy\.lock/);assert.match(deploy, /trap 'rm -f "\$DEPLOY_LOCK"' EXIT/);assert.doesNotMatch(deploy, /trap 'rm -f "\$LOCK"'/);
  assert.ok(deploy.indexOf('launchctl remove') < deploy.indexOf('start-server.sh'), 'the old job is removed before the new server starts');
  const plist = readFileSync(new URL('../config/launchd/com.roundtable.server.plist.example', import.meta.url), 'utf8');
  assert.match(plist, /macOS 전용 예시/);assert.match(plist, /<key>KeepAlive<\/key><false\/>/);
  assert.match(readFileSync(new URL('../docs/RUNNING.md', import.meta.url), 'utf8'), /서버를 launchd가 소유하게 하기 — 나중에 고려 \(macOS 전용, 지금은 쓰지 않음\)/);
});
