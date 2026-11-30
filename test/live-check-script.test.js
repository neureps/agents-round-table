import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import net from 'node:net';
import { mkdtemp, readFile, readdir, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const script = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'scripts', 'dev', 'wo5-live-check.sh');
const run = async (args, env = {}) => {
  const tmp = await mkdtemp(path.join(os.tmpdir(), 'roundtable-livecheck-test-'));
  try {
    const result = spawnSync('bash', [script, ...args], { env: { ...process.env, TMPDIR: tmp, ...env }, encoding: 'utf8', timeout: 20000 });
    return { ...result, left: await readdir(tmp) };
  } finally {
    await rm(tmp, { recursive: true, force: true });
  }
};

test('the live-check script is valid shell and documents exactly three commands for the user', async () => {
  assert.equal(spawnSync('bash', ['-n', script]).status, 0);
  const text = await readFile(script, 'utf8');
  const header = text.split('\n').slice(0, 14).join('\n');
  assert.deepEqual([...header.matchAll(/^#\s+scripts\/dev\/wo5-live-check\.sh (host|next|finish)\s/gm)].map(m => m[1]), ['host', 'next', 'finish']);
});

test('without a running isolated server next, status and finish change nothing and say what to do', async () => {
  for (const command of ['next', 'status']) {
    const result = await run([command]);
    assert.notEqual(result.status, 0, command);
    assert.match(result.stderr, /host를 실행하세요/);
    assert.deepEqual(result.left, [], 'nothing was created');
  }
  const finish = await run(['finish']);
  assert.equal(finish.status, 0);
  assert.match(finish.stdout, /정리할 격리 서버가 없습니다/);
  assert.equal((await run([])).status, 1, 'no command: usage');
  assert.match((await run(['bogus'])).stderr, /사용:/);
});

test('the model-calling stage never runs without both the approval variable and the flag', async () => {
  for (const [args, env] of [[['model-check'], {}], [['model-check', '--approved'], {}], [['model-check'], { ROUNDTABLE_LIVE_MODEL: 'approved' }],
    [['model-check', '--approved'], { ROUNDTABLE_LIVE_MODEL: 'yes' }]]) {
    const result = await run(args, env);
    assert.equal(result.status, 2, JSON.stringify([args, env]));
    assert.match(result.stdout, /사용자의 명시적 승인 없이는 실행하지 않습니다/);
    assert.deepEqual(result.left, []);
  }
  const approved = await run(['model-check', '--approved'], { ROUNDTABLE_LIVE_MODEL: 'approved' });
  assert.match(approved.stderr, /host를 실행하세요/, 'even approved it needs the isolated server first');
});

test('the script keeps to the isolated instance: no addresses or tokens, production data and port guarded, only the temp folder is removed', async () => {
  const text = await readFile(script, 'utf8');
  const withoutWildcard = text.replaceAll('0.0.0.0', '');
  assert.equal(/\b\d{1,3}\.\d{1,3}\.\d{1,3}\.\d{1,3}\b/.test(withoutWildcard), false, 'no IP address in the script (only the wildcard bind)');
  assert.equal(/[A-Za-z0-9_-]{32,}/.test(text.replace(/[^\n]*\$\{?[A-Z_]+\}?[^\n]*/g, '')), false, 'no token-like literal');
  assert.match(text, /\[ "\$data" != "\$PRODUCTION_DATA" \]/, 'the production data folder is refused');
  assert.match(text, /\[ "\$p_res" != 4317 \]/, 'ports that clash with the production port are refused');
  for (const line of text.split('\n').filter(l => /rm -rf/.test(l))) assert.match(line, /\$DATA|\$data/, 'rm -rf only ever targets the temporary data folder');
  assert.match(text, /case "\$DATA" in "\$STATE_DIR"\/data\.\*\)/, 'and only inside the temporary state folder');
  assert.match(text, /ROUNDTABLE_DATA_DIR="\$data" ROUNDTABLE_PORT=0/, 'the server uses the temporary folder and a temporary port');
  assert.match(text, /-u CODEX_APP_TOOLS_PIPE_PATH -u CODEX_THREAD_ID/, 'no app context leaks into the isolated server');
  assert.equal(/printf[^\n]*\$TOKEN|echo[^\n]*\$TOKEN|say[^\n]*\$TOKEN/.test(text), false, 'the token is never printed');
});

test('the isolated server reads no operator settings: empty env file, no inherited ROUNDTABLE_* variables, no token on a command line', async () => {
  const text = await readFile(script, 'utf8');
  const start = text.slice(text.indexOf('start_server() {'), text.indexOf('mdns_check() {'));
  assert.match(start, /ROUNDTABLE_ENV_FILE="\$EMPTY_ENV"/, 'start_server points the settings file at an empty one');
  assert.match(start, /: >"\$EMPTY_ENV"/, 'which is really empty');
  assert.match(start, /grep -o '\^ROUNDTABLE_\[A-Z_\]\*'/, 'the ROUNDTABLE_* variables of the calling terminal are dropped');
  assert.match(start, /env "\$\{unset_args\[@\]\}"/);
  assert.equal(/-H "Authorization: Bearer/.test(text), false, 'no bearer token as a curl argument (ps would show it)');
  assert.match(text, /write_auth\(\) \{ \( umask 077; printf 'Authorization: Bearer %s\\n' "\$1" >"\$AUTH_HEADER" \); \}/, 'the header file is written 0600');
  assert.equal((text.match(/-H "@\$AUTH_HEADER"/g) || []).length >= 3, true, 'every authenticated call reads the header file');
  assert.match(text, /rm -f "\$STATE" "\$STATE_DIR\/pid" "\$AUTH_HEADER" "\$EMPTY_ENV"/, 'finish removes both files');
});

test('the join window uses port 4321 when it is free (so a Tailscale search can find it) and says so when it is not', async t => {
  const text = await readFile(script, 'utf8');
  assert.match(text, /if port_free 4321; then p_join=4321; join_mode=fixed; else p_join="\$\(free_port\)"; join_mode=random; fi/);
  assert.match(text, /Tailscale 탐색: 가능 — 참가 받기를 4321 포트로 열었습니다/);
  assert.match(text, /Tailscale 탐색: 확인할 수 없음 — 4321 포트가 사용 중이라 임의 포트로 열었습니다\. 이번에는 직접 입력으로 진행하세요\./);
  assert.match(text, /api POST \/api\/join\/open "\{\\"port\\":\$P_JOIN\}"/, 'a restart opens the window on the same port');
  const fn = text.match(/^port_free\(\) \{[^\n]*\}$/m)[0];
  const check = port => spawnSync('bash', ['-c', `${fn}\nport_free ${port}`], { encoding: 'utf8' }).status;
  const server = net.createServer();
  await new Promise(resolve => server.listen(0, '0.0.0.0', resolve));
  t.after(() => server.close());
  const busy = server.address().port;
  assert.equal(check(busy), 1, 'a port that is in use is reported as not free');
  const probe = net.createServer();
  await new Promise(resolve => probe.listen(0, '0.0.0.0', resolve));
  const free = probe.address().port;
  await new Promise(resolve => probe.close(resolve));
  assert.equal(check(free), 0, 'a free port is reported as free');
});

test('the state file never holds the token, loading it does not export its values, and the production folders of both platforms are refused', async () => {
  const text = await readFile(script, 'utf8');
  assert.equal(/\bTOKEN\b/.test(text), false, 'no TOKEN variable anywhere: the token lives only in the 0600 header file');
  assert.equal(/set -a/.test(text), false, 'state values are not exported to child processes');
  assert.match(text, /\[ "\$data" != "\$PRODUCTION_DATA" \] && \[ "\$data" != "\$PRODUCTION_DATA_LINUX" \]/);
  assert.match(text, /PRODUCTION_DATA_LINUX="\$HOME\/\.local\/share\/agent-roundtable"/);
  const header = text.split('\n').slice(0, 16).join('\n');
  assert.match(header, /토큰은 0600 헤더 파일에만/, 'the comment says what the script really does');
});

test('only the repository server process is ever killed, and the scheduled restart is recorded and stopped', async () => {
  const text = await readFile(script, 'utf8');
  const kills = text.split('\n').filter(l => /\bkill "\$PID"/.test(l));
  assert.equal(kills.length, 2, 'outage and finish are the only places that stop the server');
  for (const line of kills) assert.match(line, /is_server/, 'guarded by the command-line check');
  assert.match(text, /ps -p "\$1" -o command= 2>\/dev\/null \| grep -q 'src\/cli\.js serve'/);
  assert.match(text, /bash -c 'sleep "\$1"; exec "\$2" _restart' _ "\$OUTAGE_SECONDS" "\$SELF"/, 'the path is an argument, not part of the shell text');
  assert.match(text, /echo \$! >"\$RESTART_PID"/);
  const stopCalls = text.split('\n').filter(l => /^\s*stop_restart$/.test(l)).length;
  assert.equal(stopCalls >= 3, true, 'host start, outage and finish clear a leftover restart');
  // behaviour: a recorded sleeper is ended, an unrelated pid is not touched, and the guard rejects a foreign process
  const dir = await mkdtemp(path.join(os.tmpdir(), 'roundtable-livecheck-fn-'));
  try {
    const pick = name => text.match(new RegExp(`^${name}\\(\\) \\{[\\s\\S]*?^\\}$`, 'm'))[0];
    const program = `RESTART_PID="${dir}/restart.pid"\n${pick('is_server')}\n${pick('stop_restart')}
      bash -c 'sleep 300; : _restart' & sleeper=$!; echo $sleeper >"$RESTART_PID"
      sleep 300 & other=$!
      stop_restart
      sleep 0.3
      kill -0 $sleeper 2>/dev/null && echo sleeper-alive || echo sleeper-gone
      kill -0 $other 2>/dev/null && echo other-alive || echo other-gone
      [ -f "$RESTART_PID" ] && echo file-left || echo file-removed
      is_server $other && echo guard-wrong || echo guard-rejects
      is_server 0 && echo zero-wrong || echo zero-rejected
      kill $other 2>/dev/null; wait 2>/dev/null; true`;
    const out = spawnSync('bash', ['-c', program], { encoding: 'utf8', timeout: 10000 }).stdout.trim().split('\n');
    assert.deepEqual(out, ['sleeper-gone', 'other-alive', 'file-removed', 'guard-rejects', 'zero-rejected']);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
