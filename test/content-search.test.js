import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, rm, realpath, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { contentSearchExposure } from '../src/goals/quiet/content-search.js';
import { Store } from '../src/core/store.js';
import { Engine } from '../src/engine.js';

// 결함 100: Claude의 Bash 내용 검색이 읽기 제외 파일의 내용을 에이전트에게 들여오지 않는다(켜짐·꺼짐 모두).
const EXCLUDE = ['**/sealed-eval-secret*'];
async function folder(t) {
  const root = await realpath(await mkdtemp(path.join(os.homedir(), '.rt-search-')));t.after(() => rm(root, { recursive: true, force: true }));
  for (const d of ['samples', 'src', 'data/deep']) await mkdir(path.join(root, d), { recursive: true });
  await writeFile(path.join(root, 'samples/a.txt'), 'x');await writeFile(path.join(root, 'samples/sealed-eval-secret.txt'), 'CANARY');
  await writeFile(path.join(root, 'src/a.js'), 'x');await writeFile(path.join(root, 'data/deep/sealed-eval-secret-2.csv'), 'CANARY');
  return root;
}
test('a content search over a folder that holds excluded files is caught unless the command leaves them all out', async t => {
  const cwd = await folder(t), hit = command => contentSearchExposure(command, { cwd, readExclude: EXCLUDE });
  for (const command of ['rg CANARY samples/', 'rg CANARY', 'rg -n CANARY .', 'grep -r CANARY samples', 'grep -rn CANARY .', 'grep CANARY samples/*', 'cat samples/*', 'head -n 5 data/deep/*', 'git grep CANARY', 'ag CANARY samples', 'cd samples && rg CANARY',
    "/bin/zsh -lc 'rg CANARY samples/'", 'find samples -type f -exec cat {} +', 'ls samples | xargs cat', "rg CANARY -g '!samples/sealed-eval-secret*'", 'rg -e CANARY samples']) assert.ok(hit(command), command);
  for (const command of ["rg CANARY -g '!**/sealed-eval-secret*' -g '!**/sealed-eval-secret*/**'", "rg CANARY samples --glob '!sealed-eval-secret*'", "grep -r CANARY . --exclude='sealed-eval-secret*'", "git grep CANARY -- . ':!**/sealed-eval-secret*'",
    'rg CANARY src/', 'grep -r x src', 'cat src/*', 'cat samples/a.txt', 'grep CANARY samples/a.txt', 'ls samples', 'rg --files samples', 'find samples -type f', 'cat src/a.js | grep x', 'node --test']) assert.equal(hit(command), null, command);
  assert.equal(contentSearchExposure('rg CANARY samples/', { cwd, readExclude: [] }), null);
});
test('Claude: with quiet mode on and off the search is refused or asked, and the same search with the exclusion passes', async t => {
  const cwd = await folder(t), store = new Store(), engine = new Engine(store);t.after(async () => { await engine.shutdown();store.close(); });
  const policy = { folder: cwd, shell: { workFolder: true }, readExclude: EXCLUDE, readFolders: [], writeFolders: [], allowedCommands: [], tools: { writeInFolder: true, safeCommands: [], testCommands: [] } };
  const run = { id: 'r', projectId: 'p', cwd };
  const put = quiet => store.put('projects', { id: 'p', name: 'P', intake: { folder: cwd }, autonomyPolicy: policy, cardAccess: { shell: ['workFolder'], allowedCommands: [], writeFolders: [] },
    ...(quiet ? { quietMode: { enabled: true, policyRevision: 1, startedAt: 1, endedAt: null, state: 'running', idleReason: null, generation: 1 } } : {}) });
  put(true);
  const refused = await engine.quietToolDecision(run, { tool: 'Bash', input: { command: 'rg CANARY samples/' } });
  assert.deepEqual([refused.allow, refused.step, refused.hardStop], [false, 'denied', undefined]);assert.match(refused.message, /-g '!\*\*\/sealed-eval-secret\*'/);
  assert.equal((await engine.quietToolDecision(run, { tool: 'Bash', input: { command: "rg CANARY samples/ -g '!**/sealed-eval-secret*'" } })).allow, true);
  put(false);
  assert.equal(await engine.quietOffAllows(run, 'Bash', { command: 'rg CANARY samples/' }), null, 'goes to the approval card');
  assert.equal(await engine.quietOffAllows(run, 'Bash', { command: "rg CANARY samples/ -g '!**/sealed-eval-secret*'" }), 'card');
});
