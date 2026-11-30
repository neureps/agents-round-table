import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, realpath, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { Store } from '../src/core/store.js';
import { Engine } from '../src/engine.js';
import { CliAdapters } from '../src/agents/adapters.js';
import { id } from '../src/core/util.js';
import { forceQuiet } from './helpers/quiet-v2.js';
import { parseChatReply, NEEDS_CLICK_KINDS } from '../src/goals/chat/actions.js';
import { renderChatActions, renderProjectChatFeed } from '../public/views/render-project-chat.js';
import { PUBLIC_ACTOR, LOCAL_ACTOR } from '../src/core/actor.js';

// C4: 프로젝트마다 대화 전용 총괄 세션, 읽기 범위 판정, 기록 기반 문맥, 멈춘 프로젝트에서도 대화.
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

test('C5 parse: a JSON reply gives reply and actions; plain text is only a reply with no actions', () => {
  assert.deepEqual(parseChatReply(reply('답', [{ type: 'pause_project' }])), { reply: '답', actions: [{ type: 'pause_project' }] });
  assert.deepEqual(parseChatReply('그냥 글입니다'), { reply: '그냥 글입니다', actions: [] });
  assert.deepEqual(parseChatReply('```json\n{"reply":"펜스","actions":"x"}\n```'), { reply: '펜스', actions: [] });
  assert.equal(parseChatReply(reply('많음', Array.from({ length: 9 }, () => ({ type: 'pause_project' })))).actions.length, 5, 'at most five per reply');
});

test('C5 apply: a clear instruction becomes an action that is applied through the decision path, recorded as the user via chat, and reported in the chat', async t => {
  const w = await world(t);
  const item = planItem(w);
  assert.ok(item, 'the plan item is open');
  world.script = async () => ({ status: 'succeeded', nativeId: id(), result: reply('계획을 보류했습니다.', [{ id: 'a1', type: 'decision', args: { itemId: item.id, option: 'later' }, summary: '계획 보류' }]) });
  const sent = await send(w, '이 계획은 일단 보류해 줘');
  const d = w.store.get('deliveries', sent.deliveryId);
  assert.equal(d.status, 'succeeded');assert.equal(d.result, '계획을 보류했습니다.', 'the chat shows the reply text, not the JSON');
  const [row] = w.store.where('meta', 'kind', 'chat-action');
  assert.equal(row.status, 'applied');assert.deepEqual(row.actor, { role: 'user', channel: 'local' });assert.equal(row.userText, '이 계획은 일단 보류해 줘');
  assert.ok(w.get().intake.planDeferred, 'the plan was put on hold by the normal decision path');
  const record = w.store.where('meta', 'kind', 'decision-record').find(r => r.decisionKind === 'chat_action');
  assert.ok(record && record.actor.role === 'user' && record.actor.channel === 'local' && record.details.userText === '이 계획은 일단 보류해 줘');
  const view = w.engine.projectChatView(w.project.id, { limit: 50 });
  assert.equal(view.deliveries.find(x => x.id === sent.deliveryId).chatActions[0].status, 'applied');
});

test('C5 ambiguity: a reply without actions applies nothing', async t => {
  const w = await world(t);
  world.script = async () => ({ status: 'succeeded', nativeId: id(), result: reply('어느 계획을 말씀하시나요?', []) });
  await send(w, '그거 해');
  assert.equal(w.store.where('meta', 'kind', 'chat-action').length, 0);assert.equal(w.get().intake.planDeferred ?? null, null);
});

test('C5 validation: the model cannot name a closed item or an unknown option, and cannot switch needsClick off for a permission-widening kind', async t => {
  const w = await world(t);
  const item = planItem(w);
  world.script = async () => ({ status: 'succeeded', nativeId: id(), result: reply('시도', [
    { type: 'decision', args: { itemId: 'nope', option: 'later' }, summary: '없는 항목' },
    { type: 'decision', args: { itemId: item.id, option: 'zzz' }, summary: '없는 선택지' },
    { type: 'fix_goal', args: { runId: 'no-run', text: 'x' }, summary: '없는 목표' },
    { type: 'delete_everything', args: {}, summary: '모르는 종류' }]) });
  await send(w, '여러 가지');
  const rows = w.store.where('meta', 'kind', 'chat-action').sort((a, b) => a.n - b.n);
  assert.deepEqual(rows.map(r => r.status), ['refused', 'refused', 'refused', 'refused']);
  assert.ok(rows.every(r => r.reason));assert.equal(w.get().intake.planDeferred ?? null, null, 'nothing changed');
  for (const kind of ['access', 'approval', 'approvalgroup', 'certificate', 'latestart', 'busyhold', 'release']) assert.ok(NEEDS_CLICK_KINDS.includes(kind), kind);
  const check = w.engine.checkChatAction(w.get(), { type: 'decision' }, { itemId: 'g1', option: 'grant' }, [{ id: 'g1', kind: 'access', title: '접근', options: [{ id: 'grant', label: '허용' }] }]);
  assert.equal(check.needsClick, true, 'the server turns it on whatever the model said');
});

test('C5 needsClick: a flagged action waits for the card button; public clicks follow the inbox rule; cancel works', async t => {
  const w = await world(t);
  const item = planItem(w);
  world.script = async () => ({ status: 'succeeded', nativeId: id(), result: reply('확인 후 적용', [{ type: 'decision', args: { itemId: item.id, option: 'later' }, summary: '계획 보류', needsClick: true }]) });
  await send(w, '보류');
  let [row] = w.store.where('meta', 'kind', 'chat-action');
  assert.equal(row.status, 'pending_click');assert.equal(w.get().intake.planDeferred ?? null, null, 'not applied yet');
  // 공개 주소에서도 결정함과 같은 기준으로 적용된다. 결정함이 403을 주는 종류만 「이 기기에서만」으로 남는다.
  const real = w.engine.answerDecision.bind(w.engine);
  w.engine.answerDecision = async () => { throw Object.assign(new Error('주관 기기 네트워크 설정은 이 기기 앞에서 하세요.'), { status: 403 }); };
  const held = await w.engine.answerChatAction(w.project.id, row.id, 'apply', { actor: PUBLIC_ACTOR });
  assert.equal(held.status, 'pending_click');assert.equal(held.reason, '이 기기에서만 적용할 수 있습니다.');
  w.engine.answerDecision = real;
  assert.match(renderChatActions(w.engine.chatActionsOf(row.deliveryId)), /이 기기에서만 적용할 수 있습니다/);
  const html = renderChatActions(w.engine.chatActionsOf(row.deliveryId));
  assert.match(html, new RegExp(`data-chat-action-apply="${row.id}"`));assert.match(html, /확인 필요/);
  await w.engine.answerChatAction(w.project.id, row.id, 'apply', { actor: LOCAL_ACTOR });
  row = w.store.get('meta', row.id);
  assert.equal(row.status, 'applied');assert.ok(w.get().intake.planDeferred);
  await assert.rejects(w.engine.answerChatAction(w.project.id, row.id, 'apply'), { status: 409 }, 'already handled');
  const w2 = await world(t);
  world.script = async () => ({ status: 'succeeded', nativeId: id(), result: reply('확인 후', [{ type: 'pause_project', args: {}, summary: '일시정지', needsClick: true }]) });
  await send(w2, '멈춰');
  const [pending] = w2.store.where('meta', 'kind', 'chat-action');
  await w2.engine.answerChatAction(w2.project.id, pending.id, 'cancel');
  assert.equal(w2.store.get('meta', pending.id).status, 'cancelled');
});

