import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, realpath, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { Store } from '../src/core/store.js';
import { Engine } from '../src/engine.js';
import { CliAdapters } from '../src/agents/adapters.js';
import { id } from '../src/core/util.js';
import { renderIdeExplorer } from '../public/views/render-ide-shell.js';
import { renderIntakeCard } from '../public/views/render-intake.js';
import { renderProjectChatFeed } from '../public/views/render-project-chat.js';

// 2026-11-30 운영: 이미 끝낸 일과 같은 후보가 계획에 남았는데, 승인한 계획의 대기 후보는 사용자도 총괄도 뺄 수 없었다.
async function world(t) {
  const root = await realpath(await mkdtemp(path.join(os.tmpdir(), 'rt-drop-'))), folder = path.join(root, 'work'), data = path.join(root, 'data');
  await mkdir(folder);await mkdir(data, { recursive: true, mode: 0o700 });
  let at = Date.UTC(2026, 10, 29, 18, 0);
  const store = new Store(), adapters = new CliAdapters(), calls = [];
  const w = { script: null };
  adapters.deliver = async (session, delivery) => { calls.push(delivery);return { status: 'succeeded', nativeId: session.nativeId || id(), result: w.script ?? '대화 답변' }; };
  const engine = new Engine(store, { adapters, now: () => at++ });engine.dataDir = data;
  t.after(async () => { await engine.shutdown();store.close();await rm(root, { recursive: true, force: true }); });
  const project = engine.createProject({ name: '게임' });
  const lead = await engine.createSession({ provider: 'codex', cwd: folder, mode: 'read-only', role: 'coordinator' }), worker = await engine.createSession({ provider: 'codex', cwd: folder, mode: 'workspace-write', role: 'actor' });
  const saved = store.get('projects', project.id), ids = [id(), id(), id()];
  Object.assign(saved, { roles: { preset: 'lead', lead: { provider: 'codex' }, worker: { provider: 'codex' }, leadSessionId: lead.id, workerSessionId: worker.id },
    intake: { status: 'confirmed', revision: 1, planApprovalRequired: true, folder, lead: { sessionId: lead.id, provider: 'codex' }, spec: { outcome: '게임' }, sources: {}, questions: [],
      firstGoals: [{ title: '규칙 만들기', description: 'a' }, { title: '설정 화면 적용', description: 'b' }, { title: '시험 보강', description: 'c' }],
      goalChoices: [{ id: ids[0], index: 0, status: 'created', runId: 'r0' }, { id: ids[1], index: 1, status: 'proposed' }, { id: ids[2], index: 2, status: 'proposed' }] } });
  store.put('projects', saved);
  store.put('runs', { id: 'r0', projectId: project.id, version: 1, goal: '규칙 만들기', status: 'completed', createdAt: 1, criteria: [] });
  const get = () => store.get('projects', project.id);
  engine.approveIntakePlan(project.id, 'approve', { planDigest: engine.intakePlanSnapshot(get()).digest });
  const settle = async () => { for (let i = 0; i < 300 && (engine.running.size || store.where('deliveries', 'status', 'queued').length); i++) await new Promise(r => setTimeout(r, 5)); };
  const choice = i => get().intake.goalChoices.find(c => c.index === i);
  return Object.assign(w, { engine, store, id: project.id, ids, get, choice, calls, settle, row: i => get().continuation.items.find(x => x.id === ids[i]),
    send: async text => { await engine.sendProjectChat(project.id, { requestId: id(), text });await settle(); } });
}

test('dropping a waiting candidate removes it from the plan as excluded, keeps the other approvals and is written in the chat', async t => {
  const w = await world(t);
  w.engine.dropPlanCandidate(w.id, w.ids[1], {});
  assert.equal(w.choice(1).status, 'skipped');
  assert.ok(w.engine.planGoalAuthorization(w.get(), w.choice(2)), 'the other candidate stays approved');
  assert.equal(w.engine.intakePlanSnapshot(w.get()).candidates.length, 0, 'nothing has to be approved again');
  assert.equal(w.row(1).status, 'excluded');
  w.engine.syncContinuation(w.id, { force: true });
  assert.equal(w.row(1).status, 'excluded', 'it stays excluded');
  assert.equal(w.engine.decisions().items.some(i => i.kind === 'continuationitem' && i.ledgerItemId === w.ids[1]), false, 'no "unfinished work" card for it');
  assert.equal(w.row(1).reason, '계획에서 뺀 후보입니다.');
  const view = w.engine.projectChatView(w.id);
  assert.equal(view.notes.length, 1);assert.match(view.notes[0].summary, /후보 제외: 설정 화면 적용/);
  assert.match(renderProjectChatFeed(view.deliveries, { notes: view.notes }), /후보 제외: 설정 화면 적용/);
  assert.match(renderProjectChatFeed(view.deliveries, { tab: 'decisions', notes: view.notes }), /후보 제외/);
});

test('a candidate that was already started, removed or does not exist cannot be dropped', async t => {
  const w = await world(t);
  for (const target of [w.ids[0], 'nothing']) assert.throws(() => w.engine.dropPlanCandidate(w.id, target, {}), e => e.status === 409);
  w.engine.dropPlanCandidate(w.id, w.ids[1], {});
  assert.throws(() => w.engine.dropPlanCandidate(w.id, w.ids[1], {}), e => e.status === 409);
});

test('the Coordinator is told about drop_candidate only while a candidate waits, and can drop one the user asks for', async t => {
  const w = await world(t);
  w.script = JSON.stringify({ reply: '뺐습니다', actions: [{ type: 'drop_candidate', args: { candidateId: '1', reason: '이미 끝낸 일' } }] });
  await w.send('「설정 화면 적용」 후보는 빼 주세요');
  assert.match(w.calls[0].body, /drop_candidate \{candidateId, reason\}/);
  assert.equal(w.choice(1).status, 'skipped');assert.equal(w.choice(2).status, 'proposed');
  assert.match(w.row(1).exclusion.reason, /이미 끝낸 일/);
  const view = w.engine.projectChatView(w.id), actions = view.deliveries.flatMap(d => d.chatActions);
  assert.deepEqual(actions.map(a => [a.type, a.status]), [['drop_candidate', 'applied']]);
  assert.match(actions[0].summary, /후보 제외: 설정 화면 적용/);
  assert.equal(view.notes.length, 0, 'not shown twice');
  w.engine.dropPlanCandidate(w.id, w.ids[2], {});
  w.script = '답';await w.send('남은 것 알려 주세요');
  assert.doesNotMatch(w.calls.at(-1).body, /drop_candidate \{candidateId|\|drop_candidate/);
});

test('waiting candidates have a remove button in the sidebar and the project card', async t => {
  const w = await world(t), state = { projects: [w.get()], runs: w.store.all('runs'), deliveries: [], sessions: [] };
  const sidebar = renderIdeExplorer(state, { selectedProject: w.id }), card = renderIntakeCard(w.get(), { open: true });
  for (const html of [sidebar, card]) {
    assert.equal((html.match(/data-drop-candidate=/g) || []).length, 2, html);
    assert.ok(html.includes(`data-drop-candidate="${w.ids[1]}"`));assert.match(html, /빼기/);
  }
  w.engine.dropPlanCandidate(w.id, w.ids[1], {});w.engine.dropPlanCandidate(w.id, w.ids[2], {});
  const after = { ...state, projects: [w.get()] };
  assert.doesNotMatch(renderIdeExplorer(after, { selectedProject: w.id }) + renderIntakeCard(w.get(), {}), /data-drop-candidate/);
});
