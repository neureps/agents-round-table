import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, realpath, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { Store } from '../src/core/store.js';
import { Engine } from '../src/engine.js';
import { CliAdapters } from '../src/agents/adapters.js';
import { id } from '../src/core/util.js';
import { renderChatActions } from '../public/views/render-project-chat.js';
import { renderDecisionCard } from '../public/views/render-decisions.js';
import { buildChatContext, replyFormat } from '../src/goals/chat/context.js';

// 2026-11-29 운영: 「작업이 끝나면 적용」으로 기다리는 지시를 취소할 방법이 없었다(카드에 버튼이 없고 총괄에게 동작이 없었다).
async function world(t, { projectPatch = {} } = {}) {
  const root = await realpath(await mkdtemp(path.join(os.tmpdir(), 'rt-chat-c4-'))), folder = path.join(root, 'work'), records = path.join(root, 'data');
  await mkdir(folder);await mkdir(records, { recursive: true, mode: 0o700 });
  let at = Date.UTC(2026, 10, 22, 1, 17, 55);
  const store = new Store(), adapters = new CliAdapters();
  const calls = [];
  adapters.deliver = async (session, delivery, options = {}) => {
    calls.push({ session, delivery, options });
    if (typeof world.script === 'function') return world.script({ session, delivery, options });
    return { status: 'succeeded', nativeId: session.nativeId || id(), result: '대화 답변' };
  };
  const engine = new Engine(store, { adapters, now: () => at++ });
  engine.dataDir = records;
  t.after(async () => { world.script = null;await engine.shutdown();store.close();await rm(root, { recursive: true, force: true }); });
  const project = engine.createProject({ name: '시험 프로젝트' });
  const lead = await engine.createSession({ provider: 'codex', cwd: folder, mode: 'read-only', role: 'coordinator', name: '총괄' });
  const worker = await engine.createSession({ provider: 'codex', cwd: folder, mode: 'workspace-write', role: 'actor', name: '실행' });
  const saved = store.get('projects', project.id);
  Object.assign(saved, { roles: { preset: 'lead', lead: { provider: 'codex' }, worker: { provider: 'codex' }, leadSessionId: lead.id, workerSessionId: worker.id },
    intake: { status: 'confirmed', revision: 1, planApprovalRequired: true, folder, lead: { sessionId: lead.id, provider: 'codex' }, spec: { outcome: '검색 화면을 만든다' }, sources: {}, questions: [],
      firstGoals: [{ title: '첫 목표', description: '설명' }, { title: '둘째 목표', description: '설명' }], goalChoices: [{ id: id(), index: 0, status: 'proposed' }, { id: id(), index: 1, status: 'skipped' }] }, ...projectPatch });
  store.put('projects', saved);
  return { engine, store, project: saved, lead, worker, folder, records, calls, jump: ms => { at += ms; }, get: () => store.get('projects', project.id) };
}
const settle = async (engine, store) => { for (let i = 0; i < 300 && (engine.running.size || store.where('deliveries', 'status', 'queued').length); i++) await new Promise(r => setTimeout(r, 5)); };


const planItem = w => w.engine.decisions().items.find(i => i.projectId === w.project.id && i.kind === 'intakeplan');
const reply = (reply, actions) => JSON.stringify({ reply, actions });
const send = async (w, text) => { const sent = await w.engine.sendProjectChat(w.project.id, { requestId: id(), text }); await settle(w.engine, w.store); return sent; };


const waitingFix = w => {
  const run = { id: 'goal', projectId: w.project.id, status: 'waiting_result', version: 1, goal: '붓 자국', title: '붓 자국', startedAt: 1, createdAt: 1, criteria: [], sessionId: w.worker.id, coordinatorId: w.lead.id, iteration: 1, limits: {} };
  w.store.put('runs', run);
  w.store.put('deliveries', { id: 'work', runId: 'goal', projectId: w.project.id, sessionId: w.worker.id, kind: 'work', status: 'running', version: 1, createdAt: 2 });
  w.store.put('meta', { id: 'chat-action:x:0', kind: 'chat-action', projectId: w.project.id, deliveryId: 'x', n: 0, type: 'fix_goal', status: 'waiting', at: Date.UTC(2026, 10, 22, 1, 17, 0), args: { runId: 'goal', text: '빠르기별 붓 자국을 더하세요' }, summary: '빠르기별 붓 자국 지시', userText: '더해줘', actor: { channel: 'local' } });
  return () => w.store.get('meta', 'chat-action:x:0');
};
const finishWork = w => { const d = w.store.get('deliveries', 'work');d.status = 'succeeded';w.store.put('deliveries', d); };
const spyFix = w => { const applied = [];w.engine.applyDecisionFix = async (...args) => { applied.push(args); };return applied; };