test('C5 lease wait: a busy agent makes the action wait (shown as such) and the tick applies it later; it gives up after six hours', async t => {
  const w = await world(t);
  const item = planItem(w);
  world.script = async () => ({ status: 'succeeded', nativeId: id(), result: reply('적용할게요', [{ type: 'decision', args: { itemId: item.id, option: 'later' }, summary: '계획 보류' }]) });
  const original = w.engine.answerDecision.bind(w.engine);let busy = true;
  w.engine.answerDecision = async (...args) => { if (busy) throw Object.assign(new Error('같은 에이전트가 다른 일을 하고 있습니다'), { status: 409, transient: true });return original(...args); };
  await send(w, '보류해 줘');
  let [row] = w.store.where('meta', 'kind', 'chat-action');
  assert.equal(row.status, 'waiting');assert.match(renderChatActions(w.engine.chatActionsOf(row.deliveryId)), /작업 중이라 끝나면 적용합니다/);
  busy = false;await w.engine.chatActionsTick();
  assert.equal(w.store.get('meta', row.id).status, 'applied');assert.ok(w.get().intake.planDeferred);
  const w3 = await world(t);
  const item3 = planItem(w3);
  world.script = async () => ({ status: 'succeeded', nativeId: id(), result: reply('x', [{ type: 'decision', args: { itemId: item3.id, option: 'later' }, summary: '보류' }]) });
  w3.engine.answerDecision = async () => { throw Object.assign(new Error('같은 에이전트가 다른 일을 하고 있습니다'), { status: 409, transient: true }); };
  await send(w3, '보류');
  w3.jump(6 * 3_600_000 + 100_000);await w3.engine.chatActionsTick();
  const [late] = w3.store.where('meta', 'kind', 'chat-action');
  assert.equal(late.status, 'refused');assert.match(late.reason, /시간이 지나도록/);
});

test('C5 quiet: under quiet mode the applied instruction is also in the quiet record as the user\'s (no review step)', async t => {
  const w = await world(t);
  forceQuiet(w.store, w.project.id, { state: 'idle', generation: 3 });
  const item = planItem(w);
  world.script = async () => ({ status: 'succeeded', nativeId: id(), result: reply('보류합니다', [{ type: 'decision', args: { itemId: item.id, option: 'later' }, summary: '계획 보류' }]) });
  await send(w, '지금은 보류해 줘');
  const row = w.store.where('meta', 'kind', 'quiet-decision').find(r => r.projectId === w.project.id);
  assert.ok(row, 'a quiet record exists');assert.equal(row.decidedBy, 'user');assert.match(row.summary, /사용자가 총괄 대화로 지시/);
});

test('C5 no user text: a reply without a user message (the coordinator speaking first) never applies at once; it waits for a click', async t => {
  const w = await world(t);
  const item = planItem(w);
  const ids = await w.engine.registerChatActions({ id: id(), projectId: w.project.id, userText: '', actor: { role: 'user', channel: 'local' } },
    [{ type: 'decision', args: { itemId: item.id, option: 'later' }, summary: '보류' }]);
  assert.equal(w.store.get('meta', ids[0]).status, 'pending_click');assert.equal(w.get().intake.planDeferred ?? null, null);
  await w.engine.tryChatAction(w.store.get('meta', ids[0]));
  assert.equal(w.store.get('meta', ids[0]).status, 'pending_click', 'even a direct apply attempt does not pass without a click');
  await w.engine.answerChatAction(w.project.id, ids[0], 'apply', { actor: PUBLIC_ACTOR });
  assert.equal(w.store.get('meta', ids[0]).status, 'applied');assert.ok(w.get().intake.planDeferred);
});

test('C5 view: the streamed text of a coordinator reply is shown as the reply text, not as the raw {reply, actions} JSON (found in the real-call check)', async t => {
  const w = await world(t);
  world.script = async () => ({ status: 'succeeded', nativeId: id(), result: reply('보이는 답', []) });
  const sent = await send(w, '인사');
  w.engine.recordStream(sent.deliveryId, { type: 'text', text: reply('보이는 답', []) });
  const d = w.engine.projectChatView(w.project.id, { limit: 50 }).deliveries.find(x => x.id === sent.deliveryId);
  const texts = d.entries.map(e => (e.entry || e)).filter(e => e.type === 'text').map(e => e.text);
  assert.deepEqual(texts, ['보이는 답']);
});

