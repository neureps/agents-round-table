import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, writeFile, chmod, rm } from 'node:fs/promises';
import { spawnSync } from 'node:child_process';
import path from 'node:path';
import os from 'node:os';
import { parseLocalEnv, loadLocalEnv, localEnvPath } from '../src/core/local-env.js';

const posix = process.platform !== 'win32';
async function envFile(t, text, mode = 0o600) {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'roundtable-env-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'local.env');
  await writeFile(file, text);
  await chmod(file, mode);
  return file;
}
function load(file, env = {}) {
  const warnings = [];
  // 경고의 언어는 시험 기기의 로케일에 기대지 않는다.
  const spoken = env.ROUNDTABLE_LANG;env.ROUNDTABLE_LANG ??= 'ko';
  const result = loadLocalEnv({ env, file, warn: message => warnings.push(message) });
  if (spoken === undefined) delete env.ROUNDTABLE_LANG;
  return { env, warnings, result };
}

test('parser skips comments and blanks, trims spaces, keeps quotes and equals signs in values, and reports invalid lines by number', () => {
  const { entries, invalid } = parseLocalEnv([
    '# 주석', '', '  ROUNDTABLE_PORT = 4427  ', 'ROUNDTABLE_DATA_DIR="/a b"', 'ROUNDTABLE_X=a=b', 'not a pair', '=novalue', '1BAD=x', 'ROUNDTABLE_EMPTY='
  ].join('\r\n'));
  assert.deepEqual(entries, [['ROUNDTABLE_PORT', '4427'], ['ROUNDTABLE_DATA_DIR', '"/a b"'], ['ROUNDTABLE_X', 'a=b'], ['ROUNDTABLE_EMPTY', '']]);
  assert.deepEqual(invalid, [6, 7, 8]);
});

test('a missing file is silent and the default path is under ~/.config/agent-roundtable', () => {
  const { warnings, result } = load('/nonexistent/roundtable/local.env');
  assert.deepEqual(warnings, []);
  assert.equal(result.found, false);
  assert.equal(localEnvPath({}), path.join(os.homedir(), '.config', 'agent-roundtable', 'local.env'));
  assert.equal(localEnvPath({ ROUNDTABLE_ENV_FILE: 'relative/x.env' }), path.resolve('relative/x.env'));
});

test('values fill unset variables only: the real environment wins, an empty value counts as set', async t => {
  const file = await envFile(t, 'ROUNDTABLE_PORT=4427\nROUNDTABLE_NODE=/opt/node\nROUNDTABLE_NO_TUNNEL=1\n');
  const { env, warnings, result } = load(file, { ROUNDTABLE_PORT: '5000', ROUNDTABLE_NODE: '' });
  assert.equal(env.ROUNDTABLE_PORT, '5000');
  assert.equal(env.ROUNDTABLE_NODE, '');
  assert.equal(env.ROUNDTABLE_NO_TUNNEL, '1');
  assert.deepEqual(result.loaded, ['ROUNDTABLE_NO_TUNNEL']);
  assert.deepEqual(warnings, []);
});

test('keys outside ROUNDTABLE_ are ignored with a warning that names the keys but not the values', async t => {
  const file = await envFile(t, 'PATH=/evil\nNODE_OPTIONS=--inspect\nROUNDTABLE_PORT=4427\n');
  const { env, warnings } = load(file);
  assert.equal(env.PATH, undefined);
  assert.equal(env.NODE_OPTIONS, undefined);
  assert.equal(env.ROUNDTABLE_PORT, '4427');
  assert.equal(warnings.length, 1);
  assert.match(warnings[0], /PATH, NODE_OPTIONS/);
  assert.doesNotMatch(warnings[0], /evil|inspect/);
});

test('invalid lines are reported by number without echoing their text', async t => {
  const file = await envFile(t, 'ROUNDTABLE_PORT=4427\nsecret-looking line\n');
  const { warnings } = load(file);
  assert.equal(warnings.length, 1);
  assert.match(warnings[0], /줄 번호 2/);
  assert.doesNotMatch(warnings[0], /secret-looking/);
});

test('a file that is not 0600 is read but warned about once', { skip: !posix }, async t => {
  const loose = await envFile(t, 'ROUNDTABLE_PORT=4427\n', 0o644);
  const first = load(loose);
  assert.equal(first.env.ROUNDTABLE_PORT, '4427');
  assert.equal(first.warnings.length, 1);
  assert.match(first.warnings[0], /0600/);
  const strict = await envFile(t, 'ROUNDTABLE_PORT=4427\n', 0o600);
  assert.deepEqual(load(strict).warnings, []);
});

test('the shell loader follows the same rules as the Node loader', { skip: !posix }, async t => {
  const file = await envFile(t, '# 설정\nROUNDTABLE_PORT = 4427\nROUNDTABLE_DATA_DIR=/a b\nPATH=/evil\nROUNDTABLE_NODE=/from/file\n');
  const script = 'source scripts/local-env.sh; load_local_env; printf "%s|%s|%s|%s" "$ROUNDTABLE_PORT" "$ROUNDTABLE_DATA_DIR" "$ROUNDTABLE_NODE" "$PATH"';
  const run = (envOverride = {}) => spawnSync('/bin/bash', ['-c', script], {
    cwd: path.join(import.meta.dirname, '..'), encoding: 'utf8', env: { PATH: '/usr/bin:/bin', HOME: os.homedir(), ROUNDTABLE_ENV_FILE: file, ...envOverride }
  });
  const result = run({ ROUNDTABLE_NODE: '/from/env' });
  assert.equal(result.stdout, '4427|/a b|/from/env|/usr/bin:/bin');
  assert.match(result.stderr, /PATH/);
  assert.doesNotMatch(result.stderr, /evil/);
  const missing = run({ ROUNDTABLE_ENV_FILE: path.join(path.dirname(file), 'none.env') });
  assert.equal(missing.stderr, '');
  await chmod(file, 0o644);
  assert.match(run().stderr, /0600/);
});

test('the CLI reads the file before any command, and a real environment variable still wins', async t => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'roundtable-env-cli-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'local.env');
  await writeFile(file, `ROUNDTABLE_DATA_DIR=${path.join(dir, 'from-file')}\n`);
  await chmod(file, 0o600);
  const run = extra => spawnSync(process.execPath, ['src/cli.js', 'status'], {
    cwd: path.join(import.meta.dirname, '..'), encoding: 'utf8', env: { PATH: process.env.PATH, HOME: dir, ROUNDTABLE_ENV_FILE: file, ...extra }
  });
  assert.match(run().stderr, new RegExp(path.join(dir, 'from-file', 'connection.json').replace(/[.*+?^${}()|[\]\\]/g, '\\$&')));
  assert.match(run({ ROUNDTABLE_DATA_DIR: path.join(dir, 'from-env') }).stderr, /from-env/);
});
