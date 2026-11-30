import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, readFile } from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { Store } from '../src/core/store.js';
import { Engine } from '../src/engine.js';
import { startServer } from '../src/web/server.js';
import { id } from '../src/core/util.js';
import { renderWorkSummary } from '../public/views/work-summary.js';
import { renderContinuation } from '../public/views/render-continuation.js';
import { PUBLIC_ACTOR } from '../src/core/actor.js';
async function world(t) {
  const root = await mkdtemp(path.join(os.tmpdir(), 'rt-backlog-')), store = new Store(), engine = new Engine(store);
  const work = path.join(root, 'work');
  engine.dataDir = path.join(root, 'data');
  await Promise.all([mkdir(work), mkdir(engine.dataDir)]);
  t.after(async () => { await engine.shutdown(); store.close(); await rm(root, { recursive: true, force: true }); });
  const project = engine.startIntakeSetup({ requirement: `파일 검토 /Users/example/private/source.txt\nAPI_TOKEN=sk-example-long-secret-value` });
  return { work, store, engine, project, current: () => store.get('projects', project.id) };
}
test('pre-confirmation export preserves the original request, open/later questions and draft answers without approval', async t => {
  const w = await world(t), p = w.current();
  p.intake.status = 'waiting'; p.intake.questions = [{ question: '어느 버전인가요?', status: 'open', blocking: true, draft: { value: '버전 초안', by: 'typed' } },
    { question: '원격 대상은?', status: 'later', blocking: false }]; w.store.put('projects', p);
  const packet = w.engine.exportBacklog(p.id);
  assert.match(packet.markdown, /파일 검토/); assert.match(packet.markdown, /필수 \/ 미답: 어느 버전/);
  assert.match(packet.markdown, /확인 \/ 보류: 원격 대상/); assert.match(packet.markdown, /버전 초안/);
  assert.doesNotMatch(packet.markdown, /sk-example-long-secret-value/);
  assert.equal(w.current().completion, undefined);
});
test('export carries current evidence, exclusions, constraints and source hashes but omits delivery bodies, permissions and public paths', async t => {
  const w = await world(t), p = w.current();
  Object.assign(p.intake, { status: 'confirmed', folder: w.work, revision: 3, questions: [],
    spec: { outcome: '결과 확인', done: '근거 검토', constraints: 'GPU 사용 금지', limits: '14회 · 재시도 0회',
      hardware: 'Ubuntu / RTX 0000 /Users/example/private/hardware.json' }, sources: {},
    firstGoals: [{ title: '보류 항목', description: '다음 확인' }], goalChoices: [{ id: id(), index: 0, status: 'skipped' }],
    attachments: [{ id: id(), name: 'source.md', hash: 'source-sha256' }] }); w.store.put('projects', p);
  const run = await w.engine.createRun({ sessionId: (await w.engine.createSession({ provider: 'codex', cwd: w.work, mode: 'workspace-write' })).id,
    projectId: p.id, goal: '파일 확인', criteria: [{ id: 'f', type: 'file', label: '파일', path: 'result.txt' }] });
  w.engine.record(run, run.criteria[0], { source: 'file', passed: true, hash: 'artifact-sha256', detail: 'TOKEN=never-export-evidence-body' });
  run.status = 'completed'; w.store.put('runs', run); w.engine.syncContinuation(p.id);
  const item = w.engine.decisions().items.find(i => i.kind === 'continuationitem');
  w.engine.decideContinuationItem(item, 'exclude', { ledgerDigest: item.ledgerDigest }, '새 실험은 별도 승인');
  w.store.put('deliveries', { id: id(), runId: run.id, status: 'succeeded', result: 'PRIVATE_RAW_TRANSCRIPT', body: 'PRIVATE_RAW_PROMPT' });
  const local = w.engine.exportBacklog(p.id), publicPacket = w.engine.exportBacklog(p.id, { actor: PUBLIC_ACTOR });
  for (const text of [local.markdown, publicPacket.markdown]) {
    for (const value of ['GPU 사용 금지', '14회 · 재시도 0회', 'artifact-sha256', 'source-sha256', 'result.txt', '새 실험은 별도 승인']) assert.ok(text.includes(value), value);
    assert.doesNotMatch(text, /PRIVATE_RAW|never-export-evidence-body|sk-example-long-secret-value/);
  }
  assert.ok(local.markdown.includes(w.work));
  assert.ok(!publicPacket.markdown.includes(w.work)); assert.doesNotMatch(publicPacket.markdown, /\/Users\/example/);
  const uploadId = id(), imported = w.engine.startIntakeSetup({ uploads: [{ id: uploadId, name: local.name }] });
  await w.engine.addAttachment(imported.id, { uploadId, name: local.name, text: local.markdown });
  const fresh = w.store.get('projects', imported.id);
  assert.equal(fresh.intake.status, 'setup'); assert.equal(fresh.completion, undefined);
  assert.equal(fresh.intake.planApproval, undefined); assert.equal(fresh.continuation, undefined);
});
test('backlog HTTP route uses authenticated project lookup and the exported Markdown document', async t => {
  const w = await world(t), web = await startServer({ engine: w.engine, store: w.store, port: 0, adminToken: 'fixture-admin', cleanSession: s => s });
  t.after(() => web.close());
  const url = `${web.origin}/api/projects/${w.project.id}/backlog`;
  assert.equal((await fetch(url)).status, 401);
  const response = await fetch(url, { headers: { Authorization: 'Bearer fixture-admin' } });
  assert.equal(response.status, 200); const packet = await response.json();
  assert.ok(packet.name.endsWith('.md')); assert.match(packet.markdown, /최종 목표와 완료 조건/);
  assert.equal((await fetch(`${web.origin}/api/projects/missing/backlog`, { headers: { Authorization: 'Bearer fixture-admin' } })).status, 404);
});
test('verified result is one area with counts, artifacts, evidence and export; freeform template fields remain optional', async () => {
  const project = { id: 'p', completion: { status: 'verified' }, continuation: { items: [{ id: 'i', title: '검증 항목', status: 'verified', runId: 'r', runVersion: 1 }] } };
  const html = renderWorkSummary(project, { runs: [{ id: 'r', projectId: 'p', status: 'completed', version: 1,
    criteria: [{ id: 'file', type: 'file', path: 'result.txt', status: 'passed', evidence: [{ source: 'file', hash: 'fixture', version: 1, passed: true }] }] }] });
  assert.match(html, /계획 진행: 완료 1 \/ /); assert.match(html, /산출물/); assert.match(html, /result.txt/); assert.match(html, /data-backlog-export/);
  assert.equal(renderContinuation(project), '', 'no second completion card');
  const mixed = { ...project, continuation: { items: [...project.continuation.items,
    { id: 'old', status: 'excluded', runId: 'old', runVersion: 1 }, { id: 'failed', status: 'unresolved', runId: 'failed', runVersion: 1 }] } };
  const file = (id, version, path) => ({ id, projectId: 'p', version, status: 'completed',
    criteria: [{ id: 'file', type: 'file', path, status: 'passed', evidence: [{ source: 'file', hash: 'fixture', version, passed: true }] }] });
  const mixedHtml = renderWorkSummary(mixed, { runs: [file('r', 1, 'current.txt'), file('old', 1, 'old.txt'), file('failed', 1, 'failed.txt')] });
  assert.match(mixedHtml, /current.txt/); assert.doesNotMatch(mixedHtml, /old.txt|failed.txt/);
  assert.doesNotMatch(renderWorkSummary(project, { runs: [file('r', 2, 'wrong-version.txt')] }), /wrong-version.txt/);

  const template = await readFile(new URL('../docs/templates/BACKLOG_TEMPLATE.md', import.meta.url), 'utf8');
  for (const title of ['최종 목표', '완료 조건', '완료 기록', '미완·진행·보류', '다음 할 일', '반드시 지킬 제약', '선택 기록']) assert.ok(template.includes(title));
  assert.match(template, /없음 \/ 미정/);
});