// 결함 8: 대화 총괄이 필요한 접근을 목록(request_access)으로 올릴 수 있다. 항상 클릭이 필요하고, 클릭해야 정책에 더한다.
test('request_access: needs are listed as a click card (always needsClick), nothing widens before the click, the click adds them to the policy; malformed needs are refused', async t => {
  const w = await world(t);
  const extra = path.join(w.folder, '..', 'extra-read');await mkdir(extra);
  world.script = async () => ({ status: 'succeeded', nativeId: id(), result: reply('접근을 올립니다', [{ type: 'request_access', summary: '읽기 폴더', needsClick: false,
    args: { needs: [{ kind: 'readFolder', value: extra, why: '입력 자료' }, { kind: 'network', value: 'GitHub 내려받기', why: '자료' }, { kind: 'bogus', value: 'x' }] } }]) });
  await send(w, '새 목표를 만들어 진행해 줘, 필요한 접근은 목록으로 올려');
  const [row] = w.store.where('meta', 'kind', 'chat-action');
  assert.equal(row.type, 'request_access');assert.equal(row.status, 'pending_click', 'always waits for the click, even though the reply said needsClick=false');
  assert.deepEqual(row.args.needs.map(n => n.kind), ['readFolder', 'network'], 'the malformed one is dropped');
  assert.match(row.summary, /접근 요청 2건/);
  assert.deepEqual((w.get().autonomyPolicy?.readFolders || []).filter(f => f.includes('extra-read')), [], 'not widened before the click');
  await assert.rejects(w.engine.tryChatAction({ ...row, status: 'pending', clicked: false }).then(r => { if (r.status !== 'applied') throw new Error('held'); }), /held/);
  assert.equal(w.store.get('meta', row.id).status, 'pending_click');
  assert.match(renderChatActions(w.engine.chatActionsOf(row.deliveryId)), new RegExp(`data-chat-action-apply="${row.id}"`));
  await w.engine.answerChatAction(w.project.id, row.id, 'apply', { actor: LOCAL_ACTOR });
  assert.equal(w.store.get('meta', row.id).status, 'applied');
  const { policy } = await w.engine.autonomyPolicyView(w.project.id);
  assert.ok(policy.readFolders.some(f => f.includes('extra-read')), 'the click added the read folder');
  const w2 = await world(t);
  world.script = async () => ({ status: 'succeeded', nativeId: id(), result: reply('x', [{ type: 'request_access', args: { needs: [{ kind: 'bogus', value: 'x' }] } }]) });
  await send(w2, '접근');
  assert.equal(w2.store.where('meta', 'kind', 'chat-action')[0].status, 'refused');
});

// 결함 33: 대화 request_access가 shell·writeFolder를 받는다. 모르는 kind는 카드 요약에 적고, 쓰기 폴더 안의 읽기 요청은 쓰기 폴더가 포함한다.
test('request_access with shell and writeFolder makes one card; the click raises the policy revision and sets shell and writeFolders; an unknown kind is named, not silently dropped; a read request inside the write folder adds no read folder', async t => {
  const w = await world(t);
  const parent = path.join(w.folder, '..', 'wf-parent');await mkdir(parent);const out = path.join(parent, 'judge-out');
  world.script = async () => ({ status: 'succeeded', nativeId: id(), result: reply('접근을 올립니다', [{ type: 'request_access', summary: '셸·쓰기', needsClick: true,
    args: { needs: [{ kind: 'shell', value: 'workFolder', why: 'node·python 실행' }, { kind: 'shell', value: 'network', why: '설치' }, { kind: 'shell', value: 'localServer', why: '서버' },
      { kind: 'writeFolder', value: out, why: '결과 저장' }, { kind: 'readFolder', value: out, why: '읽기' }, { kind: 'teleport', value: 'x' }] } }]) });
  await send(w, '필요한 접근을 목록으로 올려');
  const rows = w.store.where('meta', 'kind', 'chat-action');
  assert.equal(rows.length, 1, 'one card');
  const [row] = rows;
  assert.equal(row.status, 'pending_click');
  assert.match(row.summary, /적용하지 못함: kind teleport은\(는\) 지원하지 않아 뺐습니다/);
  assert.deepEqual(row.args.needs.map(n => n.kind), ['shell', 'shell', 'shell', 'writeFolder', 'readFolder']);
  const before = (await w.engine.autonomyPolicyView(w.project.id)).policy.revision;
  await w.engine.answerChatAction(w.project.id, row.id, 'apply', { actor: LOCAL_ACTOR });
  assert.equal(w.store.get('meta', row.id).status, 'applied');
  const { policy } = await w.engine.autonomyPolicyView(w.project.id);
  assert.ok(policy.revision > before, 'the revision went up');
  assert.deepEqual(policy.shell, { workFolder: true, network: true, localServer: true });
  assert.deepEqual(policy.writeFolders, [out]);
  assert.deepEqual((policy.readFolders || []).filter(f => f.includes('judge-out')), [], 'no separate read folder: the write folder includes reading');
  const w2 = await world(t);
  world.script = async () => ({ status: 'succeeded', nativeId: id(), result: reply('x', [{ type: 'request_access', args: { needs: [{ kind: 'teleport', value: 'x' }] } }]) });
  await send(w2, '접근');
  const refused = w2.store.where('meta', 'kind', 'chat-action')[0];
  assert.equal(refused.status, 'refused');assert.match(refused.reason, /적용하지 못함: kind teleport/);
});

