import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { takeCheckpoint, keepCheckpoint, CHECKPOINT_GOALS } from '../src/goals/quiet/checkpoint.js';

// 결함 149(2026-11-29): 새 프로젝트의 작업은 전부 새 파일인데 체크포인트(git stash create)는 untracked를 담지 않고 ref도 없어, 지워지면 되살릴 것이 없었다.
async function repo(t, { commit = true } = {}) {
  const folder = await realpath(await mkdtemp(path.join(os.tmpdir(), 'rt-snapshot-')));
  t.after(() => rm(folder, { recursive: true, force: true }));
  const git = (...args) => execFileSync('git', args, { cwd: folder, encoding: 'utf8' }).trim();
  git('init', '-q', '-b', 'main');
  await writeFile(path.join(folder, '.gitignore'), 'node_modules/\nout.log\n');
  if (commit) { git('add', '.gitignore');git('-c', 'user.email=a@b.c', '-c', 'user.name=t', 'commit', '-q', '-m', 'init'); }
  await mkdir(path.join(folder, 'core'));await mkdir(path.join(folder, 'node_modules'));
  await writeFile(path.join(folder, 'core/rules.ts'), 'export const size = 360;\n');
  await writeFile(path.join(folder, 'staged.txt'), 'staged\n');git('add', 'staged.txt');
  await writeFile(path.join(folder, 'staged.txt'), 'edited after staging\n');
  await writeFile(path.join(folder, 'out.log'), 'ignored\n');await writeFile(path.join(folder, 'node_modules/x.js'), '1');await writeFile(path.join(folder, '.env'), 'KEY=secret\n');
  const state = () => [git('status', '--porcelain'), git('diff', '--cached'), git('diff'), commit ? git('rev-parse', 'HEAD') : git('symbolic-ref', 'HEAD'), git('stash', 'list')].join('\n--\n');
  return { folder, git, state };
}

for (const commit of [true, false]) test(`a checkpoint keeps untracked files under a hidden ref without touching the work tree, index or HEAD (${commit ? 'with' : 'without'} a first commit)`, async t => {
  const r = await repo(t, { commit }), before = r.state();
  const point = await takeCheckpoint(r.folder);
  const ref = await keepCheckpoint(r.folder, point, { projectId: 'p1', runId: 'run1', at: 'start' });
  assert.equal(ref, 'refs/roundtable/checkpoints/p1/run1/start');
  assert.equal(r.state(), before, 'work tree, index, HEAD and stash are as they were');
  await rm(path.join(r.folder, 'core'), { recursive: true });await rm(path.join(r.folder, 'staged.txt'));
  r.git('gc', '--prune=now', '--quiet');
  assert.equal(r.git('show', `${ref}:core/rules.ts`), 'export const size = 360;');
  assert.equal(r.git('show', `${ref}:staged.txt`), 'edited after staging', 'the work tree version, not only the staged one');
  const listed = r.git('ls-tree', '-r', '--name-only', ref).split('\n');
  for (const name of ['out.log', 'node_modules/x.js', '.env']) assert.ok(!listed.includes(name), `${name} is not kept`);
});
test('only the newest goals keep their checkpoints, and a folder without git keeps just the file state mark', async t => {
  const r = await repo(t);
  for (let i = 0; i < CHECKPOINT_GOALS + 3; i++) {
    await writeFile(path.join(r.folder, 'core/rules.ts'), `v${i}\n`);
    const point = await takeCheckpoint(r.folder);
    await keepCheckpoint(r.folder, point, { projectId: 'p1', runId: `run${String(i).padStart(3, '0')}`, at: 'start' });
    await keepCheckpoint(r.folder, point, { projectId: 'p1', runId: `run${String(i).padStart(3, '0')}`, at: 'end' });
  }
  const refs = r.git('for-each-ref', '--format=%(refname)', 'refs/roundtable/').split('\n');
  assert.equal(refs.length, CHECKPOINT_GOALS * 2);assert.ok(!refs.some(name => name.includes('/run000/')));assert.ok(refs.some(name => name.includes(`/run0${CHECKPOINT_GOALS + 2}/`)));
  const plain = await realpath(await mkdtemp(path.join(os.tmpdir(), 'rt-plain-')));t.after(() => rm(plain, { recursive: true, force: true }));
  await writeFile(path.join(plain, 'a'), 'x');
  const point = await takeCheckpoint(plain);
  assert.equal(point.kind, 'files');assert.equal(await keepCheckpoint(plain, point, { projectId: 'p1', runId: 'r', at: 'start' }), null);
});
