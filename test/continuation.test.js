import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { Store } from '../src/core/store.js';
import { Engine } from '../src/engine.js';
import { ATTACHED_REQUIREMENT } from '../src/goals/intake-setup.js';
import { startServer } from '../src/web/server.js';
import { workSummary, renderWorkCards, renderWorkRecent, renderWorkSummary, workDecisions } from '../public/views/work-summary.js';
const uploads = [{ id: 'upload-12345678', name: 'backlog.md' }];
async function world(t) {
  const root = await mkdtemp(path.join(os.tmpdir(), 'rt-continuation-'));
  const store = new Store(), engine = new Engine(store);
  engine.dataDir = root;
  t.after(async () => { await engine.shutdown(); store.close(); await rm(root, { recursive: true, force: true }); });
  const project = engine.startIntakeSetup({ uploads, requestId: 'request-12345678' });
  return { root, store, engine, project, intake: () => store.get('projects', project.id).intake };
}
const blocked = error => error.status === 409 && /첨부/.test(error.message);
const input = { ...uploads[0], uploadId: uploads[0].id, text: '# 원자료\nGPU 사용 금지. 옛 승인은 재사용하지 않는다.' };

test('attachment-only intake uses a neutral request, keeps declared sources, and repeated start is one project', async t => {
  const w = await world(t);
  assert.equal(w.intake().requirement, ATTACHED_REQUIREMENT);
  assert.equal(w.intake().attachmentUploads[0].status, 'pending');
  assert.equal(w.engine.startIntakeSetup({ uploads, requestId: 'request-12345678' }).id, w.project.id);
  assert.equal(w.store.all('projects').length, 1);
  assert.throws(() => w.engine.startIntakeSetup({ uploads: [], requestId: 'request-12345678' }), /요구사항/);
  assert.throws(() => w.engine.startIntakeSetup({ uploads: [{ ...uploads[0], name: 'other.md' }], requestId: 'request-12345678' }), /다른 문장/);
  assert.equal(w.store.all('sessions').length, 0, 'no model or agent is started by intake');
});

test('unresolved source blocks setup before any session creation; a repeated upload returns the stored record', async t => {
  const w = await world(t);
  await assert.rejects(w.engine.finishIntakeSetup(w.project.id, {}), blocked);
  const first = await w.engine.addAttachment(w.project.id, input);
  const repeated = await w.engine.addAttachment(w.project.id, input);
  assert.equal(repeated.id, first.id);
  assert.equal(w.intake().attachments.length, 1);
  assert.equal(w.intake().attachmentUploads[0].status, 'uploaded');
  assert.equal(w.engine.intakeSetupItems()[0].setup.uploadsBlocked, false);
  await assert.rejects(w.engine.addAttachment(w.project.id, { ...input, text: 'changed bytes' }), /다른 내용/);
  assert.equal(w.intake().attachments[0].hash, first.hash);
});

test('a refused upload is listed but is not a gate; an unconfirmed one is, without running attachment commands', async t => {
  const w = await world(t);
  assert.equal(w.engine.intakeSetupItems()[0].setup.uploadsBlocked, true, 'declared and not yet confirmed');
  await assert.rejects(w.engine.addAttachment(w.project.id, { ...input, text: 'x'.repeat(2 * 1024 * 1024) }));
  assert.equal(w.intake().attachmentUploads[0].status, 'rejected');
  assert.equal(w.intake().attachmentErrors.length, 1);
  assert.equal(w.engine.intakeSetupItems()[0].setup.uploadsBlocked, Boolean(w.intake().attachmentOnly), 'only a request made of attachments alone still needs one');
  w.engine.dismissAttachmentErrors(w.project.id, { key: w.intake().attachmentErrors[0].key });
  assert.equal(w.intake().attachmentErrors.length, 0);
  const saved = await w.engine.addAttachment(w.project.id, input);
  assert.ok(saved.id, 'the same file can be sent again');
  assert.equal(w.store.all('sessions').length, 0);
});