// 결함 9: 대화 총괄이 사용자가 맡긴 새 목표를 start_goal로 시작한다.
test('start_goal: a user message "start new goal X" makes a run in this project; without user words it waits for a click; a running goal makes it wait; needs make a separate click card', async t => {
  const w = await world(t);
  world.script = async () => ({ status: 'succeeded', nativeId: id(), result: reply('시작합니다', [{ type: 'start_goal', summary: 'x', args: { title: '새 목표 X', goal: 'X를 만들고 결과 파일을 남긴다', completion: 'confirm',
    needs: [{ kind: 'readFolder', value: path.join(w.folder, '..', 'more'), why: '자료' }] } }]) });
  await send(w, '새 목표 X를 만들어 진행해 주세요');
  for (let i = 0; i < 4000 && w.store.where('meta', 'kind', 'chat-action').some(r => r.type === 'start_goal' && r.status === 'waiting'); i++) { await w.engine.chatActionsTick();await new Promise(r => setTimeout(r, 5)); }
  const rows = w.store.where('meta', 'kind', 'chat-action').sort((a, b) => a.id.localeCompare(b.id));
  const goal = rows.find(r => r.type === 'start_goal'), access = rows.find(r => r.type === 'request_access');
  assert.equal(goal.status, 'applied', `${goal.status} ${goal.reason}`);
  const runs = w.store.all('runs').filter(r => r.projectId === w.project.id);
  assert.equal(runs.length, 1);assert.match(runs[0].goal, /새 목표 X/);assert.equal(goal.runId, runs[0].id);
  const manual = runs[0].criteria.find(c => c.type === 'manual');
  assert.equal(manual?.origin?.kind, 'system_default_result_confirmation', '결함 49: the default completion condition is the same as a plan goal (not a user-only confirmation)');
  assert.equal(access.status, 'pending_click', 'the access request is its own click card');
  assert.match(renderChatActions(w.engine.chatActionsOf(goal.deliveryId)), /새 목표 시작/);
  // 같은 요청을 다시 적용해도 목표는 하나(요청 id가 행 id).
  w.store.put('meta', { ...goal, status: 'pending' });await w.engine.chatActionsTick().catch(() => {});await w.engine.tryChatAction(w.store.get('meta', goal.id));
  assert.equal(w.store.all('runs').filter(r => r.projectId === w.project.id).length, 1, 'no duplicate goal');
  // 진행 중인 목표가 있으면 기다린다.
  const running = runs[0];running.status = 'waiting_result';w.store.put('runs', running);
  const w2 = await world(t);
  const busy = { ...running, id: id(), projectId: w2.project.id };w2.store.put('runs', busy);
  world.script = async () => ({ status: 'succeeded', nativeId: id(), result: reply('대기', [{ type: 'start_goal', args: { title: '다음 목표', goal: '본문' } }]) });
  await send(w2, '다음 목표도 진행해 주세요');await w2.engine.chatActionsTick();
  const waiting = w2.store.where('meta', 'kind', 'chat-action')[0];
  assert.equal(waiting.status, 'waiting');assert.match(waiting.reason, /작업 중이라|끝나면/);
  assert.equal(w2.store.all('runs').filter(r => r.projectId === w2.project.id).length, 1);
  // 사용자 말이 없으면(총괄이 먼저 말함) 클릭을 기다린다.
  const w3 = await world(t);
  world.script = async () => ({ status: 'succeeded', nativeId: id(), result: reply('제안', [{ type: 'start_goal', args: { title: '제안 목표', goal: '본문' } }]) });
  await w3.engine.registerChatActions({ id: id(), projectId: w3.project.id, userText: '', actor: { channel: 'local' } }, [{ type: 'start_goal', args: { title: '제안 목표', goal: '본문' } }]);
  assert.equal(w3.store.where('meta', 'kind', 'chat-action')[0].status, 'pending_click');
  assert.equal(w3.store.all('runs').filter(r => r.projectId === w3.project.id).length, 0);
});
test('the chat coordinator prompt lists exactly the action types the server accepts', async () => {
  const { REPLY_FORMAT, replyFormat } = await import('../src/goals/chat/context.js');
  const { ACTION_TYPES } = await import('../src/goals/chat/actions.js');
  const listed = format => /"type":"([^"]+)"/.exec(format)[1].split('|').sort();
  // 취소 동작은 기다리는 지시가, 후보 빼기는 대기 중인 후보가 있을 때만 알린다.
  for (const project of [{}, { language: 'en' }]) assert.deepEqual(listed(replyFormat(project, { cancel: true, drop: true })), [...ACTION_TYPES].sort());
  assert.deepEqual(listed(REPLY_FORMAT), ACTION_TYPES.filter(type => !['cancel_instruction', 'drop_candidate'].includes(type)).sort());
});

// 결함 13: 사용자가 대화로 한 말(「지금 상태로 완료해 주세요」)이 근거이면 총괄이 사용자 확인(user_confirm) 결정에 승인으로 답할 수 있다.
test('a chat decision action can approve the user\'s own confirmation (user_confirm) on the user\'s word, completing the goal', async t => {
  const w = await world(t);
  const run = { id: id(), projectId: w.project.id, status: 'awaiting_user', goal: '스크립트 작성', version: 1, iteration: 1, startedAt: 10, createdAt: 1, cwd: w.folder, limits: {}, sessionId: w.worker.id, workerId: w.worker.id,
    criteria: [{ id: 'user_confirm', type: 'manual', label: '사용자가 결과를 확인하고 완료로 정한다', status: 'pending', evidence: [] }], decisionNotice: { status: 'done', summary: '확인만 남음', reason: '사용자 확인', options: [] } };
  const result = { id: id(), kind: 'work', runId: run.id, version: 1, projectId: w.project.id, sessionId: w.worker.id, status: 'succeeded', result: '결과 보고: C1~C4 작성 완료', summary: { conclusion: '작성 완료' }, createdAt: 5, startedAt: 5, finishedAt: 6, evaluated: true, attempts: 1 };
  w.store.put('deliveries', result);run.lastDeliveryId = result.id;
  w.store.put('runs', run);
  const item = w.engine.decisions().items.find(i => i.runId === run.id && i.kind === 'confirm');
  assert.ok(item);
  world.script = async () => ({ status: 'succeeded', nativeId: id(), result: reply('완료로 정합니다', [{ type: 'decision', args: { itemId: item.id, option: 'approve', text: '사용자가 대화로 지금 상태로 완료하라고 했다' }, summary: '완료' }]) });
  await send(w, 'C1~C4 목표를 지금 상태로 완료해 주세요');
  const [row] = w.store.where('meta', 'kind', 'chat-action');
  assert.equal(row.status, 'applied', `${row.status} ${row.reason}`);
  assert.equal(w.store.get('runs', run.id).status, 'completed');
});

// 결함 25: 한 답의 [승인, 수정] — 앞의 승인(완료)이 뒤의 수정 대상을 닫아 수정 지시가 조용히 버려졌다.
test('a fix_goal for a finished goal becomes a follow-up goal in the same project (one start path), and in one reply the fix is applied before the other actions', async t => {
  const w = await world(t);
  const done = { id: id(), projectId: w.project.id, status: 'completed', goal: '문서 정리\n본문', version: 1, createdAt: 1, criteria: [] };w.store.put('runs', done);
  const order = [], original = w.engine.tryChatAction.bind(w.engine);
  w.engine.tryChatAction = async row => { order.push(row.type);return original(row); };
  const item = planItem(w);
  await w.engine.registerChatActions({ id: id(), projectId: w.project.id, userText: '승인하고 26행 문구도 고쳐 주세요', actor: { channel: 'local' } },
    [{ type: 'decision', args: { itemId: item.id, option: 'later' }, summary: '보류' }, { type: 'fix_goal', args: { runId: done.id, text: '26행 문구 하나만 바꿔 주세요' }, summary: '문구 수정' }]);
  assert.equal(order[0], 'fix_goal', 'the fix goes first');
  const rows = w.store.where('meta', 'kind', 'chat-action'), fix = rows.find(r => r.type === 'fix_goal');
  assert.equal(fix.status, 'applied', `${fix.status} ${fix.reason}`);assert.equal(fix.followUp, true);
  const follow = w.store.all('runs').filter(r => r.projectId === w.project.id && r.id !== done.id);
  assert.equal(follow.length, 1);assert.match(follow[0].description ?? '', /26행 문구/);assert.match(follow[0].goal, /후속 수정: 문서 정리/);
  assert.equal(fix.runId, follow[0].id);
});

