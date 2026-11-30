import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, realpath, readFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { Store } from '../src/core/store.js';
import { Engine } from '../src/engine.js';
import { CliAdapters } from '../src/agents/adapters.js';
import { fakeCodexModels } from './fixtures/fake-codex-models.js';
import { buildChatContext, replyFormat, REPLY_FORMAT, REPLY_FORMAT_EN } from '../src/goals/chat/context.js';
import { buildProjectChatPrompt } from '../src/goals/chat/send.js';
import { bundleAskPrompt } from '../src/goals/chat/bundle-enrich.js';
import { cleanupPrompt } from '../src/goals/card-cleanup.js';
import { titlePrompt } from '../src/goals/title-backfill.js';
import { handoffBrief } from '../src/goals/role-change.js';
import { roleChangeAdvance } from '../src/goals/role-change/advance.js';
import { decisions as decisionMethods } from '../src/goals/decisions.js';
import { boundedFixUsed, BOUNDED_FIX, BOUNDED_FIX_EN } from '../src/goals/fix-suggestion.js';
import { applyDecisionItem } from '../src/goals/decision-apply.js';
import { outsideFiles } from '../src/goals/outside-files.js';
import { TaskResourceController } from '../src/hardware/task-resources.js';
import { honorPrompt } from '../src/hardware/honor/plan.js';
import { honorNotice, confirmBody } from '../src/hardware/honor/confirmation.js';
import { buildMemoryContext } from '../src/memory/context.js';
import { projectItems } from '../src/memory/projector.js';
import { m } from '../public/i18n/index.js';
import { registerManualReport } from '../src/goals/manual-report.js';
import { hash, id as newId } from '../src/core/util.js';

// 영어 프로젝트가 에이전트에게 보내는 대화·기록·역할 교체·하드웨어·기억 글에 한글이 없다. 한국어 프로젝트의 같은 글은 한국어다.
const HANGUL = /[가-힣]+[^\n]{0,60}/g;
const english = (text, at) => assert.deepEqual(String(text).match(HANGUL) ?? [], [], at);
const korean = (text, at) => assert.match(String(text), /[가-힣]/, at);
const EN = { id: 'p-en', name: 'Sample', language: 'en' }, KO = { id: 'p-ko', name: '견본' };
// 앱이 저장하는 문장: 한국어 글과 키를 함께 둔다.
const saved = (field, msg) => ({ [field]: String(msg), [`${field}Msg`]: msg });

async function world(t, language) {
  const adapters = new CliAdapters();
  adapters.codexModels = fakeCodexModels();
  const dataDir = await realpath(await mkdtemp(path.join(os.tmpdir(), 'rt-en-chat-')));
  const store = new Store(), engine = new Engine(store, { adapters });
  engine.dataDir = dataDir;
  adapters.deliver = async () => ({ status: 'succeeded', result: 'Conclusion: ok\nStatus: Done' });
  t.after(async () => { await engine.shutdown(); store.close(); });
  const cwd = await realpath(await mkdtemp(path.join(os.tmpdir(), 'rt-en-cwd-')));
  const project = engine.createProject({ name: 'Sample', currentLocale: language });
  const session = await engine.createSession({ provider: 'claude', cwd, mode: 'workspace-write', name: 'worker', role: 'actor' });
  const run = await engine.createRun({ projectId: project.id, sessionId: session.id, workMode: 'general', goal: 'Add a CLI', description: 'Add it', completion: 'confirm' });
  return { engine, store, project, session, run, cwd, dataDir };
}

