import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { mkdtemp, mkdir, writeFile, readFile, rm, realpath } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { dataDirCommand, shellQuote } from '../src/core/util.js';
import { ExternalAccess, preparePort } from '../src/web/external-access.js';
import { Store } from '../src/core/store.js';
import { renderExternalSetup } from '../public/views/render-external.js';

// 격리 점검에서 운영 앱을 건드리지 않게 하는 명령 문자열과 포트: 종료 명령·준비 파일의 포트·"다시 만들려면" 안내.
const repo = path.join(path.dirname(new URL(import.meta.url).pathname), '..');
const isolated = async t => {
  const dir = await realpath(await mkdtemp(path.join(os.tmpdir(), 'roundtable-ext-cli-')));
  t.after(() => rm(dir, { recursive: true, force: true }));
  await mkdir(path.join(dir, 'auth'), { recursive: true, mode: 0o700 });
  await writeFile(path.join(dir, 'auth', 'public.json'), JSON.stringify({ publicOrigins: ['https://table.example.com'] }), { mode: 0o600 });
  return dir;
};
const cleanEnv = extra => {
  const env = { ...process.env };
  for (const key of Object.keys(env)) if (/^(CODEX_|ROUNDTABLE_)/.test(key)) delete env[key];
  Object.assign(env, { ROUNDTABLE_LANG: 'ko' }, extra);      // 출력 언어는 시험 기기의 로케일에 기대지 않는다
  env.ROUNDTABLE_ENV_FILE = path.join(env.ROUNDTABLE_DATA_DIR || os.tmpdir(), 'none.env');
  return env;
};
const cli = (dir, args, extra = {}) => spawnSync(process.execPath, ['src/cli.js', ...args],
  { cwd: repo, encoding: 'utf8', timeout: 30000, env: cleanEnv({ ROUNDTABLE_DATA_DIR: dir, ...extra }) });

test('the command that points at a data folder carries ROUNDTABLE_DATA_DIR unless it is the operating folder, quoted for the shell', () => {
  const operating = path.join(os.tmpdir(), 'rt-op-folder');
  assert.equal(dataDirCommand(operating, 'node src/cli.js stop', operating), 'node src/cli.js stop');
  assert.equal(dataDirCommand(`${operating}/`, 'node src/cli.js stop', operating), 'node src/cli.js stop', 'the same folder written another way');
  const other = path.join(os.tmpdir(), 'rt iso\'lated $(echo x); `y`');
  const command = dataDirCommand(other, 'node src/cli.js stop', operating);
  assert.equal(command, `ROUNDTABLE_DATA_DIR=${shellQuote(path.resolve(other))} node src/cli.js stop`);
  assert.equal(spawnSync('bash', ['-n', '-c', command]).status, 0, 'valid shell');
  const probe = spawnSync('bash', ['-c', command.replace('node src/cli.js stop', 'printenv ROUNDTABLE_DATA_DIR')], { encoding: 'utf8' });
  assert.equal(probe.stdout.replace(/\n$/, ''), path.resolve(other), 'the folder arrives as one value');
  assert.equal(probe.stderr, '');
});

test('the start output of a server in an isolated folder prints a stop command that names that folder', async t => {
  const dir = await isolated(t);
  const child = spawn(process.execPath, ['src/cli.js', 'serve', '--no-open'],
    { cwd: repo, env: cleanEnv({ ROUNDTABLE_DATA_DIR: dir, ROUNDTABLE_PORT: '0' }), stdio: ['ignore', 'pipe', 'pipe'] });
  t.after(() => { if (child.exitCode === null) child.kill('SIGTERM'); });
  let out = '';
  child.stdout.on('data', chunk => { out += chunk; });
  for (const deadline = Date.now() + 25000; Date.now() < deadline && !out.includes('종료:');) await new Promise(resolve => setTimeout(resolve, 50));
  const line = out.split('\n').find(l => l.startsWith('종료:'));
  assert.equal(line, `종료: ROUNDTABLE_DATA_DIR=${shellQuote(dir)} node src/cli.js stop`);
  assert.match(out, new RegExp(`데이터: ${dir.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}`));
  // that command really stops this server: run it with the folder from the printed line
  const stop = cli(dir, ['stop']);
  assert.equal(stop.status, 0, stop.stderr);
  await new Promise(resolve => child.once('exit', resolve));
});

