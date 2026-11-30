import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, realpath } from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { Store } from '../src/core/store.js';
import { Engine } from '../src/engine.js';
import { CliAdapters } from '../src/agents/adapters.js';
import { id } from '../src/core/util.js';
import { renderProjectChatFeed } from '../public/views/render-project-chat.js';

// 2026-11-29 운영 결함: 남아 있던 진척 없음 복구 기록(결정 안내를 보내지 못함)이 사용자의 「수정 요청」을 가로채 목표를 막았다. 지시는 나가지 않았다.
const NOTE = '위 질감이 아래 질감을 완전히 가려 주세요';
async function world(t, { decisionStatus = 'not_sent' } = {}) {
  const cwd = await realpath(await mkdtemp(path.join(os.tmpdir(), 'rt-decide-')));
  const store = new Store(), calls = [], adapters = new CliAdapters();
  adapters.deliver = async (s, d, opts) => { opts.beforeDispatch?.();calls.push(d);
    const reply = d.kind === 'work' ? { criteria: [{ id: 'task', passed: false, reason: '미충족' }] } : { criteria: [], feedback: '독립 리뷰' };
    return { status: 'succeeded', nativeId: s.nativeId || id(), result: JSON.stringify(reply) };
  };
  const engine = new Engine(store, { adapters });
  t.after(async () => { await engine.shutdown();store.close(); });
  const make = extra => engine.createSession({ provider: 'codex', cwd, mode: 'workspace-write', ...extra });
  const lead = await make(), worker = await make(), reviewer = await make({ mode: 'read-only', role: 'reviewer' });
  const created = await engine.createRun({ sessionId: lead.id, workerId: worker.id, reviewerId: reviewer.id, decisionFlow: true, delegateDecisions: true, goal: 'Small local task', criteria: [{ id: 'task', type: 'actor', label: '작업' }, { id: 'confirm', type: 'manual', label: '확인' }] });
  const run = engine.run(created.id);run.requiresReservation = true;run.reservationSkipped = true;store.put('runs', run);engine.change(run.id, 'resume');
  const cycle = async () => { await engine.tick();await Promise.all([...engine.running.values()].map(j => j.promise)); };
  for (let n = 0; n < 3; n++) await cycle();
  // 작업 조건은 통과한 것으로 두고(승인하면 끝나도록), 결정 안내는 원하는 상태로 만든다.
  const held = engine.run(run.id);assert.equal(held.noProgressReview.stage, 'decision');
  held.criteria[0].status = 'passed';held.status = 'awaiting_user';store.put('runs', held);
  const decision = store.get('deliveries', held.noProgressReview.decisionId);
  decision.status = decisionStatus;store.put('deliveries', decision);
  const answer = (passed, note, by = null) => engine.manual(run.id, 'confirm', passed, note, engine.run(run.id).lastDeliveryId, undefined, undefined, undefined, { by });
  return { store, engine, calls, cycle, answer, decision: () => store.get('deliveries', decision.id), run: () => engine.run(run.id), works: () => calls.filter(d => d.kind === 'work') };
}

test('a revision request after an unsent coordinator guide goes out as work, and the words stay in the goal and in the chat', async t => {
  const w = await world(t), before = w.works().length, result = w.run().lastDeliveryId;
  w.answer(false, NOTE);
  assert.equal(w.run().noProgressReview, undefined);assert.equal(w.run().supersededRecovery.stage, 'decision');
  await w.cycle();
  assert.notEqual(w.run().status, 'blocked', w.run().reason);
  assert.equal(w.works().length, before + 1);assert.ok(w.works().at(-1).body.includes(NOTE));
  assert.equal(w.run().criteria[1].evidence.at(-1).detail, NOTE);
  const line = w.store.streamSince(result, 0, 100).map(r => r.entry).find(e => e.type === 'user');
  assert.match(line.text, /^수정 요청: 위 질감이/);
  const feed = renderProjectChatFeed([{ ...w.store.get('deliveries', result), targetRole: 'worker', entries: w.store.streamSince(result, 0, 100) }]);
  assert.match(feed, /위 질감이 아래 질감을/);
});

test('an approval after an unsent coordinator guide completes the goal', async t => {
  const w = await world(t);
  w.answer(true, '');
  await w.cycle();
  assert.equal(w.run().status, 'completed', w.run().reason);assert.equal(w.run().noProgressReview, undefined);
});

test('a user decision while the coordinator guide is still queued wins: the guide is cancelled', async t => {
  const w = await world(t, { decisionStatus: 'queued' });
  w.answer(false, NOTE);
  assert.equal(w.decision().status, 'cancelled');
  await w.cycle();assert.ok(w.works().at(-1).body.includes(NOTE));
});

test('while the coordinator is judging, the decision is refused with the reason and nothing changes; the same decision works afterwards', async t => {
  const w = await world(t, { decisionStatus: 'running' }), before = w.run();
  assert.throws(() => w.answer(false, NOTE), /총괄이 이 결과를 판단하는 중/);
  assert.equal(w.run().noProgressReview.stage, 'decision');assert.equal(w.run().criteria[1].evidence.length, before.criteria[1].evidence.length);
  const decision = w.decision();decision.status = 'not_sent';w.store.put('deliveries', decision);
  w.answer(false, NOTE);await w.cycle();assert.ok(w.works().at(-1).body.includes(NOTE));
});

test('the coordinator deciding in the user\'s place after a dead guide closes it and follows the usual limits (no new automatic recovery)', async t => {
  const w = await world(t);
  w.answer(false, NOTE, 'quiet-lead');
  assert.equal(w.run().noProgressReview.stage, 'stopped');
  await w.cycle();
  assert.doesNotMatch(w.run().reason, /복구 전달은 보내지 못했습니다/);assert.match(w.run().reason, /진척 없음/);      // 무진척 한도는 그대로다(결함 74의 규칙)
  assert.ok(!w.store.streamSince(w.run().lastDeliveryId, 0, 100).some(r => r.entry.type === 'user'), 'not shown as the user\'s words');
});