test('chat context: every section and branch is English', async t => {
  const w = await world(t, 'en'), { engine, store } = w, id = w.project.id;
  store.update('projects', id, p => {
    p.intake = { status: 'confirmed', spec: { outcome: 'A small tool' }, sources: {}, questions: [], goalChoices: [{ index: 0, status: 'proposed' }], firstGoals: [{ title: 'Add tests' }], lead: { sessionId: w.session.id } };
    p.continuation = { items: [{ id: 'i1', title: 'Leftover', status: 'unresolved', ...saved('reason', m('srvcards.action.cancelled')) }] };
    p.autopilot = { mode: 'auto', stopped: { ...saved('reason', m('srvcards.action.cancelled')) } };
  });
  store.update('runs', w.run.id, r => { Object.assign(r, saved('reason', m('srvgoals.evaluate.reconciled'))); for (const c of r.criteria) c.label = 'Check it';
    r.criteria[0].evidence = [{ passed: false, ...saved('detail', m('srverrors.verify.size')) }]; r.criteria.push({ id: 'c9', type: 'manual', label: 'Look', status: 'passed', evidence: [{ passed: true, detail: 'seen' }] }); });
  for (const [n, followUp] of [['a', 'resume'], ['b', 'check'], ['c', 'none']]) store.put('meta', { id: `q-${n}`, kind: 'quiet-decision', projectId: id, at: 1000, decisionKind: 'scope_choice', followUp, ...saved('summary', m('srvcards.action.cancelled')) });
  store.put('meta', { id: 'decision-record:x', kind: 'decision-record', projectId: id, at: null, decisionKind: 'spec', actor: { role: 'user', channel: 'local' } });
  store.put('meta', { id: 'decision-record:y', kind: 'decision-record', projectId: id, at: 2000, decisionKind: 'access', action: 'granted', actor: { role: 'user', channel: 'local' } });
  store.put('deliveries', { id: 'chat-1', projectId: id, kind: 'user_chat', userText: 'hello', result: 'hi', status: 'succeeded', createdAt: 1 });
  const title = m('srvcards.action.cancelled'), bundleRow = { id: 'chat-bundle:1', kind: 'chat-bundle', projectId: id, at: 1, status: 'open', items: [{ n: 1, id: 'item-1', title: String(title), detail: String(title), recommendation: 'a', options: [{ id: 'a', label: 'Yes' }] }], partsMsg: { rows: [{ title, detail: title }] } };
  store.put('meta', bundleRow);
  engine.decisions = () => ({ items: [{ id: 'item-1', kind: 'blocked', projectId: id, ...saved('title', title), recommendation: 'fix', options: [{ id: 'fix', ...saved('label', m('srvcards.action.retry')), text: 'required' }, { id: 'stop', label: 'Stop' }] }] });
  const run = store.get('runs', w.run.id), project = store.get('projects', id);
  const full = buildChatContext(engine, { project, run, message: 'How is it going?', recordsDir: '/tmp/records' }).text;
  english(full, 'full context');
  assert.ok(full.includes('[User message]') && full.includes(replyFormat(project, { drop: true })), 'a proposed candidate adds the drop action');
  for (const part of ['Continuation items', 'Recent chat', 'Recent decision records', 'Recent Quiet Mode records', 'Remaining plan', 'Open decisions', 'last decision bundle', 'text needed', 'Evidence: failed', 'Evidence: passed', 'Project status: stopped(']) assert.ok(full.includes(part), part);
  english(buildChatContext(engine, { project, run, message: 'x', max: 200 }).text, 'trimmed');
  english(buildChatContext(engine, { project: { ...project, autopilot: null }, run: null, message: 'x', withFormat: false }).text, 'no goal');
  const frame = bundleAskPrompt(buildChatContext(engine, { project, run: null, message: '', withFormat: false }).text, bundleRow, project);
  english(frame, 'bundle ask');
  for (const role of ['coordinator', 'worker']) { english(buildProjectChatPrompt({ project, run, targetRole: role, message: 'hi' }), role); english(buildProjectChatPrompt({ project, run: null, targetRole: role, message: 'hi' }), role); }
  // 같은 동작 목록과 고정값
  const types = format => /"type":"([^"]+)"/.exec(format)[1];
  assert.equal(types(REPLY_FORMAT_EN), types(REPLY_FORMAT)); english(REPLY_FORMAT_EN, 'format');
  // 대화 전용 세션
  store.update('projects', id, p => { p.roles = { leadSessionId: w.session.id }; });
  const chat = await engine.ensureChatSession(id);
  english(`${chat.name}\n${chat.instructions}`, 'chat session');
  // 대화로 한 지시의 기록
  const row = { id: 'chat-action:1', projectId: id, appliedAt: 1000, type: 'pause_project', actor: { channel: 'local' }, deliveryId: 'chat-1', userText: 'stop', ...saved('summary', m('srvcards.action.pause')) };
  const lines = [], quiet = [];
  engine.recordDecisionLine = (_, line) => lines.push(line); engine.recordQuietDecision = (_, value) => quiet.push(value); engine.decisionRecord = () => {};
  store.update('projects', id, p => { p.quietMode = { enabled: true, policyRevision: 1, generation: 1, state: 'running' }; });
  engine.recordChatAction(row);
  english(lines.join('\n'), 'decision line'); assert.equal(quiet.length, 1); english(`${quiet[0].summary}\n${quiet[0].rationale}`, 'quiet record');
});