test('an instruction that could not be applied is not dropped silently: it is a decision item (retry / drop) and the project does not rest on an empty next-goals reply', async t => {
  const w = await world(t);forceQuiet(w.store, w.project.id);
  await w.engine.registerChatActions({ id: id(), projectId: w.project.id, userText: '고쳐 주세요', actor: { channel: 'local' } },
    [{ type: 'fix_goal', args: { runId: 'none', text: '고쳐' }, summary: '수정' }]);
  const row = w.store.where('meta', 'kind', 'chat-action')[0];assert.equal(row.status, 'refused');
  const item = w.engine.decisions().items.find(i => i.kind === 'chatfail');
  assert.ok(item, 'a failed-instruction item is open');assert.deepEqual(item.options.map(o => o.id), ['retry', 'drop']);
  assert.equal(w.engine.chatFailedActions(w.project.id).length, 1);
  await w.engine.answerDecision({ id: item.id, option: 'drop' }, { actor: LOCAL_ACTOR });
  assert.equal(w.engine.decisions().items.some(i => i.kind === 'chatfail'), false, 'dropped');
});

// 결함 26: 대화가 일으킨 깨움·재연결이 그 대화를 무효로 만들면 안 된다.
test('a chat whose target session was only reconnected (new instance) or whose project roles got an unrelated update is still sent; a real change is named and resent once automatically', async t => {
  const w = await world(t);
  const requeue = async () => { const d = w.store.all('deliveries').filter(x => x.kind === 'user_chat').sort((a, b) => a.createdAt - b.createdAt).at(-1);Object.assign(d, { status: 'queued', result: null });w.store.put('deliveries', d);await w.engine.dispatchProjectChat(d.id);await settle(w.engine, w.store);return w.store.get('deliveries', d.id); };
  const first = await send(w, '첫 대화');assert.equal(w.store.get('deliveries', first.deliveryId).status, 'succeeded');
  // 1) 재연결: 같은 세션의 등록 세대(instance)만 새로 만들어진다
  const d1 = w.store.all('deliveries').filter(x => x.kind === 'user_chat').sort((a, b) => a.createdAt - b.createdAt).at(-1), sid = d1.sessionId;
  w.store.update('sessions', sid, s => { s.instance = id(); });
  const before = w.calls.length, r1 = await requeue();
  assert.equal(r1.status, 'succeeded', `${r1.status} ${r1.reason}`);assert.ok(w.calls.length > before, 'it was delivered');
  // 2) 다른 역할 세션 교체·replaced 기록은 이 대화의 대상을 바꾸지 않는다
  const p = w.get();p.roles.replaced = [{ role: 'reviewerSessionId', from: null, to: id(), at: 5 }];p.roles.reviewerSessionId = id();w.store.put('projects', p);
  const r2 = await requeue();assert.equal(r2.status, 'succeeded', `${r2.status} ${r2.reason}`);
  // 3) 대상이 실제로 바뀌면(설정 지문) 어긋난 조건의 이름이 사유에 남고 지금 대상으로 한 번 자동으로 다시 보낸다
  const c0 = w.calls.length;w.store.update('sessions', sid, s => { s.effort = 'high'; });
  const r3 = await requeue();assert.equal(r3.status, 'succeeded', `${r3.status} ${r3.reason}`);assert.equal(r3.autoResent, true);assert.ok(w.calls.length > c0);
  // 4) 한 번 다시 보낸 뒤에도 어긋나면 사유에 조건 이름이 있다
  const d = w.store.get('deliveries', r3.id);Object.assign(d, { status: 'queued', result: null, binding: { ...d.binding, sessionFingerprint: 'x' } });w.store.put('deliveries', d);
  await w.engine.dispatchProjectChat(d.id);await settle(w.engine, w.store);
  const r4 = w.store.get('deliveries', d.id);assert.notEqual(r4.status, 'succeeded');assert.match(r4.reason, /어긋난 조건: 세션 설정/);
});

test('start_goal completion: only a stated user confirmation (userConfirm) or a test command sets it; a habitual "confirm" is the app default (defect 49)', async t => {
  const w = await world(t);
  const rows = [];
  for (const input of [{ completion: 'confirm' }, { completion: 'confirm', userConfirm: true }, { completion: 'command', command: 'npm test' }, {}]) {
    const id1 = id();
    await w.engine.registerChatActions({ id: id1, projectId: w.project.id, userText: '새 목표로 진행해 주세요', actor: { channel: 'local' } }, [{ type: 'start_goal', args: { title: 't', goal: 'g', ...input } }]);
    const row = w.store.where('meta', 'kind', 'chat-action').find(r => r.deliveryId === id1 && r.type === 'start_goal');
    rows.push(row?.args?.completion ?? null);
  }
  assert.deepEqual(rows, [null, 'confirm', 'command', null]);
});

// 결함 50: 쉬는 방해금지 프로젝트에서 재시작 표식 세션과 대화 전용 세션이 없는 상태로 대화를 보내도 전달이 만들어진다.
test('chat to a resting quiet project with restart-marked sessions and no chat session still creates the user_chat delivery', async t => {
  const w = await world(t);
  forceQuiet(w.store, w.project.id, { state: 'idle' });
  const p = w.get();p.quietMode.guardIdle = true;p.quietMode.idleReason = '남은 일 없음';p.autopilot = { steps: 0, failures: 0, log: [], stopped: null, mode: 'auto', generation: 1 };w.store.put('projects', p);
  for (const sid of [w.lead.id, w.worker.id]) { const s = w.store.get('sessions', sid);Object.assign(s, { state: 'disconnected', restartRecovered: true });w.store.put('sessions', s); }
  let sent, error = null;
  try { sent = await w.engine.sendProjectChat(w.project.id, { requestId: id(), text: '--min-count N 옵션을 바로 시작해 주세요' }); } catch (e) { error = e; }
  const rows = w.store.where('deliveries', 'projectId', w.project.id).filter(d => d.kind === 'user_chat');
  assert.equal(error, null);assert.equal(rows.length, 1);
  // 전달을 먼저 저장하고 그다음 깨운다(결함 50): 깨움 이벤트는 user_chat 대기열 이벤트보다 뒤에 있다.
  const events = w.store.events(0, 2000);
  const queued = events.find(e => e.kind === 'delivery.queued' && e.data.kind === 'user_chat'), wokeEvent = events.find(e => e.kind === 'project.quiet_wake' && e.data.source === 'chat');
  assert.ok(queued && wokeEvent && wokeEvent.seq > queued.seq, 'the wake comes after the saved delivery');
  // 전달을 만들 수 없으면(대상 연결 확인 필요) 오류로 돌려주고 깨우지도 않는다.
  const wakesBefore = events.filter(e => e.kind === 'project.quiet_wake').length;
  const lead2 = w.store.get('sessions', w.get().chatSession.sessionId);Object.assign(lead2, { state: 'disconnected' });w.store.put('sessions', lead2);
  await assert.rejects(w.engine.sendProjectChat(w.project.id, { requestId: id(), text: '실패해야 하는 대화' }), /연결을 확인/);
  assert.equal(w.store.events(0, 4000).filter(e => e.kind === 'project.quiet_wake').length, wakesBefore, 'a failed send does not wake');
});

