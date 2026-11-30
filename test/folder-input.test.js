import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, realpath, symlink } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { canonicalFolder, directory, expandFolder } from '../src/core/util.js';
import { readFolderList, writeFolderList } from '../src/goals/autonomy-policy.js';
import { intakeLead } from '../src/goals/intake-lead.js';
import { PUBLIC_ACTOR } from '../src/core/actor.js';
import { modelStatus } from '../public/views/render-model-hint.js';

// 결함 112: 작업 폴더에 「~/…」를 적으면 모델 목록은 400, 접수 후보는 다른 글자로 비교했다.
async function home(t) {
  const root = await realpath(await mkdtemp(path.join(os.tmpdir(), 'rt-home-')));
  await mkdir(path.join(root, 'Project', 'probe'), { recursive: true });
  await mkdir(path.join(root, 'ref'));
  await symlink(path.join(root, 'Project', 'probe'), path.join(root, 'link'));
  const before = process.env.HOME;
  process.env.HOME = root;
  t.after(() => { process.env.HOME = before; });
  return root;
}

test('「~」 and trailing slashes mean the same absolute folder everywhere', { skip: process.platform === 'win32' }, async t => {
  const root = await home(t), probe = path.join(root, 'Project', 'probe');
  assert.equal(expandFolder(' ~/Project/probe// '), probe);
  assert.equal(expandFolder('~'), root);
  assert.equal(expandFolder('/'), '/');
  assert.equal(expandFolder('relative/dir'), 'relative/dir');
  assert.equal(await directory('~/Project/probe/'), probe);
  assert.equal(await directory('~/link'), probe);
  assert.equal(canonicalFolder('~/link/'), probe, 'candidates compare with the same real path as the intake start');
  assert.equal(canonicalFolder('~/missing/'), path.join(root, 'missing'));
  await assert.rejects(directory('relative/dir'), /절대 작업 폴더/);
  assert.equal(intakeLead.intakeLeadFolder('~/Project/probe/', {}), probe);
  assert.throws(() => intakeLead.intakeLeadFolder.call({ publicRecentFolders: () => [], folderToken: v => v }, '~/Project/probe', { actor: PUBLIC_ACTOR }), /다시|골라|folder/i, 'a public address still picks from the list only');
  assert.deepEqual(await readFolderList(['~/ref/'], probe), [path.join(root, 'ref')]);
  assert.deepEqual(await writeFolderList(['~/ref/'], probe), [path.join(root, 'ref')]);
});

test('a failed model list shows the reason the server gave', () => {
  const html = modelStatus('codex', { status: 'failed', models: [], error: '폴더가 없습니다. <x>' });
  assert.match(html, /폴더가 없습니다\. &lt;x&gt;/);
});