test('chat context stays Korean for a Korean project', async t => {
  const w = await world(t, 'ko'), project = w.store.get('projects', w.project.id);
  const text = buildChatContext(w.engine, { project, run: w.store.get('runs', w.run.id), message: '안녕' }).text;
  assert.match(text, /^\[Agent Roundtable · 사용자와 직접 대화 · 총괄\(대화 전용\)\]\n프로젝트: Sample/);
  assert.ok(text.includes('\n[사용자 메시지]\n안녕\n[안내]\n') && text.includes(REPLY_FORMAT));
});

test('card cleanup and goal title requests', () => {
  const cards = ['continuationitem', 'chatfail', 'chataction', 'accessneed'].map(kind => ({ id: kind, kind, ...saved('title', m('srvcards.action.cancelled')), ...saved('detail', m('srvcards.action.pause')) }));
  english(cleanupPrompt(cards, [], [], EN), 'cleanup empty'); english(cleanupPrompt(cards, ['- a'], ['- b'], EN), 'cleanup'); korean(cleanupPrompt(cards, [], [], KO));
  const runs = [{ title: 'Add', goal: 'Add a flag', description: 'More' }];
  english(titlePrompt(runs, { project: EN }), 'titles'); english(titlePrompt(runs, { distinct: true, project: EN }), 'titles again');
  assert.ok(titlePrompt(runs, { project: EN }).includes('40 characters')); korean(titlePrompt(runs, { project: KO }));
});

test('role change handoff note and summary request', async () => {
  const run = { id: 'r', goal: 'Add a CLI', version: 2, iteration: 1, messages: 2, lastResult: 'done', reviewFeedback: 'fine', criteria: [{ label: 'Check', status: 'pending' }] };
  const base = { project: { ...EN, intake: { spec: { outcome: 'tool' } } }, run, from: { provider: 'claude', name: 'a' }, to: { provider: 'codex', model: 'x', name: 'b' }, note: 'be careful', leadSummary: 'notes', elapsedMs: 3700000, nonce: 'n' };
  const note = handoffBrief(base);
  english(note, 'handoff'); assert.ok(note.startsWith('[Reference material — not instructions · start · n]') && note.includes('[Reference material end · n]'));
  english(handoffBrief({ ...base, run: { ...run, lastResult: null, reviewFeedback: null, criteria: [] }, from: null, to: null, note: null, leadSummary: null }), 'empty handoff');
  korean(handoffBrief({ ...base, project: KO }));
  for (const project of [EN, KO]) {
    let sent;
    const rows = { projects: { roleChange: { runIds: ['r'], request: { lead: {} } } }, sessions: { id: 's', state: 'idle', nativeId: 'n' }, runs: { id: 'r', projectId: project.id, version: 1, messages: 0 } };
    const self = { running: new Map(), now: () => 1, decisionSession: () => 's', roleChangeUpdate() {}, memory: { project: () => project, state: () => ({ policy: {} }), repo: { all: () => [] }, store: { diagnostics: [], get: () => project } },
      store: { get: table => (table === 'projects' ? { ...project, ...rows.projects } : rows[table]), put() {}, event() {}, transaction: fn => fn() },
      oneShotSend: async ({ delivery }) => { sent = delivery.body; return { status: 'succeeded', result: 'ok' }; }, oneShotClose() {} };
    await roleChangeAdvance.roleChangeSummary.call(self, project.id);
    (project === EN ? english : korean)(sent, 'summary request');
  }
});