test('chat after a restart-marked lead was revived (new instance) still creates the delivery with a fresh chat session', async t => {
  const w = await world(t);
  await send(w, '첫 대화');
  const before = w.get().chatSession.sessionId;
  const s = w.store.get('sessions', w.lead.id);Object.assign(s, { state: 'disconnected', restartRecovered: true });w.store.put('sessions', s);
  assert.equal(w.engine.reviveRestarted(w.lead.id), true);
  let sent, error = null;
  try { sent = await w.engine.sendProjectChat(w.project.id, { requestId: id(), text: '두 번째 대화' }); await settle(w.engine, w.store); } catch (e) { error = e; }
  console.log('RESULT2', error ? `ERR ${error.message}` : JSON.stringify(sent), 'newSession', w.get().chatSession.sessionId !== before);
  assert.equal(error, null);
  assert.equal(w.store.where('deliveries', 'projectId', w.project.id).filter(d => d.kind === 'user_chat').length, 2);
});

test('chat with a Claude lead whose session was just revived creates the delivery', async t => {
  const w = await world(t);
  const s = w.store.get('sessions', w.lead.id);Object.assign(s, { provider: 'claude', model: 'opus', effort: 'high', state: 'disconnected', restartRecovered: true });w.store.put('sessions', s);
  let sent, error = null;
  try { sent = await w.engine.sendProjectChat(w.project.id, { requestId: id(), text: '클로드 대화' }); await settle(w.engine, w.store); } catch (e) { error = e; }
  console.log('RESULT3', error ? `ERR ${error.message}` : JSON.stringify(sent));
  assert.equal(error, null);
});

// 2026-11-30 사용자 결정(「권장대로 가」, 배포 전 리뷰 6번): 대화로 맡긴 새 목표는 임시 완료(사용자 확인 대기) 목표를 기다리지 않고 시작한다. 사용자가 밤에 확인하지 않으면 지시와 계획이 함께 섰다.
// 같은 폴더에 동시에 쓰는 것은 폴더 대기(folder-writer)가 막는다. 진행 중·일시정지·막힘·결정 대기인 앞 목표는 지금처럼 기다린다.
test('start_goal: a provisional-done goal does not hold the request; a running, paused, blocked or waiting goal does, and it starts after that goal ends', async t => {
  const w = await world(t);
  forceQuiet(w.store, w.project.id);
  const base = { projectId: w.project.id, goal: '앞 목표', version: 1, iteration: 1, criteria: [], createdAt: 1 };
  const earlier = { ...base, id: id(), status: 'awaiting_user', provisionalDone: { generation: 1, at: 1 } };w.store.put('runs', earlier);
  const startOne = async text => {
    const rid = id();
    await w.engine.registerChatActions({ id: rid, projectId: w.project.id, userText: '새 목표로 진행해 주세요', actor: { channel: 'local' } }, [{ type: 'start_goal', args: { title: text, goal: text } }]);
    for (let i = 0; i < 40; i++) { await w.engine.chatActionsTick();await new Promise(r => setTimeout(r, 5)); }
    return w.store.where('meta', 'kind', 'chat-action').find(r => r.deliveryId === rid && r.type === 'start_goal');
  };
  let first = await startOne('--min-count 옵션');
  assert.equal(first.status, 'applied', `${first.status} ${first.reason}`);
  assert.ok(first.runId, 'the goal was made right away');
  // 이제 진행 중인 목표가 있다: 다음 요청은 기다린다.
  const running = w.store.get('runs', first.runId);
  const second = await startOne('두 번째 목표');
  for (const status of ['ready', 'waiting_result', 'evaluating', 'waiting_review', 'awaiting_user', 'paused', 'blocked']) {
    w.store.put('runs', { ...running, status, startedAt: 2 });await w.engine.chatActionsTick();
    assert.equal(w.store.get('meta', second.id).status, 'waiting', status);
  }
  w.jump(7 * 3600000);await w.engine.chatActionsTick();assert.equal(w.store.get('meta', second.id).status, 'waiting', 'it does not expire while the earlier goal waits for the user');
  w.store.put('runs', { ...running, status: 'completed' });
  for (let i = 0; i < 80; i++) { await w.engine.chatActionsTick();await new Promise(r => setTimeout(r, 5)); }
  const after = w.store.get('meta', second.id);
  assert.equal(after.status, 'applied', `${after.status} ${after.reason}`);
});