test('a startup failure prints the error with secret values masked (it goes to server.log)', async t => {
  const dir = await isolated(t), blocker = path.join(dir, 'blocker');
  await writeFile(blocker, 'x');
  for (const args of [['status'], ['serve', '--no-open']]) {
    const result = cli(path.join(blocker, 'password=hunter2cli'), args);
    assert.equal(result.status, 1, args.join(' '));
    assert.equal(result.stderr.includes('hunter2cli'), false, `${args.join(' ')}: ${result.stderr}`);
    assert.match(result.stderr, /ENOTDIR.*password=\[redacted\]/);
  }
});

test('preparePort: this folder\'s running server, then the explicit port, then 4317 only for the operating folder, else an error', () => {
  const operating = path.join(os.tmpdir(), 'rt-op-port'), other = path.join(os.tmpdir(), 'rt-iso-port');
  assert.equal(preparePort({ env: { ROUNDTABLE_PORT: '4400' }, dataDir: other, connectionPort: null, operatingDir: operating }), 4400);
  const warnings = [];
  const warn = m => warnings.push(m);
  assert.equal(preparePort({ env: { ROUNDTABLE_PORT: '4400' }, dataDir: other, connectionPort: 5555, operatingDir: operating, warn }), 5555,
    'the folder\'s live server beats the given port');
  assert.equal(warnings.length, 1, 'and the difference is announced');
  assert.match(warnings[0], /4400.*5555/);
  warnings.length = 0;
  assert.equal(preparePort({ env: { ROUNDTABLE_PORT: '5555' }, dataDir: other, connectionPort: 5555, operatingDir: operating, warn }), 5555);
  assert.deepEqual(warnings, [], 'no warning when they agree');
  assert.equal(preparePort({ env: { ROUNDTABLE_PORT: '4317' }, dataDir: other, connectionPort: 5555, operatingDir: operating }), 5555,
    'a 4317 from local.env never wins over the live port');
  assert.throws(() => preparePort({ env: { ROUNDTABLE_PORT: '4317' }, dataDir: other, connectionPort: null, operatingDir: operating }),
    error => error.status === 400 && /운영 포트 4317은 격리 폴더에 쓸 수 없습니다/.test(error.message));
  assert.equal(preparePort({ env: { ROUNDTABLE_PORT: '4317' }, dataDir: operating, connectionPort: null, operatingDir: operating }), 4317);
  assert.equal(preparePort({ env: {}, dataDir: other, connectionPort: 5555, operatingDir: operating }), 5555);
  assert.equal(preparePort({ env: { ROUNDTABLE_PORT: '0' }, dataDir: other, connectionPort: 5555, operatingDir: operating }), 5555,
    'port 0 means "any port", not a port');
  assert.equal(preparePort({ env: {}, dataDir: operating, connectionPort: null, operatingDir: operating }), 4317, 'the operating folder keeps its default');
  for (const env of [{}, { ROUNDTABLE_PORT: '0' }, { ROUNDTABLE_PORT: 'abc' }, { ROUNDTABLE_PORT: '70000' }]) {
    assert.throws(() => preparePort({ env, dataDir: other, connectionPort: null, operatingDir: operating }), error => error.status === 400
      && /ROUNDTABLE_PORT=<서버 포트>/.test(error.message), JSON.stringify(env));
  }
});