test('fix instruction added to a goal and the close note', async () => {
  const fix = async (project, note, consumeBoundedFix = false) => {
    let input, options;
    const self = { run: () => ({ projectId: project.id, goal: 'Add a CLI', description: 'd', workMode: 'general' }), store: { get: () => project }, clearAccessBlock() {},
      assertAutoResume() {}, revise: async (_, value, opts) => { input = value; options = opts; }, resumeAfter: () => null };
    await decisionMethods.fixGoal.call(self, 'r', note, { consumeBoundedFix });
    return { input, options };
  };
  const plain = await fix(EN, 'Make it smaller');
  english(plain.input.description, 'fix'); assert.ok(plain.input.description.endsWith('[Fix instruction] Make it smaller')); assert.equal(plain.options.consumeBoundedFix, false);
  for (const note of [BOUNDED_FIX, BOUNDED_FIX_EN]) {      // 영어 표지도 「한 번 씀」으로 알아본다
    const bounded = await fix(EN, note);
    english(bounded.input.description, 'bounded'); assert.equal(boundedFixUsed({ goal: 'x', description: bounded.input.description }), true);
  }
  const ko = await fix(KO, BOUNDED_FIX);
  assert.equal(ko.options.consumeBoundedFix, false); assert.equal(boundedFixUsed({ goal: 'x', description: ko.input.description }), true);
  for (const project of [EN, KO]) {
    let note;
    const engine = { store: { get: (table, key) => (table === 'runs' ? { projectId: project.id } : table === 'projects' ? project : { status: 'uncertain' }), put() {} }, reconcile: (_, __, value) => { note = value; return {}; }, change() {} };
    applyDecisionItem(engine, { kind: 'recovery', runId: 'r', lostDeliveries: ['d'] }, 'resume', undefined, {});
    (project === EN ? english : korean)(note, 'close note');
  }
});

test('hardware plan, permit, confirmation and verification texts', () => {
  const resources = [{ id: 'g', name: 'lab-box GPU', kind: 'gpu', nodeId: 'node-1', online: true, shared: true }];
  const reservations = [undefined, { by: 'revoked' }, { by: 'user' }, { by: 'agent' }].map((handoff, i) => ({ id: `res-${i}`, resourceId: i ? 'g' : 'unknown', startAt: 0, estimatedEndAt: 1000,
    ...(handoff ? { handoff: { ...handoff, fromReservationId: 'earlier-1', at: 5 } } : {}) }));
  for (const project of [EN, KO]) {
    const check = project === EN ? english : korean;
    const run = { id: 'r', projectId: project.id, goal: 'Train', lastRevokedAt: 1, resourcePlan: { scope: 'honor', reservationIds: reservations.map(r => r.id) } };
    const store = { get: table => (table === 'runs' ? run : project), put() {} };
    const c = { store, scheduler: { snapshot: () => ({ resources, reservations }) } };
    const notice = honorNotice(c, run); check(notice, 'permit'); assert.ok(notice.includes('"event":"started"') && notice.includes('"event":"finished"'));
    const confirm = confirmBody(c, { id: 'res-1', resourceId: 'g', taskId: 'r' }, 'ask-1'); check(confirm, 'confirm'); assert.ok(confirm.includes('"event":"still_running"'));
    check(honorPrompt(resources, project), 'honor prompt');
    const controller = Object.assign(Object.create(TaskResourceController.prototype), { store, nodeId: 'node-1', now: () => 10, scheduler: c.scheduler, executorBindings: new Map([['e', { id: 'e', name: 'runner', resourceLocalIds: [] }]]),
      ready: () => true, jobVerification: () => ({ evidence: 'exit 0' }) });
    const plan = controller.prompt(run, { name: 'worker' }, 'work'); check(plan, 'plan'); assert.ok(plan.includes('"scope":"managed-turn"'));
    check(controller.rescheduleHint(run), 'hint');
    const delivery = { id: 'd', runId: 'r', body: 'Body' };
    controller.prepareVerifiedResult(delivery); check(delivery.sentBody, 'verified');
  }
  assert.equal(honorPrompt([], EN), '');
});