// 결함 C1·52: 모델이 start_goal에 needsClick을 켜도 목표는 곧 시작하고(권한은 따로 나온 카드), 이미 허용된 접근은 카드에서 빼며, 기다리는 사이 같은 제목의 목표가 끝났으면 시작하지 않는다.
test('start_goal: model needsClick is ignored, already-allowed needs are dropped, and a same-title goal finished while waiting stops the duplicate', async t => {
  const w = await world(t);
  world.script = async () => ({ status: 'succeeded', nativeId: id(), result: reply('시작', [{ type: 'start_goal', needsClick: true, args: { title: '옵션 추가', goal: '옵션을 만든다', completion: 'confirm',
    needs: [{ kind: 'writeFolder', value: w.folder, why: '작업 폴더' }] } }]) });
  await send(w, '옵션 추가를 진행해 주세요');
  const rows = w.store.where('meta', 'kind', 'chat-action');
  const goal = rows.find(r => r.type === 'start_goal');
  assert.notEqual(goal.status, 'pending_click', 'start_goal does not wait for a click');
  assert.equal(rows.filter(r => r.type === 'request_access').length, 0, 'the work folder is already writable: no access card');
  // 같은 제목의 목표가 기다리는 사이 끝났다.
  const w2 = await world(t);
  world.script = async () => ({ status: 'succeeded', nativeId: id(), result: reply('시작', [{ type: 'start_goal', args: { title: '중복 목표', goal: '본문', completion: 'confirm' } }]) });
  const busy = { id: id(), projectId: w2.project.id, status: 'waiting_result', goal: '다른 일', criteria: [], createdAt: 1 };w2.store.put('runs', busy);
  await send(w2, '중복 목표를 진행해 주세요');await w2.engine.chatActionsTick();
  const wait = w2.store.where('meta', 'kind', 'chat-action').find(r => r.type === 'start_goal');
  assert.equal(wait.status, 'waiting');
  w2.store.put('runs', { ...busy, status: 'completed' });w2.store.put('runs', { id: id(), projectId: w2.project.id, status: 'completed', goal: '중복 목표\n본문', criteria: [], createdAt: Date.now() + 1e9 });
  await w2.engine.chatActionsTick();
  const after = w2.store.get('meta', wait.id);
  assert.equal(after.status, 'refused');assert.match(after.reason, /같은 제목/);
});

test('3 (2): asking for the same access twice keeps one open click card (merged by dedupeKey); a different need makes a second card; after the click a new request makes a new card', async t => {
  const w = await world(t);
  const extra = path.join(w.folder, '..', 'extra-read-2');await mkdir(extra);
  const native = id(), ask = needs => { world.script = async () => ({ status: 'succeeded', nativeId: native, result: reply('접근', [{ type: 'request_access', summary: '접근', args: { needs } }]) }); };
  const cards = () => w.store.where('meta', 'kind', 'chat-action').filter(r => r.type === 'request_access');
  ask([{ kind: 'readFolder', value: extra, why: '자료' }]);await send(w, '접근을 올려 줘');
  ask([{ kind: 'readFolder', value: extra, why: '다시' }]);await send(w, '아까 그 접근 다시 올려 줘');
  assert.equal(cards().length, 1, 'the second identical request merged into the open card');
  assert.ok(cards()[0].dedupeKey);
  const other = path.join(w.folder, '..', 'extra-read-3');await mkdir(other);
  ask([{ kind: 'readFolder', value: other, why: '다른' }]);await send(w, '다른 폴더도');
  assert.equal(cards().length, 2, 'a different need is a different card');
  await w.engine.answerChatAction(w.project.id, cards()[0].id, 'apply', { actor: LOCAL_ACTOR });
  ask([{ kind: 'readFolder', value: extra, why: '또' }]);await send(w, '또 올려 줘');
  assert.equal(cards().length, 3, 'after the click the old card is not open, so a new request makes a new card');
});

test('defect 56: a click card waiting in the chat (pending_click) is also a decision-inbox card that applies through the same function; the chat does not list it twice; a waiting instruction shows as info', async t => {
  const w = await world(t);
  const extra = path.join(w.folder, '..', 'extra-read-56');await mkdir(extra);
  world.script = async () => ({ status: 'succeeded', nativeId: id(), result: reply('접근', [{ type: 'request_access', summary: '읽기 폴더', args: { needs: [{ kind: 'readFolder', value: extra, why: '입력' }] } }]) });
  await send(w, '필요한 접근을 올려 줘');
  const [row] = w.store.where('meta', 'kind', 'chat-action');
  assert.equal(row.status, 'pending_click');
  const card = w.engine.decisions({ actor: LOCAL_ACTOR }).items.find(i => i.kind === 'chataction' && i.chatActionId === row.id);
  assert.ok(card, 'the inbox shows the click card');assert.equal(card.here, true);assert.deepEqual(card.options.map(o => o.id), ['apply', 'cancel']);
  assert.equal(w.engine.chatOpenItems(w.project.id).some(i => i.kind === 'chataction'), false, 'the chat open-item list does not repeat it');
  assert.equal(w.engine.decisions({ actor: LOCAL_ACTOR }).items.filter(i => i.chatActionId === row.id).length, 1, 'once in the inbox');
  assert.equal((w.get().autonomyPolicy?.readFolders || []).some(f => f.includes('extra-read-56')), false, 'not widened before the click');
  await w.engine.answerDecision({ id: card.id, option: 'apply' }, { actor: LOCAL_ACTOR });
  assert.equal(w.store.get('meta', row.id).status, 'applied');
  const { policy } = await w.engine.autonomyPolicyView(w.project.id);
  assert.ok(policy.readFolders.some(f => f.includes('extra-read-56')), 'the inbox click did what the chat click does');
  assert.equal(w.engine.decisions({ actor: LOCAL_ACTOR }).items.some(i => i.chatActionId === row.id), false, 'applied cards leave the inbox');
  // 기다리는 지시는 정보 항목(선택지 없음, 알림 아님)
  w.store.put('meta', { id: 'chat-action:w:0', kind: 'chat-action', projectId: w.project.id, deliveryId: 'w', n: 0, type: 'start_goal', status: 'waiting', summary: '다음 목표', reason: '곧 시작합니다.', userText: '시작', at: 1, args: {} });
  const waiting = w.engine.decisions({ actor: LOCAL_ACTOR }).items.find(i => i.chatActionId === 'chat-action:w:0');
  assert.ok(waiting && waiting.info === true && waiting.notify === false);assert.deepEqual(waiting.options.map(o => o.id), ['cancel'], 'it can be taken back');
});

