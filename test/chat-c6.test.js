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
import { renderProjectChatFeed, renderProjectChatHeader } from '../public/views/render-project-chat.js';
import { isNight } from '../src/goals/autopilot/common.js';
import { buildChatContext } from '../src/goals/chat/context.js';

process.env.ROUNDTABLE_TZ = 'Asia/Seoul';      // 이 시험의 시각은 한국 기준이다(밤 규칙은 서버 컴퓨터의 시간대를 쓴다)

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
const bundles = w => w.store.where('meta', 'kind', 'chat-bundle').filter(b => b.projectId === w.project.id);
// 열린 항목을 시험이 정한 목록으로 고정한다(world에는 이어하기·계획 항목이 이미 열려 있다)
const only = (w, ids, extra = []) => { const real = w.engine.chatOpenItems.bind(w.engine);w.engine.chatOpenItems = (...args) => [...real(...args).filter(i => ids.includes(i.id)), ...extra];return real; };
const toHour = (w, hourKst) => { const now = w.engine.now(), kst = new Date(now + 9 * 3600e3);let ms = Date.UTC(kst.getUTCFullYear(), kst.getUTCMonth(), kst.getUTCDate(), hourKst) - 9 * 3600e3;if (ms <= now) ms += 86400e3;w.jump(ms - now); };

test('C6 trigger: one open decision on a running project writes nothing; the same decision on a stopped project writes one bundle (and not again)', async t => {
  const w = await world(t);
  only(w, [planItem(w).id]);
  w.engine.chatProactiveTick();assert.equal(bundles(w).length, 0, 'one decision, running: no bundle');
  const p = w.get();p.paused = true;w.store.put('projects', p);
  w.engine.chatProactiveTick();
  const [b] = bundles(w);
  assert.ok(b);assert.equal(b.trigger, 'stopped');assert.equal(b.status, 'open');assert.equal(b.items[0].n, 1);assert.match(b.text, /1\./);
  w.engine.chatProactiveTick();assert.equal(bundles(w).length, 1, 'same set of items: no second bundle');
});