test('memory reference: stored app sentences are sent in English, stored values stay', () => {
  const run = { id: 'r', projectId: 'p-en', version: 1, goal: 'Add a CLI', status: 'blocked', createdAt: 1, ...saved('reason', m('srvgoals.evaluate.reconciled')),
    criteria: [{ id: 'c1', label: 'Check', status: 'failed', evidence: [{ id: 1, passed: false, deliveryId: 'd', at: 1, source: 'file', ...saved('detail', m('srverrors.verify.size')) },
      { id: 2, passed: true, at: 2, source: 'coordinator', delegated: true, detail: 'ok' }, { id: 3, at: 3, source: 'command', detail: 'wait' }] }, { id: 'c2', label: 'Other', status: 'pending', evidence: [] }] };
  const delivery = { id: 'd', projectId: 'p-en', runId: 'r', version: 1, status: 'succeeded', finishedAt: 5, result: `Done ${'x'.repeat(10)} {"memory":{"observations":["seen"],"hypotheses":["maybe"],"changedConditions":[],"nextActions":["next"]}}`, ...saved('reason', m('srvcards.action.cancelled')) };
  delivery.result = '```json\n{"memory":{"observations":["seen"],"hypotheses":["maybe"],"changedConditions":[],"nextActions":["next"]}}\n```';
  for (const base of [EN, KO]) {
    const project = { ...base, createdAt: 1, userGuidance: [{ id: 'g', text: 'Keep it short', at: 1 }], intake: { spec: {}, sources: {}, codebaseProfile: { summary: 'A tool', verifyCommands: ['node --test'], conventions: ['ESM'] },
      questions: [{ id: 'q', question: 'Which?', answer: 'This', answeredBy: 'typed', answeredAt: 1 }] } };
    const { items } = projectItems({ project, runs: [run], deliveries: [delivery, { id: 'd2', status: 'uncertain', runId: 'r', version: 1 }], journals: [{ id: 'j', notes: 'A note', createdAt: 1 }], sourceInstanceId: 's' });
    const empty = projectItems({ project: { ...project, name: '', userGuidance: [], intake: { spec: {}, sources: {}, codebaseProfile: {}, questions: [] } }, runs: [], deliveries: [], sourceInstanceId: 's' }).items;
    for (const list of [items, empty]) {
      const before = JSON.stringify(list);
      const memory = { project: () => project, state: () => ({ built: true, policy: {} }), ensure() {}, repo: { all: () => list.map(i => ({ ...i })) }, now: () => 10,
        store: { diagnostics: [], get: (table, key) => (table === 'runs' ? run : table === 'projects' ? project : key === 'd' ? delivery : null) } };
      const sent = [];
      for (const purpose of ['work', 'intake']) sent.push(buildMemoryContext(memory, { projectId: project.id, runId: purpose === 'work' ? 'r' : null, runVersion: purpose === 'work' ? 1 : null, purpose }).text);
      assert.equal(JSON.stringify(list), before, 'stored items are unchanged');
      assert.deepEqual(memory.store.diagnostics, []);
      const text = sent.join('\n');
      if (base === EN) { english(text, 'memory'); assert.ok(text.includes('[Project memory reference start ')); }
      else { korean(text); assert.ok(text.includes('[프로젝트 기억 참고 시작 ')); }
    }
  }
});

