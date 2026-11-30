// 화면 코드(public/**/*.js)가 모두 문법에 맞는지 본다. 서버 쪽만 문법을 보던 gate가 놓친 회귀(화면 전체가 「화면을 불러오지 못했습니다」)를 막는다.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readdir, readFile, mkdtemp, writeFile, rm } from 'node:fs/promises';
import { spawnSync } from 'node:child_process';
import os from 'node:os';
import path from 'node:path';

const walk = async dir => (await Promise.all((await readdir(dir, { withFileTypes: true })).map(e => e.isDirectory() ? walk(path.join(dir, e.name)) : e.name.endsWith('.js') ? [path.join(dir, e.name)] : []))).flat();
test('every browser module under public/ parses as an ES module', async t => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'rt-syntax-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const bad = [];
  for (const file of await walk('public')) {
    const copy = path.join(dir, 'check.mjs');
    await writeFile(copy, await readFile(file, 'utf8'));
    const r = spawnSync(process.execPath, ['--check', copy], { encoding: 'utf8' });
    if (r.status !== 0) bad.push(`${file}: ${String(r.stderr).split('\n').slice(0, 4).join(' ').slice(0, 200)}`);
  }
  assert.deepEqual(bad, []);
});
