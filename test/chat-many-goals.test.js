import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, realpath, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { Store } from '../src/core/store.js';
import { Engine } from '../src/engine.js';
import { CliAdapters } from '../src/agents/adapters.js';
import { id } from '../src/core/util.js';
import { chatRunOf } from '../src/goals/chat/binding.js';

// 결함 132: 끝나지 않은 목표가 둘 이상이면(시작 전 목표 포함) 총괄 대화가 「활성 목표가 여러 개」로 거절됐다. 대화는 프로젝트에 묶이고,
// 목표가 필요한 곳(문맥의 현재 목표·지시 적용)만 실행 중 → 결정 대기 → 가장 최근 순으로 고른다. 시작 전 목표는 고르지 않는다.
async function world(t, runs, { roles = true } = {}) {
  const root = await realpath(await mkdtemp(path.join(os.tmpdir(), 'rt-chat-many-'))), folder = path.join(root, 'work');
  await mkdir(folder);
  const adapters = new CliAdapters(), sent = [];
  adapters.diagnose = async () => ({ canTest: true, checks: ['installed', 'cwd', 'login', 'auth', 'trust'].map(key => ({ id: key, status: 'ready' })) });
  let answer = { reply: '알겠습니다.', actions: [] };
  adapters.deliver = async (session, delivery) => { sent.push(delivery);return { status: 'succeeded', nativeId: session.nativeId || id(), result: JSON.stringify(answer) }; };
  const store = new Store(), engine = new Engine(store, { adapters });
  t.after(async () => { await engine.shutdown();store.close();await rm(root, { recursive: true, force: true }); });
  const session = (key, role, mode) => { const row = { id: key, name: key, provider: 'codex', role, mode, state: 'idle', transport: 'managed', interface: 'cli', cwd: folder, instance: `i_${key}`, createdAt: 1 };store.put('sessions', row);return row; };
  session('lead', 'coordinator', 'read-only');session('worker', 'actor', 'workspace-write');session('other', 'actor', 'workspace-write');
  const project = engine.createProject({ name: 'billing' });
  if (roles) store.update('projects', project.id, p => { p.roles = { preset: 'lead', leadSessionId: 'lead', workerSessionId: 'worker' }; });
  for (const [i, r] of runs.entries()) store.put('runs', { projectId: project.id, version: 1, sessionId: 'lead', workerId: 'worker', criteria: [], nudge: { enabled: false }, createdAt: 100 + i, startedAt: 100 + i, limits: { durationMs: 3600000 }, cwd: folder, ...r });
  const say = async (text, reply) => {
    if (reply) answer = reply;
    const accepted = await engine.sendProjectChat(project.id, { requestId: id(), text, targetRole: 'coordinator' });
    for (let i = 0; i < 200 && !['succeeded', 'held', 'not_sent', 'uncertain'].includes(store.get('deliveries', accepted.deliveryId).status); i++) await new Promise(r => setTimeout(r, 10));
    await new Promise(r => setTimeout(r, 50));
    return store.get('deliveries', accepted.deliveryId);
  };
  return { engine, store, project, say, sent };
}
const four = [
  { id: 'done', goal: '끝난 목표', status: 'completed' },
  { id: 'going', goal: '도는 목표', status: 'waiting_result' },
  { id: 'next', goal: '다음 목표', status: 'paused', startedAt: null },
  { id: 'later', goal: '나중 목표', status: 'paused', startedAt: null }
];

for (const roles of [true, false]) test(`chat works with a running goal and two planned ones (project roles ${roles})`, async t => {
  const w = await world(t, four, { roles });
  const delivery = await w.say('지금 어디까지 됐나요?');
  assert.equal(delivery.status, 'succeeded', delivery.reason);
  assert.equal(delivery.binding.runId, 'going');
  const body = w.sent[0].body;
  assert.match(body, /현재 활성 목표: 도는 목표/);
  assert.match(body, /다른 열린 목표[^]*\[next\] 다음 목표 · 시작 전[^]*\[later\] 나중 목표 · 시작 전|다른 열린 목표[^]*\[later\] 나중 목표 · 시작 전[^]*\[next\] 다음 목표 · 시작 전/);
  assert.match(body, /\[going\]/, 'the id the instruction needs is shown');
  assert.equal(w.engine.projectChatView(w.project.id).activeRun.id, 'going');
});

test('a fix instruction without a goal id goes to the running goal', async t => {
  const w = await world(t, four);
  w.store.put('deliveries', { id: 'work', runId: 'going', version: 1, sessionId: 'worker', status: 'uncertain', kind: 'work' });
  await w.say('오류 문장도 고쳐 주세요', { reply: '고치겠습니다.', actions: [{ id: 'a1', type: 'fix_goal', args: { text: '오류 문장도 고친다' }, summary: '수정' }] });
  const [row] = w.store.where('meta', 'projectId', w.project.id).filter(m => m.kind === 'chat-action');
  assert.equal(row.args.runId, 'going');assert.notEqual(row.status, 'refused', row.reason);
});

test('only planned goals: chat still works and no goal is treated as current', async t => {
  const w = await world(t, four.slice(2));
  const delivery = await w.say('무엇부터 할까요?');
  assert.equal(delivery.status, 'succeeded', delivery.reason);
  assert.equal(delivery.binding.runId, null);
  assert.match(w.sent[0].body, /현재 진행 중인 목표는 없습니다\.[^]*다른 열린 목표/);
});

test('one started goal keeps the same request text as before (no extra list, no id)', async t => {
  const w = await world(t, four.slice(0, 2));
  await w.say('상태 알려 주세요');
  assert.doesNotMatch(w.sent[0].body, /다른 열린 목표|\[going\]/);
});

test('the goal an instruction applies to: running, then waiting for the user, then the most recent started one', () => {
  const run = (key, status, startedAt = 1) => ({ id: key, status, startedAt, createdAt: startedAt ?? 99 });
  assert.equal(chatRunOf([run('wait', 'awaiting_user', 5), run('go', 'evaluating', 2), run('plan', 'paused', null)]).id, 'go');
  assert.equal(chatRunOf([run('stop', 'paused', 9), run('wait', 'awaiting_user', 2)]).id, 'wait');
  assert.equal(chatRunOf([run('old', 'blocked', 2), run('new', 'paused', 7), run('done', 'completed', 20)]).id, 'new');
  assert.equal(chatRunOf([run('plan', 'paused', null), run('done', 'completed')]), null);
});