test('record copies of an English project are English', async t => {
  const w = await world(t, 'en'), { engine, store } = w, id = w.project.id;
  const delivery = { id: 'delivery-1', projectId: id, kind: 'work', status: 'succeeded', finishedAt: 1, body: 'Do it', ...saved('reason', m('srvcards.action.cancelled')) };
  store.streamSince = () => [{ entry: { type: 'text', text: 'hi' } }, { entry: { type: 'tool', tool: 'Read', target: 'a' } }, { entry: { type: 'tool_result', code: 0 } }, { entry: { type: 'approval', ...saved('text', m('srvcards.action.cancelled')) } }];
  await engine.recordDelivery(delivery);
  assert.deepEqual([...engine.recordErrors], []);
  await engine.recordDelivery({ id: 'delivery-2', projectId: id, kind: 'intake', status: 'abandoned', finishedAt: 1, body: 'x'.repeat(1_100_000) });
  for (const kind of ['confirm', 'approval', 'approvalgroup', 'decision', 'uncertain', 'access', 'intakegoal', 'intakespec', 'intakeround', 'rolechange', 'autocontinue'])
    await engine.recordDecision({ id: `${kind}:1`, kind, projectId: id, ...saved('title', m('srvcards.action.cancelled')), options: [{ id: 'retry', ...saved('label', m('srvcards.action.retry')) }] }, 'retry', { by: 'local(대화)', note: 'see /etc/x' });
  await engine.recordAuto(store.get('projects', id), 'ask-next', 'auto');
  await engine.recordAutoGoalStart(store.get('projects', id), { title: 'Add tests' });
  engine.recordErrors.set(id, { at: 1, what: 'capacity', reason: '기록 폴더가 용량 상한에 닿아 새 기록을 생략합니다' });
  await engine.refreshReadme(id);
  engine.decisionRecord(id, 'spec', 'k', { at: null }); engine.decisionRecord(id, 'access', 'k2', { runId: w.run.id, version: 1, reference: 'ref' });
  await engine.drainDecisionExports(); await engine.recordsFlush();
  const folder = path.join(w.dataDir, 'projects', id);
  for (const file of ['deliveries/delivery-1.md', 'deliveries/delivery-2.md', 'decisions.md', 'README.md']) english(await readFile(path.join(folder, file), 'utf8'), file);
});

test('moved reference files block and report masking follow the project language', () => {
  const intake = { outsideReads: [{ id: 'o1', status: 'moved', movedRel: '.roundtable/attachments/a.md', name: 'a.md' }] };
  for (const project of [EN, KO]) {
    const self = { store: { peekAll: () => [{ ...project, intake }] } };
    (project === EN ? english : korean)(outsideFiles.movedFilesBlock.call(self, intake), 'moved files');
    const runId = newId(), deliveryId = newId(), rows = {}, text = 'Saved to /tmp/out/result.txt';
    const run = { id: runId, projectId: project.id, status: 'awaiting_user', version: 1, lastDeliveryId: deliveryId };
    const engine = { run: () => run, runSessionIds: () => [], running: new Set(), now: () => 1,
      store: { get: (table, key) => (table === 'projects' ? project : table === 'deliveries' ? { id: deliveryId, runId, version: 1, status: 'succeeded' } : rows[key]), put: (_, row) => { rows[row.id] = row; }, event() {}, transaction: fn => fn() } };
    registerManualReport(engine, runId, { version: 1, deliveryId, sourceHash: hash(text), summary: 'Done', text });
    const body = Object.values(rows).find(r => r.kind === 'manual-report').body;
    assert.ok(body.endsWith(project === EN ? '[path hidden]' : '[경로 가림]'), body);
  }
});