test('defect 53: a lead whose instance changed (reconnect, revive, restart) keeps its chat session; a real change (model) still makes a new one; an old-format fingerprint is accepted and upgraded', async t => {
  const w = await world(t);
  await send(w, '첫 대화');
  const first = w.get().chatSession;
  assert.ok(first?.sessionId);
  // instance만 바뀜(재시작·재연결 복귀가 하는 일)
  const lead = w.store.get('sessions', w.lead.id);lead.instance = id();w.store.put('sessions', lead);
  const same = await w.engine.ensureChatSession(w.project.id);
  assert.equal(same.id, first.sessionId, 'the same chat session after an instance change');
  assert.equal(w.store.all('sessions').filter(s => s.chatFor === w.project.id).length, 1, 'no new chat session was made');
  // 옛 지문(instance 포함)으로 저장돼 있어도 이어 쓰고 새 지문으로 올린다
  const { legacyFingerprintOf, fingerprintOf } = await import('../src/goals/chat/session.js');
  const p = w.get();p.chatSession.fingerprint = legacyFingerprintOf(w.store.get('sessions', w.lead.id));w.store.put('projects', p);
  assert.equal((await w.engine.ensureChatSession(w.project.id)).id, first.sessionId);
  assert.equal(w.get().chatSession.fingerprint, fingerprintOf(w.store.get('sessions', w.lead.id)), 'upgraded to the new format');
  // 모델이 바뀌면(진짜 구성 변경) 새로 만든다
  const changed = w.store.get('sessions', w.lead.id);changed.model = 'other-model';w.store.put('sessions', changed);
  const next = await w.engine.ensureChatSession(w.project.id);
  assert.notEqual(next.id, first.sessionId, 'a model change makes a new chat session');
});

// 결함 63: 재시작 표식만 있는 세션은 끊긴 것이 아니라 「쓸 때 다시 연결」 상태다. 사용자가 보내는 대화는 보낼 때 되살려서 보낸다.
test('63: chat to a restart-marked coordinator revives it at send time (one session.reconnected restart_recovered, delivery instance is the revived one)', async t => {
  const w = await world(t);
  await send(w, '첫 대화');
  const chatId = w.get().chatSession.sessionId;
  const s = w.store.get('sessions', chatId), oldInstance = s.instance;
  Object.assign(s, { state: 'disconnected', restartRecovered: true });w.store.put('sessions', s);
  const eventsBefore = w.store.events(0, 9000).filter(e => e.kind === 'session.reconnected').length;
  const sent = await w.engine.sendProjectChat(w.project.id, { requestId: id(), text: '재시작 뒤 대화' });await settle(w.engine, w.store);
  const revived = w.store.get('sessions', sent.sessionId);
  assert.notEqual(revived.state, 'disconnected');assert.notEqual(revived.restartRecovered, true);
  const reconnected = w.store.events(0, 9000).filter(e => e.kind === 'session.reconnected');
  assert.equal(reconnected.length, eventsBefore + 1);assert.equal(reconnected.at(-1).data.why, 'restart_recovered');
  const delivery = w.store.get('deliveries', sent.deliveryId);
  assert.equal(delivery.binding.instance, revived.instance, 'the row carries the revived instance');
  assert.notEqual(delivery.binding.instance, oldInstance);
});

test('63: a real disconnect (connectionIssue) or an app-connected session is still refused with 409', async t => {
  const w = await world(t);
  await send(w, '첫 대화');
  const chatId = w.get().chatSession.sessionId;
  const s = w.store.get('sessions', chatId);
  Object.assign(s, { state: 'disconnected', restartRecovered: true, connectionIssue: { kind: 'login', at: 1 } });w.store.put('sessions', s);
  await assert.rejects(w.engine.sendProjectChat(w.project.id, { requestId: id(), text: '끊김' }), e => e.status === 409 && /연결을 확인/.test(e.message));
  assert.equal(w.store.events(0, 9000).filter(e => e.kind === 'session.reconnected' && e.data.sessionId === chatId).length, 0);
});

test('63: pure helpers — restartReady / usableSession', async () => {
  const { restartReady, usableSession } = await import('../src/goals/delivery/pipeline.js');
  const base = { state: 'disconnected', restartRecovered: true, transport: 'managed' };
  assert.equal(restartReady(base), true);assert.equal(usableSession(base), true);
  assert.equal(restartReady({ ...base, connectionIssue: { kind: 'x' } }), false);
  assert.equal(restartReady({ ...base, interface: 'app' }), false);
  assert.equal(restartReady({ ...base, restartRecovered: false }), false);
  assert.equal(usableSession({ state: 'idle' }), true);assert.equal(usableSession({ state: 'working' }), false);assert.equal(usableSession(null), false);
});

// 지시를 담은 답을 읽지 못하면 말없이 지나가지 않는다: 대화에 표시하고 원문 앞부분을 남긴다.
test('a coordinator reply whose instructions cannot be read is marked in the chat and nothing changes', async t => {
  const w = await world(t), ok = reply('목표를 추가합니다.', [{ id: 'a1', type: 'pause_project', summary: '멈춤' }]);
  for (const [name, text] of [['lead-in and broken JSON', `확인했습니다. ${ok.slice(0, -2)}`], ['two JSON objects', `${ok}\n${ok}`]]) {
    world.script = async ({ session }) => ({ status: 'succeeded', nativeId: session.nativeId || id(), result: text });
    const sent = await send(w, `${name}: 멈춰 줘`);
    const d = w.store.get('deliveries', sent.deliveryId);
    assert.ok(d.chatUnread?.excerpt.length > 0 && d.chatUnread.excerpt.length <= 500, name);
    assert.equal(w.store.where('meta', 'kind', 'chat-action').length, 0, name);
    const view = w.engine.projectChatView(w.project.id, { limit: 50 }), row = view.deliveries.find(x => x.id === sent.deliveryId);
    assert.equal(row.unread, true, name);
    const html = renderProjectChatFeed(view.deliveries);
    assert.match(html, /총괄의 답을 적용하지 못했습니다\(형식\)\. 아무것도 바뀌지 않았습니다/, name);
    assert.match(html, new RegExp(`data-chat-resend="${sent.deliveryId}"[^>]*data-chat-resend-text="${name}: 멈춰 줘"`), name);
  }
});

test('instructions inside a single code block are applied; a plain answer is not marked', async t => {
  const w = await world(t);
  world.script = async ({ session }) => ({ status: 'succeeded', nativeId: session.nativeId || id(), result: `이렇게 적용합니다.\n\`\`\`json\n${reply('멈춥니다.', [{ id: 'a1', type: 'pause_project', summary: '멈춤' }])}\n\`\`\`` });
  const fenced = await send(w, '멈춰 줘');
  assert.equal(w.store.get('deliveries', fenced.deliveryId).chatUnread, undefined);
  assert.equal(w.store.where('meta', 'kind', 'chat-action').length, 1);
  world.script = async ({ session }) => ({ status: 'succeeded', nativeId: session.nativeId || id(), result: '지금은 {대기} 상태이고 "계획"은 확인 중입니다.' });
  const plain = await send(w, '지금 상태는?');
  assert.equal(w.store.get('deliveries', plain.deliveryId).chatUnread, undefined);
});
