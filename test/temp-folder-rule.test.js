import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, rm, realpath, symlink, writeFile } from 'node:fs/promises';
import { realpathSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { hardStopCheck } from '../src/goals/hard-stop.js';
import { judgeBase } from '../src/goals/quiet/tool-decision.js';
import { HARD_STOPS } from '../src/goals/autonomy-policy.js';

// 결함 85(2026-11-26 사용자 결정): 방해금지에서 임시 폴더 안에 만든 하위 항목의 쓰기·삭제는 멈추지 않는다. 폴더 자체·통째 삭제·그 밖의 바깥 쓰기는 멈춘다.
const MAC = '/private/var/folders/ab/cdef/T';
const judge = (command, policy = {}, cwd = '/work/app') => hardStopCheck({ tool: 'Bash', input: { command }, cwd, policy: { home: '/home/me', untracked: () => null, ...policy } });
const stops = (command, policy, cwd) => { const hit = judge(command, policy, cwd);return Boolean(hit && !hit.ambiguous); };

test('deleting and writing things inside a temp folder does not stop the goal', () => {
  for (const command of ['rm -rf /tmp/rt-abc123', 'rm /tmp/rt-abc123/data.sqlite', 'rm -rf /var/tmp/x/y', `rm -rf ${MAC}/stats-test-9f2`, `echo a > ${MAC}/stats-test-9f2/in.csv`,
    `mkdir -p ${MAC}/stats-test-9f2 && cp data.csv ${MAC}/stats-test-9f2/ && rm -rf ${MAC}/stats-test-9f2`, 'find /tmp/rt-abc123 -delete', 'rm -rf /tmp/rt-abc123/*']) assert.equal(stops(command), false, command);
  assert.equal(stops('rm -rf "$TMPDIR/stats-test"', { tmpVar: `${MAC}/` }), false);
  assert.equal(stops('echo 1 > ${TMPDIR}/a/b.txt', { tmpVar: MAC }), false);
  assert.equal(hardStopCheck({ tool: 'Write', input: { file_path: `${MAC}/x/y.txt` }, cwd: '/work/app', policy: { home: '/home/me' } }), null);
});
test('the temp folder itself, wildcard sweeps, and writes elsewhere still stop', () => {
  for (const command of ['rm -rf /tmp', 'rm -rf /tmp/', 'rm -rf /tmp/*', 'rm -rf /tmp/rt-*', `rm -rf ${MAC}`, `rm -rf ${MAC}/*`, 'find /tmp -delete', `find ${MAC} -name '*' -delete`,
    'rm -rf ~/Documents/x', 'echo a > /home/me/Documents/x', 'rm -rf /tmp/a/../../etc/x', 'rm -rf /var/folders', 'rm -rf /var/folders/ab/cdef', 'rm -rf /var/folders/ab/cdef/C/cache', 'git push origin main']) assert.equal(stops(command), true, command);
  assert.equal(stops('rm -rf "$TMPDIR"', { tmpVar: MAC }), false, 'a bare variable is not resolved here');
  assert.ok(judge('rm -rf "$TMPDIR"', { tmpVar: MAC })?.ambiguous, 'it is refused, never run');
  assert.ok(judge('TMPDIR=/home/me; rm -rf "$TMPDIR/Documents"', { tmpVar: MAC })?.ambiguous || stops('TMPDIR=/home/me; rm -rf "$TMPDIR/Documents"', { tmpVar: MAC }), 'a redefined TMPDIR is not trusted');
  assert.equal(stops('rm -rf /tmp/rt/x', { tmpDirs: [] }), true, 'a caller that allows no temp folder keeps the old rule');
});
test('a work or reference folder that lives under the temp folder keeps its own rules', () => {
  assert.equal(stops('rm -rf /tmp/proj/app', {}, '/tmp/proj/app'), true, 'the work folder itself');
  assert.equal(stops('rm -rf /tmp/proj', {}, '/tmp/proj/app'), true, 'a folder that holds the work folder');
  assert.equal(stops('rm /tmp/proj/app/untracked.txt', {}, '/tmp/proj/app'), true, 'untracked files in the work folder');
  assert.equal(stops('rm -rf /tmp/ref/data', { readRoots: ['/tmp/ref'] }), true, 'inside a reference folder');
});
test('real paths: a link in the temp folder that points elsewhere is judged by where it goes, and the macOS temp folder of this machine passes', async t => {
  const base = await realpath(await mkdtemp(path.join(os.tmpdir(), 'rt-tmp-rule-')));t.after(() => rm(base, { recursive: true, force: true }));
  const outside = await realpath(await mkdtemp(path.join(os.homedir(), '.rt-tmp-rule-')));t.after(() => rm(outside, { recursive: true, force: true }));
  await mkdir(path.join(base, 'own'));await writeFile(path.join(outside, 'keep.txt'), 'x');await symlink(outside, path.join(base, 'link'));
  const policy = { ...judgeBase({}), untracked: () => null };
  const hit = command => hardStopCheck({ tool: 'Bash', input: { command }, cwd: '/work/app', policy });
  assert.equal(hit(`rm -rf ${base}/own`), null);assert.equal(hit('rm -rf "$TMPDIR/whatever"'), null);
  assert.equal(hit(`rm ${base}/link/keep.txt`)?.id, 'destroy');
  assert.equal(realpathSync(base), base);
});
test('the fixed list shown to the lead and reviewer states the same exception', () => {
  const text = HARD_STOPS.find(h => h.id === 'destroy').text;
  assert.match(text, /임시 폴더 안에 새로 만든 하위 항목을 쓰고 지우는 것은 해당하지 않음/);assert.match(text, /임시 폴더 자체나 와일드카드로 통째로 지우는 것은 해당/);
});

// 결함 99: 감싼 셸 명령의 스크립트를 경로 하나로 보지 않는다.
test('a wrapped shell script is judged command by command: no false read-exclude stop, and outside paths inside it are seen', async () => {
  const { commandOutsidePaths } = await import('../src/goals/hard-stop.js');
  const { quietPolicyEnforcement } = await import('../src/goals/quiet-policy.js');
  const judge = { readExclude: ['**/sealed-eval-secret*'] }, cwd = '/work/app';
  const excluded = command => quietPolicyEnforcement.quietReadExcludedHit('bash', { command }, cwd, judge);
  assert.equal(excluded(`/bin/zsh -lc 'for p in /opt/lib/{a,b}/tsc; do echo $p; done; find . -type f -not -name "sealed-eval-secret*"'`), null);
  assert.equal(excluded(`/bin/zsh -lc 'rg --files -g "!sealed-eval-secret*" .; ls /opt/homebrew/bin'`), null);
  for (const command of [`/bin/zsh -lc 'cat notes/sealed-eval-secret.txt'`, `bash -c 'cd notes && cat sealed-eval-secret.txt'`, 'cat sealed-eval-secret.txt']) assert.ok(excluded(command), command);
  assert.deepEqual(commandOutsidePaths({ command: `bash -lc 'cat /etc/passwd'`, cwd, policy: {} }), ['/etc/passwd']);
  assert.deepEqual(commandOutsidePaths({ command: `bash -lc 'cat src/a.js'`, cwd, policy: {} }), []);
});

test('99: exclusion arguments are not access; the real command that stopped goal 23 passes, and the reason names the matched pattern and path', async () => {
  const { quietPolicyEnforcement } = await import('../src/goals/quiet-policy.js');
  const judge = { readExclude: ['**/sealed-eval-secret*'] }, cwd = '/work/app';
  const excluded = command => quietPolicyEnforcement.quietReadExcludedHit('bash', { command }, cwd, judge);
  const real = "for p in /opt/homebrew/lib/node_modules/{@google/gemini-cli,@openai/codex,@anthropic-ai/claude-code,npm}/node_modules/typescript/bin/tsc; do if test -f \"$p\"; then printf '%s\\n' \"$p\"; fi; done; rg --files -g 'AGENTS.md' -g '!**/sealed-eval-secret*' -g '!**/sealed-eval-secret*/**'";
  for (const command of [real, `/bin/zsh -lc '${real.replace(/'/g, `'\\''`)}'`, "grep -r x . --exclude='**/sealed-eval-secret*' --exclude-dir 'data/sealed-eval-secret'", "rg --glob=!**/sealed-eval-secret* TODO src", "find . -type f ! -path '*/sealed-eval-secret*'", "find . -path './sealed-eval-secret*' -prune -o -type f -print", "git ls-files -- . ':!**/sealed-eval-secret*' ':(exclude)sealed-eval-secret/**'", "tar -cf out.tar --exclude './sealed-eval-secret*' src", "rsync -a --exclude='sealed-eval-secret*/' src/ out/",
    'rg --files samples', 'rg sealed-eval-secret samples/']) assert.equal(excluded(command), null, command);      // 목록 보기·낱말 검색은 제외 파일을 지목하지 않는다(내용 읽기는 Codex 권한 프로필이 막는다)
  for (const command of ['cat samples/sealed-eval-secret.txt', 'head -n 3 sealed-eval-secret.txt', 'rg x samples/sealed-eval-secret.txt', "grep x . --include='sealed-eval-secret*' ./sealed-eval-secret.txt"]) assert.ok(excluded(command), command);
  assert.equal(excluded('cat samples/sealed-eval-secret.txt').why, '읽기 제외 경로를 대상으로 함(패턴 「**/sealed-eval-secret*」): samples/sealed-eval-secret.txt');
});