test('another tab cannot queue setup during an in-flight upload; explicit exclusion cannot be overwritten by its late response', async t => {
  const w = await world(t);
  let unblock, started;
  const entered = new Promise(resolve => { started = resolve; }), gate = new Promise(resolve => { unblock = resolve; });
  t.after(() => unblock());
  w.engine.readAttachmentPath = async () => { started(); await gate; return { name: 'late.md', text: 'late result', origin: { path: '/tmp/late.md', mtimeMs: 1 } }; };      // 느린 읽기(링크 첨부는 없앴다)
  const pending = w.engine.addAttachment(w.project.id, { uploadId: uploads[0].id, path: '/tmp/late.md', confirm: true });
  await entered;
  await assert.rejects(w.engine.finishIntakeSetup(w.project.id, {}), blocked);
  w.engine.dismissAttachmentErrors(w.project.id);
  unblock();
  await assert.rejects(pending, /제외/);
  assert.equal(w.intake().attachments?.length || 0, 0);
  assert.equal(w.intake().attachmentUploads[0].status, 'excluded');
  assert.equal(w.intake().attachmentErrors.length, 0);
});

test('server restart preserves an unresolved manifest and never silently proceeds without the source', async t => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'rt-continuation-restart-')), file = path.join(root, 'main.sqlite');
  t.after(() => rm(root, { recursive: true, force: true }));
  const first = new Store(file), engine = new Engine(first);
  const project = engine.startIntakeSetup({ uploads });
  await engine.shutdown();
  first.close();
  const again = new Store(file), resumed = new Engine(again);
  t.after(async () => { await resumed.shutdown(); again.close(); });
  await assert.rejects(resumed.finishIntakeSetup(project.id, {}), blocked);
  assert.equal(again.get('projects', project.id).intake.attachmentUploads[0].name, 'backlog.md');
});

test('HTTP callers see the same setup gate and idempotent upload contract', async t => {
  const w = await world(t), web = await startServer({ store: w.store, engine: w.engine, port: 0, defaultCwd: w.root, onDiagnostic: () => {} });
  t.after(() => web.close());
  const post = async (route, body) => {
    const response = await fetch(web.origin + '/api' + route, { method: 'POST', headers: { Authorization: `Bearer ${web.adminToken}`,
      'Content-Type': 'application/json' }, body: JSON.stringify(body) });
    return { status: response.status, body: await response.json() };
  };
  const item = w.engine.intakeSetupItems()[0];
  const attempt = await post('/decisions/answer', { id: item.id, option: 'setup', setup: {roles:{workMode:'solo'}} });
  assert.equal(attempt.status, 409);
  assert.match(attempt.body.error, /첨부/);
  const route = `/projects/${w.project.id}/intake/attachments`;
  assert.equal((await post(route, input)).status, 201);
  assert.equal((await post(route, input)).status, 201);
  assert.equal(w.intake().attachments.length, 1);
});

test('preparing a page attachment locks setup and a duplicate declaration cannot change its identity', async t => {
  const w = await world(t);
  await w.engine.addAttachment(w.project.id, input);
  const next = [{ id: 'next-upload-1234', name: 'evidence.md' }];
  await w.engine.prepareAttachments(w.project.id, { uploads: next });
  await w.engine.prepareAttachments(w.project.id, { uploads: next });
  assert.equal(w.intake().attachmentUploads.length, 2);
  await assert.rejects(w.engine.prepareAttachments(w.project.id, { uploads: [{ ...next[0], name: 'changed.md' }] }), /다른 이름/);
  await assert.rejects(w.engine.finishIntakeSetup(w.project.id, {}), blocked);
});

