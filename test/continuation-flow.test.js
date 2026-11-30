// Whole public engine flow: attachment -> real intake -> approval -> automatic goals -> next check -> export/import.
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { Store } from '../src/core/store.js';
import { Engine } from '../src/engine.js';
import { CliAdapters } from '../src/agents/adapters.js';
import { id } from '../src/core/util.js';
import { fakeCodexModels } from './fixtures/fake-codex-models.js';
const pause = () => new Promise(resolve => setTimeout(resolve, 5));
test('attachment and required answer become a real confirmed plan, two automatic pair goals revise once, then next-check verifies completion and reimports safely', async t => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'rt-whole-flow-')), folder = path.join(root, 'work'); await mkdir(folder);
  const store = new Store(), adapters = new CliAdapters(), calls = [];
  adapters.codexModels = fakeCodexModels();
  const document = '# 백로그\n기존 문서를 검토하고 파일 결과를 정리합니다.\n실제 GPU와 SSH 실행 금지.\n실험 최대 14회 · 재시도 0회.';
  adapters.diagnose = async ({ provider }) => ({ provider, canTest: true,
    checks: ['installed', 'cwd', 'login', 'auth', 'trust'].map(id => ({ id, status: 'ready', detail: 'fixture' })) });
  let round = 0, revised = false;
  adapters.deliver = async (session, delivery) => {
    calls.push({ sessionId: session.id, kind: delivery.kind, runId: delivery.runId, body: delivery.body });
    let result;
    if (delivery.kind === 'intake') {
      round++;
      assert.match(delivery.body, /실험 최대 14회 · 재시도 0회/);
      result = round === 1 ? { fields: {
        outcome: { quote: '기존 문서를 검토하고 파일 결과를 정리합니다.' },
        constraints: { quote: '실제 GPU와 SSH 실행 금지.' }, limits: { quote: '실험 최대 14회 · 재시도 0회.' } },
      questions: [{ field: 'done', question: '완료 근거를 어떻게 확인할까요?', options: [], blocking: true }], complete: false }
        : { fields: {}, questions: [], complete: true, keyword: 'whole-flow',
          firstGoals: [{ title: '문서 근거 확인', description: '기존 문서와 결과를 비교합니다.' },
            { title: '후속 계획 정리', description: '남은 범위와 금지 조건을 정리합니다.' }] };
    } else if (delivery.kind === 'autopilot_next') {
      assert.match(delivery.body, /verified/); assert.match(delivery.body, /실험 최대 14회 · 재시도 0회/);
      result = { done: true, reason: '승인한 두 항목의 현재 파일·리뷰 근거가 확인됐습니다.', goals: [] };
    } else {
      const run = store.get('runs', delivery.runId);
      if (delivery.kind === 'work') {
        await writeFile(path.join(folder, 'proof.txt'), `whole fixture proof ${run.id} ${run.iteration}`);
        result = { criteria: [{ id: 'task', passed: true, reason: '현재 파일 결과 저장' }] };
      } else if (delivery.kind === 'review') result = { criteria: [], feedback: '현재 파일과 금지 조건 확인' };
      else {
        const action = revised ? 'approve' : 'revise'; revised = true;
        result = { criteria: [{ id: 'user_confirm', passed: true, reason: '현재 파일과 리뷰 확인' }],
          decision: { action, summary: '근거 검토', reason: '한 번 수정 후 현재 결과 확인',
            options: [{ label: '확인', impact: '현재 승인 범위' }], recommendation: '확인', nextAction: '현재 근거 검증' } };
      }
    }
    return { status: 'succeeded', nativeId: session.nativeId || id(), result: JSON.stringify(result) };
  };
  const engine = new Engine(store, { adapters, now: () => Date.UTC(2026, 9, 21, 3) }); engine.dataDir = path.join(root, 'data');
  t.after(async () => { await engine.shutdown(); store.close(); await rm(root, { recursive: true, force: true }); });
  const create = engine.createRun.bind(engine);
  engine.createRun = async input => {
    const run = await create({ ...input, criteria: [...input.criteria,
      { id: 'file', type: 'file', path: 'proof.txt', contains: 'whole fixture proof', label: '실제 파일 검증' }] });
    // No shared hardware exists in this fixture. All run/evidence state transitions remain real Engine transitions.
    run.reservationSkipped = true; store.put('runs', run); return run;
  };
  const uploadId = id(), p = engine.startIntakeSetup({ requestId: id(), uploads: [{ id: uploadId, name: 'example-backlog.md' }] });
  await engine.addAttachment(p.id, { uploadId, name: 'example-backlog.md', text: document });
  await engine.finishIntakeSetup(p.id, { folder, lead: { provider: 'claude', model: 'opus', effort: 'high' },
    roles: { workMode: 'pair', worker: { provider: 'codex', model: 'gpt-6-sol', effort: 'high' } }, mode: 'auto' });
  const current = () => store.get('projects', p.id);
  const settle = async () => {
    for (let n = 0; n < 200 && (engine.intakeJobs?.has(p.id) || engine.autoRunning?.has(p.id)); n++) await pause();
  };
  await settle(); assert.equal(current().intake.status, 'waiting');
  assert.equal(current().intake.sources.constraints.attachment, current().intake.attachments[0].n);
  await engine.autoAdvance(p.id); assert.equal(round, 1, 'required question waits for the human');
  engine.answerIntake(p.id, current().intake.questions.find(q => q.status === 'open').id, { answer: '파일의 실제 내용과 리뷰 결과를 확인합니다.' });
  await engine.autoAdvance(p.id); await settle(); assert.equal(current().intake.status, 'waiting', 'saving the answer does not send the round (2026-11-21 user decision)');
  engine.submitIntake(p.id); await settle(); assert.equal(current().intake.status, 'review', 'the person presses 진행');
  await engine.autoAdvance(p.id); await settle(); assert.equal(current().intake.status, 'confirmed');
  await engine.autoAdvance(p.id); assert.equal(store.all('runs').length, 0, 'attachment plan cannot start before fresh approval');
  const plan = engine.decisions().items.find(i => i.projectId === p.id && i.kind === 'intakeplan');
  assert.equal(plan.plan.candidates.length, 2);
  await engine.answerDecision({ id: plan.id, option: 'approve', planDigest: plan.planDigest, delegateDecisions: true });
  for (let n = 0; n < 120 && current().completion?.status !== 'verified'; n++) {
    await engine.tick(); await Promise.all([...engine.running.values()].map(job => job.promise)); await settle(); await pause();
  }
  assert.equal(current().completion?.status, 'verified', JSON.stringify(current().autopilot));
  const runs = store.all('runs'); assert.equal(runs.length, 2); assert.ok(runs.every(r => r.status === 'completed'));
  assert.equal(store.all('sessions').length, 4); assert.ok(runs.every(r => r.coordinatorId === r.reviewerId && !r.workerId));
  assert.notEqual(runs[0].sessionId,runs[1].sessionId);assert.notEqual(runs[0].coordinatorId,runs[1].coordinatorId);
  assert.deepEqual(calls.filter(c => c.runId === runs[0].id).map(c => c.kind), ['work', 'review', 'decision', 'work', 'review', 'decision']);
  assert.equal(calls.filter(c => c.kind === 'autopilot_next').length, 1, 'actual next-check proposes server-verified completion');
  assert.ok(current().autopilot.log.some(entry => entry.step === 'start-goal:1'));
  const packet = engine.exportBacklog(p.id), importedUpload = id();
  assert.match(packet.markdown, /실험 최대 14회/); assert.match(packet.markdown, /근거 참조/);
  const imported = engine.startIntakeSetup({ requestId: id(), uploads: [{ id: importedUpload, name: packet.name }] });
  await engine.addAttachment(imported.id, { uploadId: importedUpload, name: packet.name, text: packet.markdown });
  const fresh = store.get('projects', imported.id);
  assert.equal(fresh.intake.status, 'setup'); assert.equal(fresh.intake.planApproval, undefined); assert.equal(fresh.completion, undefined);
  assert.equal(fresh.continuation, undefined); assert.equal(store.all('runs').length, 2);
});