test('the CLI prepare in an isolated folder never points at the operating port: error, the running server\'s port, or the given port', async t => {
  const dir = await isolated(t);
  const without = cli(dir, ['external', 'prepare']);
  assert.notEqual(without.status, 0);
  assert.match(without.stderr, /실행 중인 서버를 찾지 못했습니다/);
  assert.equal((await readFile(path.join(dir, 'auth', 'public.json'), 'utf8')).length > 0, true);
  assert.equal(spawnSync('test', ['-e', path.join(dir, 'external-access')]).status, 1, 'nothing was written');
  const zero = cli(dir, ['external', 'prepare'], { ROUNDTABLE_PORT: '0' });
  assert.notEqual(zero.status, 0, 'port 0 is not a port');
  const given = cli(dir, ['external', 'prepare'], { ROUNDTABLE_PORT: '4400' });
  assert.equal(given.status, 0, given.stderr);
  const yml = JSON.parse(given.stdout.slice(0, given.stdout.indexOf('\n}') + 2)).config;
  assert.match(await readFile(yml, 'utf8'), /service: http:\/\/127\.0\.0\.1:4400/);
  assert.equal((await readFile(yml, 'utf8')).includes(':4317'), false, 'not the operating port');
  // with a running server of this folder the port is read from it
  await rm(path.join(dir, 'external-access'), { recursive: true, force: true });
  const child = spawn(process.execPath, ['src/cli.js', 'serve', '--no-open'],
    { cwd: repo, env: cleanEnv({ ROUNDTABLE_DATA_DIR: dir, ROUNDTABLE_PORT: '0' }), stdio: ['ignore', 'pipe', 'ignore'] });
  t.after(() => { if (child.exitCode === null) child.kill('SIGTERM'); });
  let out = '';
  child.stdout.on('data', chunk => { out += chunk; });
  for (const deadline = Date.now() + 25000; Date.now() < deadline && !out.includes('종료:');) await new Promise(resolve => setTimeout(resolve, 50));
  const port = Number(new URL(/Agent Roundtable (http:\/\/\S+)/.exec(out)[1]).port);
  const running = cli(dir, ['external', 'prepare']);
  assert.equal(running.status, 0, running.stderr);
  assert.match(await readFile(JSON.parse(running.stdout.slice(0, running.stdout.indexOf('\n}') + 2)).config, 'utf8'),
    new RegExp(`service: http://127\\.0\\.0\\.1:${port}\\b`));
  cli(dir, ['stop']);
  await new Promise(resolve => child.once('exit', resolve));
});

test('files that already exist are not overwritten and the result says how to make them again, in the CLI output and on the screen', async t => {
  const dir = await isolated(t);
  const make = async () => {
    const access = await new ExternalAccess({ store: new Store(), dataDir: dir }).init();
    try {
      return await access.prepareFiles({ port: 4400 });
    } finally {
      access.close();
    }
  };
  const first = await make();
  assert.equal(first.hint, null, 'nothing to say the first time');
  const second = await make();
  assert.equal(second.written.length, 0);
  assert.equal(second.skipped.length, 2);
  assert.match(second.hint, /이미 있는 파일은 덮어쓰지 않았습니다\(roundtable\.yml, .*\.plist\)\. 새 이름·새 내용으로 다시 만들려면 그 파일을 지운 뒤 다시 실행하세요\./);
  assert.equal(second.hint.includes(dir), false, 'file names only, no folder path');
  const output = cli(dir, ['external', 'prepare'], { ROUNDTABLE_PORT: '4400' });
  assert.match(output.stdout, /다시 만들려면 그 파일을 지운 뒤 다시 실행하세요\./);
  const state = { state: 'on', origins: ['https://table.example.com'], login: { names: [], users: 0 } };
  const html = renderExternalSetup(state,
    { open: true, step: 3, prepared: { ...second, commands: second.commands } });
  assert.match(html, /warning-box" role="status">이미 있는 파일은 덮어쓰지 않았습니다/);
  const quiet = renderExternalSetup(state, { open: true, step: 3, prepared: { ...first, commands: first.commands } });
  assert.equal(/warning-box" role="status">이미 있는/.test(quiet), false);
});