test('work cards group several goals once, keep intake visible and distinguish a goal result from project completion', () => {
  const project = { id: 'p', name: '<demo>', intake: { status: 'confirmed', requirement: '이어가기', questions: [] } };
  const runs = [{ id: 'r1', projectId: 'p', goal: '첫 목표', status: 'completed' }, { id: 'r2', projectId: 'p', goal: '두 번째', status: 'completed' }];
  const state = { projects: [project], runs };
  const html = renderWorkCards(state);
  assert.equal([...html.matchAll(/data-project="p"/g)].length, 1);
  assert.match(html, /전체 완료는 아직 확정하지 않았습니다/);
  assert.doesNotMatch(html, /<demo>/);
  assert.match(renderWorkRecent(state), /목표 하나의 완료 기록/);
  assert.match(workSummary({ ...project, autopilot: { done: true } }, state).current, /전체 완료는 확인/);
  assert.match(renderWorkCards({ projects: [{ id: 'setup', intake: { status: 'setup' } }] }), /총괄 모델/);
});

test('one summary derives review, decisions, stale connections and app observation limits from real state', () => {
  const project = { id: 'p', name: '작업' }, runs = [{ id: 'r', projectId: 'p', status: 'waiting_review', sessionId: 's', goal: '검토' }];
  const state = { runs, sessions: [{ id: 's', state: 'disconnected', interface: 'app' }], receivedAt: Date.now(),
    decisions: [{ id: 'd', runId: 'r', here: true, options: [{ id: 'approve' }] }, { projectId: 'other', options: [{}] }] };
  const summary = workSummary(project, state);
  assert.equal(summary.count, 1);
  assert.equal(summary.stage, '결정 대기');
  assert.match(summary.freshness, /연결 끊김.*회신을 읽은 뒤/);
  assert.match(renderWorkSummary(project, state), /data-work-decisions="p"/);
  assert.equal(workSummary(project, { ...state, decisions: [] }).stage, '검토');
});


test('summary and decision opener use the same actionable filter, including unassigned goals', () => {
  const runs = [{ id: 'r', projectId: null }];
  const decisions = [{ id: 'info', runId: 'r', info: true, options: [{}] }, { id: 'away', runId: 'r', here: false, options: [{}] },
    { id: 'notice', runId: 'r' }, { id: 'actual', runId: 'r', options: [{ id: 'answer' }] }];
  assert.deepEqual(workDecisions('unassigned', runs, decisions).map(d => d.id), ['actual']);
  assert.equal(workSummary({ id: 'unassigned' }, { runs, decisions }).count, 1);
});

test('stale API state and connection errors are distinct from an agent still being reported as working', () => {
  const project = { id: 'p' }, runs = [{ id: 'r', projectId: 'p', status: 'waiting_result', goal: '진행 예시' }];
  const stale = workSummary(project, { runs, receivedAt: 1000, now: 40000 });
  assert.equal(stale.stage, '연결 확인 필요');
  assert.match(stale.current, /최근 상태를 확인할 수 없습니다/);
  assert.match(stale.freshness, /갱신 지연/);
  const failed = workSummary(project, { runs, receivedAt: 39999, now: 40000, connectionIssue: true });
  assert.match(failed.freshness, /서버 연결 재확인 중/);
});


test('work summary gives actual setup, question and paused start/resume actions without a decision card', () => {
  for (const status of ['setup', 'waiting']) {
    const p = { id: 'p', intake: { status, questions: [], attachmentUploads: [] } };
    const s = workSummary(p, {});
    assert.equal(s.action, 'intake'); assert.doesNotMatch(s.todo, /결정은 없습니다/);
    assert.match(renderWorkSummary(p, {}), /data-open-intake/);
  }
  for (const startedAt of [null, 1000]) {
    const p = { id: 'p' }, run = { id: 'r', projectId: 'p', status: 'paused', startedAt, reason: '검토 후 시작하세요.', criteria: [] };
    const s = workSummary(p, { runs: [run] });
    assert.equal(s.action, 'run'); assert.match(s.todo, startedAt === null ? /시작/ : /재개/);
    assert.match(renderWorkSummary(p, { runs: [run] }), /data-run="r"/);
  }
});