test('C6 pile: two open decisions make a bundle with numbers, options and recommendation; a changed set supersedes it after the gap', async t => {
  const w = await world(t);
  const item = planItem(w);
  const fake = { ...item, id: 'fake:2', kind: 'decision', title: '둘째 결정', detail: '배경', recommendation: 'b', options: [{ id: 'a', label: '가' }, { id: 'b', label: '나', text: 'required' }] };
  const extra = [fake];only(w, [item.id], extra);
  w.engine.chatProactiveTick();
  const [b] = bundles(w);
  assert.equal(b.trigger, 'pile');assert.equal(b.items.length, 2);
  assert.match(b.text, /2\. 둘째 결정/);assert.match(b.text, /선택지: a\) 가 · b\) 나\(글 필요\)/);assert.match(b.text, /추천: b\) 나/);assert.match(b.text, /추천대로 하면 2번 b\)이 적용됩니다/);assert.doesNotMatch(b.text, /approve\(|later\(|\ba\(가|\bb\(나/, 'no internal option ids are shown');
  extra.length = 0;w.engine.chatProactiveTick();
  assert.equal(w.store.get('meta', b.id).status, 'closed', 'one item left, not stopped: the old bundle closes');
});

test('C6 night: a bundle written at 03:00 KST holds its notification until 07:00; the chat context carries its numbers', async t => {
  const w = await world(t);
  const p = w.get();p.paused = true;w.store.put('projects', p);
  only(w, [planItem(w).id]);
  toHour(w, 3);assert.ok(isNight(w.engine.now()));
  w.engine.chatProactiveTick();
  const item = planItem(w);
  assert.equal(w.engine.chatBundleHeld(item.id), true, 'held at night');
  toHour(w, 7);assert.equal(isNight(w.engine.now()), false);
  assert.equal(w.engine.chatBundleHeld(item.id), false, 'released at 07:00');
  const text = buildChatContext(w.engine, { project: w.get(), run: null, message: '5번' }).text;
  assert.match(text, /1번 = \[/);
});

test('C6 view: bundles are in the chat view and render in all/coordinator/decisions tabs; the decisions tab hides chat text', async t => {
  const w = await world(t);
  const p = w.get();p.paused = true;w.store.put('projects', p);
  const item = planItem(w);
  world.script = async () => ({ status: 'succeeded', nativeId: id(), result: reply('보류했습니다', [{ type: 'decision', args: { itemId: item.id, option: 'later' }, summary: '계획 보류' }]) });
  w.engine.chatProactiveTick();
  await send(w, '보류해 줘');
  const view = w.engine.projectChatView(w.project.id, { limit: 50 });
  assert.equal(view.bundles.length, 1);
  const all = renderProjectChatFeed(view.deliveries, { tab: 'all', bundles: view.bundles });
  const only = renderProjectChatFeed(view.deliveries, { tab: 'decisions', bundles: view.bundles });
  assert.match(all, /총괄이 먼저 보냄/);assert.match(all, /보류해 줘/);
  assert.match(only, /총괄이 먼저 보냄/);assert.match(only, /data-chat-actions/);assert.doesNotMatch(only, /보류해 줘/);
  assert.doesNotMatch(renderProjectChatFeed(view.deliveries, { tab: 'worker', bundles: view.bundles }), /총괄이 먼저 보냄/);
  assert.match(renderProjectChatHeader(view, { activeTab: 'decisions' }), /결정만 보기/);
});

// 2026-11-22 사례: 계획 보류 → 8시간 정지 → 묶음 발송 → 사용자가 번호로 답함 → 항목별 적용(답하지 않은 항목은 그대로 열려 있다)
test('C6 scenario: plan on hold, 8 hours stopped, bundle sent, the user answers by number, items are applied one by one and the rest stay open', async t => {
  const w = await world(t);
  const item = planItem(w);
  const p = w.get();p.paused = true;w.store.put('projects', p);
  w.jump(8 * 3600e3);
  const second = { ...item, id: 'fake:5', kind: 'decision', title: '다섯째 결정', recommendation: 'b', options: [{ id: 'a', label: '가' }, { id: 'b', label: '나' }] };
  only(w, [item.id], [second]);
  w.engine.chatProactiveTick();
  const [bundle] = bundles(w);
  assert.equal(bundle.items.length, 2);const n5 = bundle.items.find(i => i.id === 'fake:5').n;
  let context = null;
  world.script = async ({ delivery }) => { context = String(delivery.body ?? '');return { status: 'succeeded', nativeId: id(), result: reply('1번은 제안대로 보류하고 5번은 b로 하려 했으나 확인이 필요합니다.', [
    { type: 'decision', args: { itemId: item.id, option: 'later' }, summary: '계획 보류' }, { type: 'decision', args: { itemId: 'fake:5', option: 'b' }, summary: '다섯째는 b' }]) }; };
  const answered = w.engine.answerDecision;w.engine.answerDecision = async (input, services) => input.id === 'fake:5' ? { applied: true } : answered.call(w.engine, input, services);
  await send(w, `${n5}번 빼고 제안대로, ${n5}번은 b`);
  const rows = w.store.where('meta', 'kind', 'chat-action').sort((a, b) => a.n - b.n);
  assert.deepEqual(rows.map(r => r.status), ['applied', 'applied']);
  assert.ok(w.get().intake.planDeferred, 'item 1 applied through the decision path');
  const laterIndex = item.options.findIndex(o => o.id === 'later');
  assert.match(rows[0].summary, new RegExp(`「${String.fromCharCode(97 + laterIndex)}\\) ${item.options[laterIndex].label}」 선택`), 'the card summary shows letter and label like a bundle card');
  assert.doesNotMatch(rows.map(r => r.summary).join(' '), /\(later\)|\(b\)|「b」|\bfake:5\b/, 'no option id in the summary');
  assert.match(rows[1].summary, /「b\) 나」 선택/);
  assert.equal(rows[0].userText, `${n5}번 빼고 제안대로, ${n5}번은 b`);assert.deepEqual(rows[0].actor, { role: 'user', channel: 'local' });
  assert.match(context, new RegExp(`${n5}번 = \\[fake:5\\]`), 'the model saw the bundle numbers');
});

test('C6 review trigger: a review reply with askUserBundle makes a bundle (reason review) once open decisions exist; without open decisions nothing is written; the request is consumed', async t => {
  const { validateReview } = await import('../src/goals/quiet-loop.js');
  assert.equal(validateReview({ verdict: 'pass', alternatives: [], hardStopConcern: null, notes: '', askUserBundle: true }).value.askUserBundle, true);
  assert.equal(validateReview({ verdict: 'pass', alternatives: [], hardStopConcern: null, notes: '' }).value.askUserBundle, false);
  const w = await world(t);
  const item = planItem(w);
  only(w, [item.id]);
  w.engine.chatBundleRequest(w.project.id, 'review');w.engine.chatBundleRequest(w.project.id, 'review');
  assert.equal(w.store.where('meta', 'kind', 'chat-bundle-request').length, 1, 'same trigger is queued once');
  w.engine.chatProactiveTick();
  const [b] = bundles(w);
  assert.equal(b.trigger, 'review');assert.match(b.text, /리뷰가 사용자께 묶어서 확인하라고 했습니다/);
  assert.ok(w.store.where('meta', 'kind', 'chat-bundle-request').every(r => r.done), 'consumed');
  const w2 = await world(t);
  only(w2, []);w2.engine.chatBundleRequest(w2.project.id, 'review');w2.engine.chatProactiveTick();
  assert.equal(bundles(w2).length, 0);assert.ok(w2.store.where('meta', 'kind', 'chat-bundle-request').every(r => r.done));
});

test('C6 quiet end: turning quiet off queues a bundle with the period summary when decisions are open; with none nothing is written', async t => {
  const w = await world(t);
  const item = planItem(w);
  forceQuiet(w.store, w.project.id, { state: 'idle', generation: 2 });
  w.engine.setProjectQuietMode(w.project.id, false);
  only(w, [item.id]);
  w.engine.chatProactiveTick();
  const [b] = bundles(w);
  assert.equal(b.trigger, 'quiet_end');assert.match(b.text, /방해금지가 끝났습니다\. 그 사이 대신 결정 \d+건/);
  const w2 = await world(t);
  forceQuiet(w2.store, w2.project.id, { state: 'idle', generation: 2 });w2.engine.setProjectQuietMode(w2.project.id, false);
  only(w2, []);w2.engine.chatProactiveTick();
  assert.equal(bundles(w2).length, 0);
});

test('C6 goal end: a goal that finishes gets a bundle (result line, remaining plan, open decisions); nothing when no decision is open and the next goal starts at once; old goals are not announced', async t => {
  const w = await world(t);
  const item = planItem(w);
  only(w, []);
  w.engine.chatProactiveTick();      // 처음 보는 프로젝트: 지금까지의 목표는 기록만 한다
  const run = { id: id(), projectId: w.project.id, goal: '검색 화면 만들기', status: 'ready', version: 1, createdAt: w.engine.now() };w.store.put('runs', run);
  const finish = () => { const r = w.store.get('runs', run.id);r.status = 'completed';r.reason = '조건을 모두 통과';w.store.put('runs', r); };
  const p = w.get();p.autopilot = { ...(p.autopilot || {}), mode: 'auto', stopped: null };p.paused = false;
  p.intake.goalChoices = [{ id: id(), index: 0, status: 'proposed' }];w.store.put('projects', p);
  finish();w.engine.chatProactiveTick();
  assert.equal(bundles(w).length, 0, 'auto mode continues with the next goal and no decision is open: silent');
  const q = w.get();q.autopilot = { ...q.autopilot, mode: 'step' };w.store.put('projects', q);
  const second = { ...run, id: id(), status: 'ready' };w.store.put('runs', second);w.engine.chatProactiveTick();
  const done2 = w.store.get('runs', second.id);done2.status = 'completed';done2.reason = '조건을 모두 통과';w.store.put('runs', done2);w.engine.chatProactiveTick();
  const [b] = bundles(w);
  assert.equal(b.trigger, 'goal_end');assert.match(b.text, /가 끝났습니다.*조건을 모두 통과.*남은 계획 후보 1개/);assert.match(b.text, /지금 열린 결정은 없습니다/);
  assert.ok(item);
});

// 묶음 본문은 대화 전용 총괄이 채운다: 틀은 앱이 정하고(번호·id·선택지·추천), 총괄 회신은 배경·근거·이유만 더한다.
const enrichWorld = async t => {
  const w = await world(t);
  const item = planItem(w);
  const p = w.get();p.paused = true;w.store.put('projects', p);
  only(w, [item.id], [{ ...item, id: 'fake:2', kind: 'decision', title: '둘째 결정', recommendation: 'b로 진행', options: [{ id: 'a', label: '가' }, { id: 'b', label: '나' }] }]);
  w.engine.chatProactiveTick();
  return { w, item, row: () => bundles(w)[0] };
};

test('C6 enrich: the chat coordinator fills background, evidence files and reasons into the same card; ids, numbers and options stay the app\'s', async t => {
  const { w, row } = await enrichWorld(t);
  const before = row().text;
  assert.equal(row().enrich, 'pending');
  let prompt = null;
  world.script = async ({ delivery }) => { prompt = delivery.body; return { status: 'succeeded', nativeId: id(), result: JSON.stringify({ summary: '두 건이 기다립니다', items: [
    { n: 1, background: '계획이 보류돼 멈췄습니다', evidence: ['docs/PLAN.md', 'decisions.md'], why: '먼저 확인하는 편이 안전합니다' },
    { n: 2, background: '다른 결정', evidence: [], why: 'b가 되돌리기 쉽습니다', options: [{ id: 'x' }], id: 'evil' },
    { n: 99, background: '없는 번호' }] }) }; };
  assert.equal(await w.engine.enrichBundle(row().id), 'done');
  const after = row();
  assert.equal(after.enrich, 'done');assert.match(after.text, /두 건이 기다립니다/);assert.match(after.text, /배경: 계획이 보류돼 멈췄습니다/);assert.match(after.text, /근거 파일: docs\/PLAN\.md, decisions\.md/);
  assert.match(after.text, /추천: b로 진행 — b가 되돌리기 쉽습니다/);assert.doesNotMatch(after.text, /없는 번호|evil/);
  assert.deepEqual(after.items.map(i => [i.n, i.id, i.options.map(o => o.id)]), row().items.map(i => [i.n, i.id, i.options.map(o => o.id)]));
  assert.ok(after.text.length > before.length);assert.match(prompt, /결정 묶음 정리 요청/);assert.match(prompt, /"n":2,"id":"fake:2"/);
  assert.match(prompt, /묶음의 번호/, 'the chat context with bundle numbers is included');
});

test('C6 enrich: a failed or malformed reply keeps the deterministic text and retries up to three times; a busy chat session is not waited for', async t => {
  const { w, row } = await enrichWorld(t);
  const base = row().text;
  world.script = async () => ({ status: 'succeeded', nativeId: id(), result: '그냥 글' });
  assert.equal(await w.engine.enrichBundle(row().id), 'failed');
  assert.equal(row().text, base);assert.equal(row().enrich, 'pending');assert.equal(row().enrichTries, 1);
  world.script = async () => ({ status: 'failed', reason: '오류' });
  await w.engine.enrichBundle(row().id);await w.engine.enrichBundle(row().id);
  assert.equal(row().enrich, 'failed');assert.equal(row().text, base, 'the card stays deterministic');
  const second = await enrichWorld(t);
  await second.w.engine.sendProjectChat(second.w.project.id, { requestId: id(), text: '먼저 말한 사용자 글' }).catch(() => {});
  const session = second.w.store.get('sessions', second.w.engine.chatSessionIdFor(second.w.get()));
  second.w.engine.running.set(session.id, { controller: new AbortController() });
  assert.equal(await second.w.engine.enrichBundle(second.row().id), 'busy');
  assert.equal(second.row().enrichTries, 0, 'busy does not use a try');
  second.w.engine.running.delete(session.id);
});

test('C6 enrich switch: RT_CHAT_BUNDLE_ENRICH=0 makes the tick skip the model call and leave the deterministic text; the default is on', async t => {
  const { w, row } = await enrichWorld(t);
  let calls = 0;
  world.script = async () => { calls++;return { status: 'succeeded', nativeId: id(), result: JSON.stringify({ items: [{ n: 1, background: '배경' }] }) }; };
  process.env.RT_CHAT_BUNDLE_ENRICH = '0';
  t.after(() => { delete process.env.RT_CHAT_BUNDLE_ENRICH; });
  await w.engine.chatBundleEnrichTick();
  assert.equal(calls, 0);assert.equal(row().enrich, 'pending');
  delete process.env.RT_CHAT_BUNDLE_ENRICH;
  await w.engine.chatBundleEnrichTick();
  assert.equal(calls, 1);assert.equal(row().enrich, 'done');
});

test('C6 letters: options are shown as a) b) in display order, the context carries the letter table, and 「1번 b」 is applied as the real option id; a letter out of range is refused', async t => {
  const w = await world(t);
  const item = planItem(w);
  const p = w.get();p.paused = true;w.store.put('projects', p);
  only(w, [item.id]);
  w.engine.chatProactiveTick();
  const [b] = bundles(w);
  assert.match(b.text, /선택지: a\) .+ · b\) /);
  const table = b.items[0].options.map((o, i) => `${String.fromCharCode(97 + i)}=${o.id}`).join(', ');
  assert.match(buildChatContext(w.engine, { project: w.get(), run: null, message: '1번 b' }).text, new RegExp(`1번 = \\[${item.id.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\].*\\(${table.replace(/[=,]/g, m => '\\' + m)}\\)`));
  const letterB = b.items[0].options[1].id;
  world.script = async () => ({ status: 'succeeded', nativeId: id(), result: reply('b로 적용', [{ type: 'decision', args: { itemId: item.id, option: 'b' }, summary: '1번 b' }]) });
  await send(w, '1번 b');
  const [row] = w.store.where('meta', 'kind', 'chat-action');
  assert.equal(row.status, 'applied');assert.equal(row.args.option, letterB, 'the letter became the real option id');
  const w2 = await world(t);
  const item2 = planItem(w2);
  world.script = async () => ({ status: 'succeeded', nativeId: id(), result: reply('c로', [{ type: 'decision', args: { itemId: item2.id, option: 'c' }, summary: '1번 c' }]) });
  await send(w2, '1번 c');
  const [bad] = w2.store.where('meta', 'kind', 'chat-action');
  assert.equal(bad.status, 'refused');assert.match(bad.reason, /범위/);assert.equal(w2.get().intake.planDeferred ?? null, null);
});
