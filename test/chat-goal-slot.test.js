import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, realpath, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { Store } from '../src/core/store.js';
import { Engine } from '../src/engine.js';
import { CliAdapters } from '../src/agents/adapters.js';
import { ResourceAuthority } from '../src/hardware/resource-authority.js';
import { id } from '../src/core/util.js';
import { renderChatActions } from '../public/views/render-project-chat.js';
import { holdsGoalSlot } from '../src/goals/run-lifecycle.js';

// 결함 133: 시작 전(등록만 한) 목표가 자리를 차지해, 대화로 맡긴 새 목표가 시작되지 않고 기다리다 만료됐다. 자리는 시작한 열린 목표만 차지한다.
async function world(t, { projectPatch = {} } = {}) {
  const root = await realpath(await mkdtemp(path.join(os.tmpdir(), 'rt-chat-slot-'))), folder = path.join(root, 'work'), records = path.join(root, 'data');
  await mkdir(folder);await mkdir(records, { recursive: true, mode: 0o700 });
  let at = Date.UTC(2026, 10, 22, 1, 17, 55);
  const store = new Store(), adapters = new CliAdapters();
  const calls = [];
  adapters.deliver = async (session, delivery, options = {}) => {
    calls.push({ session, delivery, options });
    if (typeof world.script === 'function') return world.script({ session, delivery, options });
    return { status: 'succeeded', nativeId: session.nativeId || id(), result: '대화 답변' };
  };
  // 목표를 실제로 시작하려면 이 기기의 예약이 켜져 있어야 한다(장치 목록은 비운다).
  const resources = new ResourceAuthority({ store, nodeId: 'test-node', manifestPath: path.join(records, 'resources.json'), inventory: async () => ({ resources: [] }) });
  await resources.initialize();resources.configure({ enabled: true, hostNodeId: 'test-node' });
  const engine = new Engine(store, { adapters, resources, now: () => at++ });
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
const reply = (reply, actions) => JSON.stringify({ reply, actions });
const send = async (w, text) => { const sent = await w.engine.sendProjectChat(w.project.id, { requestId: id(), text }); await settle(w.engine, w.store); return sent; };
const startReply = () => { world.script = async () => ({ status: 'succeeded', nativeId: id(), result: reply('시작합니다', [{ type: 'start_goal', args: { title: '새 목표', goal: '본문' } }]) }); };
const action = w => w.store.where('meta', 'kind', 'chat-action')[0];
const drain = async w => { for (let i = 0; i < 400 && action(w).status === 'waiting' && action(w).reason === '곧 시작합니다.'; i++) { await w.engine.chatActionsTick();await new Promise(r => setTimeout(r, 5)); } };
const planned = (w, key, over = {}) => w.store.put('runs', { id: key, projectId: w.project.id, version: 1, goal: `${key} 목표`, status: 'paused', startedAt: null, createdAt: 1, criteria: [], cwd: w.folder, sessionId: w.worker.id, nudge: { enabled: false }, limits: { durationMs: 3600000 }, ...over });

test('only planned goals: a new goal from the chat starts right away', async t => {
  const w = await world(t);
  planned(w, 'one');planned(w, 'two');
  startReply();await send(w, '새 목표를 만들어 진행해 주세요');
  for (let i = 0; i < 4000 && action(w).status === 'waiting'; i++) { await w.engine.chatActionsTick();await new Promise(r => setTimeout(r, 5)); }
  assert.equal(action(w).status, 'applied', `${action(w).status} ${action(w).reason}`);
  const made = w.store.get('runs', action(w).runId);
  assert.notEqual(made.startedAt, null, made.reason);
  for (const key of ['one', 'two']) assert.equal(w.store.get('runs', key).startedAt, null, 'the planned goals stay as they were');
});

test('a running goal makes it wait, says so in the chat and the inbox, and it starts when that goal ends', async t => {
  const w = await world(t);
  planned(w, 'going', { status: 'waiting_result', startedAt: 5, sessionId: w.worker.id });
  startReply();await send(w, '새 목표를 만들어 진행해 주세요');await drain(w);
  const row = action(w);
  assert.equal(row.status, 'waiting');assert.equal(row.reason, '앞 목표가 끝나면 시작됩니다.');
  assert.match(renderChatActions(w.engine.chatActionsOf(row.deliveryId)), /앞 목표가 끝나면 시작됩니다\./);
  const card = w.engine.decisions().items.find(i => i.kind === 'chataction' && i.chatActionId === row.id);
  assert.match(card.detail, /앞 목표가 끝나면 시작됩니다\./);
  w.store.put('runs', { ...w.store.get('runs', 'going'), status: 'completed' });
  for (let i = 0; i < 4000 && action(w).status === 'waiting'; i++) { await w.engine.chatActionsTick();await new Promise(r => setTimeout(r, 5)); }
  assert.equal(action(w).status, 'applied', `${action(w).status} ${action(w).reason}`);
  assert.notEqual(w.store.get('runs', action(w).runId).startedAt, null, w.store.get('runs', action(w).runId).reason);
});

test('a wait that runs past the limit is told to the user, who can try again', async t => {
  const w = await world(t);
  planned(w, 'going', { status: 'waiting_result', startedAt: 5 });
  startReply();await send(w, '새 목표를 만들어 진행해 주세요');await drain(w);
  w.jump(7 * 3600000);await w.engine.chatActionsTick();
  assert.equal(action(w).status, 'refused');assert.match(action(w).reason, /앞 목표가 6시간 안에 끝나지 않아/);
  const failed = w.engine.decisions().items.find(i => i.kind === 'chatfail');
  assert.ok(failed && failed.notify);
  await w.engine.answerDecision({ id: failed.id, option: 'retry' }, {});
  assert.equal(action(w).status, 'waiting');assert.equal(action(w).reason, '앞 목표가 끝나면 시작됩니다.');
});

test('the goal slot: not for a goal nobody has started; kept for started goals and for goals created to start right away', () => {
  const project = { id: 'p' }, run = over => ({ status: 'paused', startedAt: null, ...over });
  assert.equal(holdsGoalSlot(project, run()), false);
  assert.equal(holdsGoalSlot(project, run({ startRequested: true })), true, 'a goal created to start right away keeps it even if starting failed');
  assert.equal(holdsGoalSlot(project, run({ startedAt: 3 })), true, 'a started goal that was paused still holds it');
  for (const status of ['ready', 'waiting_result', 'awaiting_user', 'blocked']) assert.equal(holdsGoalSlot(project, run({ status, startedAt: 3 })), true, status);
});
