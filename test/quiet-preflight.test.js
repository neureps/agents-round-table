import test from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdtemp, rm, writeFile, stat } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { Store } from '../src/core/store.js';
import { Engine } from '../src/engine.js';

// 배포 전 점검 스크립트(scripts/quiet-v2-preflight.mjs): 옛(v1) 방해금지 모양의 DB 사본이 새 코드로 기동되고, 넘긴 사본은 바뀌지 않으며, 깨진 파일은 실패한다.
const run = promisify(execFile), script = new URL('../scripts/quiet-v2-preflight.mjs', import.meta.url).pathname;
const preflight = (file, ...extra) => run(process.execPath, [script, file, ...extra]).then(r => ({ code: 0, ...r }), error => ({ code: error.code, stdout: error.stdout, stderr: error.stderr }));

test('the preflight passes on a copy with a v1 quiet mode, reads it as off, leaves the copy untouched, and fails on a damaged file', async t => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'rt-preflight-'));t.after(() => rm(root, { recursive: true, force: true }));
  const file = path.join(root, 'old.sqlite'), store = new Store(file), engine = new Engine(store);
  const p = engine.createProject({ name: '옛 프로젝트' });
  const project = store.get('projects', p.id);project.quietMode = { armed: true, enabled: true, autoIntent: true, generation: 3, managed: true };store.put('projects', project);
  await engine.shutdown();store.close();
  const before = (await stat(file)).mtimeMs;
  const ok = await preflight(file);
  assert.equal(ok.code, 0, ok.stderr);assert.match(ok.stdout, /PASS\n$/);assert.match(ok.stdout, /옛 모양 → 꺼진 것으로 읽음/);assert.match(ok.stdout, /통과 · recover/);assert.match(ok.stdout, /통과 · integrity_check/);assert.match(ok.stdout, /"projects":1/);
  assert.equal((await stat(file)).mtimeMs, before, 'the copy that was handed in is not written');
  const reopened = new Store(file);assert.equal(reopened.get('projects', p.id).quietMode.armed, true, 'the original stays v1 (only the temporary copy was recovered)');reopened.close();
  const asJson = await preflight(file, '--json');assert.equal(asJson.code, 0);const report = JSON.parse(asJson.stdout.replace(/\nPASS\n$/, ''));assert.equal(report.counts.projects, 1);assert.equal(report.checks.every(c => c.ok), true);
  const bad = path.join(root, 'bad.sqlite');await writeFile(bad, 'not a database at all');
  const failed = await preflight(bad);assert.equal(failed.code, 1);assert.match(failed.stdout, /FAIL\n$/);
  const missing = await preflight(path.join(root, 'nope.sqlite'));assert.equal(missing.code, 1);const relative = await preflight('relative.sqlite');assert.equal(relative.code, 1);
});