test('a waiting instruction has a cancel button in the Decision Inbox and in the chat; cancelled, it is never applied', async t => {
  const w = await world(t), row = waitingFix(w), applied = spyFix(w);
  const card = w.engine.decisions().items.find(i => i.kind === 'chataction');
  assert.deepEqual(card.options.map(o => o.id), ['cancel']);assert.equal(card.info, true, 'still not counted as something to decide');
  assert.match(renderDecisionCard(card), /data-decision-option="cancel"[\s\S]*취소/);
  assert.match(renderChatActions([row()]), /data-chat-action-cancel="chat-action:x:0"/);
  await w.engine.answerDecision({ id: card.id, option: 'cancel' }, {});
  assert.equal(row().status, 'cancelled');assert.match(row().reason, /취소/);
  finishWork(w);await w.engine.chatActionsTick();
  assert.equal(applied.length, 0);assert.ok(!w.engine.decisions().items.some(i => i.kind === 'chataction'));
  assert.match(renderChatActions([row()]), /취소됨/);
});

test('an instruction cancelled while the tick is working through earlier ones is skipped', async t => {
  const w = await world(t), row = waitingFix(w), applied = [];
  w.store.put('meta', { ...row(), id: 'chat-action:x:1', n: 1 });
  w.engine.applyDecisionFix = async () => { applied.push(1);await w.engine.answerChatAction(w.project.id, 'chat-action:x:1', 'cancel'); };
  await w.engine.chatActionsTick();
  assert.equal(applied.length, 1);assert.equal(w.store.get('meta', 'chat-action:x:1').status, 'cancelled');
});

test('while an instruction is being applied, cancelling it is refused instead of showing cancelled for something that went through', async t => {
  const w = await world(t), row = waitingFix(w);
  let release;w.engine.applyDecisionFix = () => new Promise(resolve => { release = resolve; });
  const ticking = w.engine.chatActionsTick();
  for (let i = 0; i < 100 && !release; i++) await new Promise(r => setTimeout(r, 2));
  await assert.rejects(w.engine.answerChatAction(w.project.id, row().id, 'cancel'), /적용하는 중/);
  release();await ticking;assert.equal(row().status, 'applied');
  await assert.rejects(w.engine.answerChatAction(w.project.id, row().id, 'cancel'), /이미/);
});

test('the user says "cancel that" in the chat: the coordinator is told the waiting instructions and can cancel one', async t => {
  const w = await world(t), plain = buildChatContext(w.engine, { project: w.get(), run: null, message: 'm' }).text;
  assert.ok(plain.endsWith(replyFormat(w.get(), { drop: true })) && !plain.includes('cancel_instruction'), 'with nothing waiting there is no cancel action');
  const row = waitingFix(w), applied = spyFix(w);
  let prompt = '';
  world.script = async ({ delivery }) => { prompt = delivery.body;return { status: 'succeeded', nativeId: id(), result: reply('취소했습니다.', [{ id: 'a1', type: 'cancel_instruction', args: { actionId: row().id }, summary: '취소' }]) }; };
  await send(w, '그거 취소해');
  assert.match(prompt, /기다리는 지시[\s\S]*\[chat-action:x:0\] .*빠르기별 붓 자국/);assert.match(prompt, /cancel_instruction \{actionId\}/);assert.match(prompt, /"type":"[^"]*cancel_instruction/);
  assert.equal(row().status, 'cancelled');
  const mine = w.store.where('meta', 'kind', 'chat-action').find(r => r.type === 'cancel_instruction');
  assert.equal(mine.status, 'applied');assert.match(mine.summary, /빠르기별 붓 자국/);
  finishWork(w);await w.engine.chatActionsTick();assert.equal(applied.length, 0);
});

test('an unknown or finished instruction cannot be cancelled, and nothing the user did not say cancels one', async t => {
  const w = await world(t), row = waitingFix(w);spyFix(w);
  const cancel = actionId => ({ id: 'a', type: 'cancel_instruction', args: { actionId }, summary: 's' });
  await w.engine.registerChatActions({ id: 'd1', projectId: w.project.id, userText: '취소', actor: { channel: 'local' } }, [cancel('chat-action:none:0')]);
  assert.equal(w.store.get('meta', 'chat-action:d1:0').status, 'refused');
  await w.engine.registerChatActions({ id: 'd2', projectId: w.project.id, userText: '', actor: { channel: 'local' } }, [cancel(row().id)]);
  assert.equal(w.store.get('meta', 'chat-action:d2:0').status, 'pending_click');assert.equal(row().status, 'waiting');
});
