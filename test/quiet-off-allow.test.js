import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, rm, realpath, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { Store } from '../src/core/store.js';
import { Engine } from '../src/engine.js';
import { readOnlyGit, cardPolicy, rememberCardAccess } from '../src/goals/quiet-off-allow.js';

// 2026-11-26 사용자 결정: 방해금지를 꺼 둔 Claude 목표에서 접근 카드로 허용한 것과 읽기 전용 git 확인은 묻지 않는다. push·삭제·비밀·과금은 묻는다.
test('read-only git commands in the work folder pass; anything that writes, runs helpers, leaves the folder or is composed does not', () => {
  const yes = ['git status', 'git status --short && git rev-parse HEAD', 'git diff --stat', 'git diff HEAD~1 -- src/a.js', 'git log --oneline -5', 'git rev-parse --abbrev-ref HEAD', 'git ls-remote origin', 'git ls-remote --heads origin master'];
  for (const command of yes) assert.equal(readOnlyGit(command, { cwd: '/work/app' }), true, command);
  const no = ['git push', 'git commit -m x', 'git add -A', 'git status; rm -rf x', 'git status | sh', 'git status > out.txt', 'git -c core.pager=sh log', 'git -C /etc status', 'git diff --output=/tmp/x', 'git diff --ext-diff',
    'git diff --no-index /etc/passwd x', 'git ls-remote ext::sh -c id', 'git ls-remote https://example.com/x.git', 'git ls-remote --upload-pack=sh origin', 'GIT_EXTERNAL_DIFF=sh git diff', 'git diff $(cat x)', 'git status && git push', 'git log ../../secret', 'git show HEAD', 'ls', ''];
  for (const command of no) assert.equal(readOnlyGit(command, { cwd: '/work/app' }), false, command);
  const sealed = { cwd: '/work/app', readExclude: ['sealed-eval/**'] };
  assert.equal(readOnlyGit('git diff --stat', sealed), true);assert.equal(readOnlyGit('git log --oneline', sealed), true);
  for (const command of ['git diff', 'git log -p', 'git diff HEAD~1']) assert.equal(readOnlyGit(command, sealed), false, command);
});
test('only what a person allowed on a card, and still in the policy, counts', () => {
  const project = { autonomyPolicy: { shell: { workFolder: true, network: true }, allowedCommands: ['a', 'b'], writeFolders: ['/out', '/other'], tools: { writeInFolder: true, safeCommands: ['ls'], testCommands: [] } } };
  assert.equal(cardPolicy(project), null, 'a policy set only on the policy screen changes nothing outside quiet mode');
  rememberCardAccess(project, [{ kind: 'shell', value: 'workFolder' }, { kind: 'allowedCommand', value: 'a' }, { kind: 'writeFolder', value: '/out' }, { kind: 'readFolder', value: '/r' }]);
  const policy = cardPolicy(project);
  assert.deepEqual([policy.shell, policy.allowedCommands, policy.writeFolders, policy.tools.safeCommands, policy.tools.writeInFolder], [{ workFolder: true }, ['a'], ['/out'], [], false]);
  project.autonomyPolicy.shell = {};project.autonomyPolicy.allowedCommands = [];project.autonomyPolicy.writeFolders = [];
  assert.equal(cardPolicy(project), null, 'removed from the policy: ask again');
});
test('the approval path: card grants are not asked again, push and deletion are, quiet mode and ungranted projects are unchanged', async t => {
  const root = await realpath(await mkdtemp(path.join(os.homedir(), '.rt-qoff-'))), work = path.join(root, 'app'), out = path.join(root, 'out'), other = path.join(root, 'other');
  for (const d of [work, out, other]) await mkdir(d);await writeFile(path.join(work, 'a.js'), 'x');
  const store = new Store(), engine = new Engine(store);
  t.after(async () => { await engine.shutdown();store.close();await rm(root, { recursive: true, force: true }); });
  const base = { shell: {}, allowedCommands: [], writeFolders: [], readFolders: [], readExclude: [], tools: { writeInFolder: true, safeCommands: [], testCommands: [] } };
  const put = (policy, card, quiet = false) => store.put('projects', { id: 'p', name: 'P', intake: { folder: work }, autonomyPolicy: { ...base, folder: work, ...policy }, ...(card ? { cardAccess: card } : {}), ...(quiet ? { quietMode: { enabled: true } } : {}) });
  const run = { id: 'r', projectId: 'p', cwd: work };
  const ask = (command, tool = 'Bash') => engine.quietOffAllows(run, tool, tool === 'Bash' ? { command } : { file_path: command });
  put({});
  assert.equal(await ask('node --test'), null);assert.equal(await ask('git status'), 'git-read');
  put({ shell: { workFolder: true } });
  assert.equal(await ask('node --test'), null, 'set on the policy screen only');
  put({ shell: { workFolder: true }, writeFolders: [out] }, { shell: ['workFolder'], allowedCommands: [], writeFolders: [out] });
  for (const command of ['node --test', 'node bin/x.js data.csv', 'git add -A && git commit -m x', 'mkdir -p build']) assert.equal(await ask(command), 'card', command);
  for (const command of ['git push origin main', 'rm a.js', 'rm -rf /tmp/x', 'git reset --hard', `cat ${other}/x`, `echo 1 > ${other}/x`, 'npm install left-pad', 'curl https://example.com', 'cat ~/.ssh/id_rsa', 'ANTHROPIC_API_KEY=1 claude -p hi', 'bash -c "rm -rf build"', 'node --test; git push'])
    assert.equal(await ask(command), null, command);
  assert.equal(await ask(`${out}/r.txt`, 'Write'), 'card');assert.equal(await ask(`${other}/r.txt`, 'Write'), null);assert.equal(await ask('/tmp/r.txt', 'Write'), null);
  put({ shell: { workFolder: true } }, { shell: ['workFolder'] }, true);
  assert.equal(await ask('node --test'), null, 'quiet mode has its own path');
});
