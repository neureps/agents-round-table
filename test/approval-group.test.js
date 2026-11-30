import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, realpath } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { Store } from '../src/core/store.js';
import { Engine } from '../src/engine.js';
import { TOOL_METHOD } from '../src/agents/approvals.js';
import { renderDecisionCard } from '../public/views/render-decisions.js';

// WO-12d: 같은 전달의 대기 요청 2건 이상은 결정함 카드 하나(묶음 승인). 선택 허용·모두 허용·모두 거절, 요청별 항상 허용, 409, 기록.
async function world(t) {
  const root = await realpath(await mkdtemp(path.join(os.tmpdir(), 'roundtable-group-')));
  const dataDir = path.join(root, 'data'), cwd = path.join(root, 'work');
  await mkdir(dataDir, { recursive: true, mode: 0o700 });
  await mkdir(cwd);
  const store = new Store(), engine = new Engine(store, {});
  engine.dataDir = dataDir;
  t.after(async () => { await engine.shutdown(); store.close(); });
  const project = engine.createProject({ name: 'Album' });
  const session = await engine.createSession({ provider: 'claude', cwd, mode: 'workspace-write', name: '실행' });
  const run = await engine.createRun({ sessionId: session.id, projectId: project.id, decisionFlow: false, goal: '업로드 고치기',
    criteria: [{ label: 'proof', type: 'file', path: 'proof.txt' }] });
  const ask = (deliveryId, command, { tool = 'Bash', always = true } = {}) => engine.approvals.request({ runId: run.id, deliveryId, sessionId: session.id,
    method: TOOL_METHOD, params: { tool, command, cwd, always } });
  const groups = () => engine.decisions().items.filter(i => i.kind === 'approvalgroup');
  const singles = () => engine.decisions().items.filter(i => i.kind === 'approval');
  return { engine, store, project, run, ask, groups, singles, cwd };
}

test('one waiting request stays a card of its own; two or more from the same delivery become one card listing every command', async t => {
  const w = await world(t);
  const one = w.ask('d1', 'ls');
  assert.equal(w.groups().length, 0);
  assert.equal(w.singles().length, 1);
  const two = w.ask('d1', 'cat README.md'), other = w.ask('d2', 'pwd');
  const [group] = w.groups();
  assert.equal(w.groups().length, 1);
  assert.deepEqual(group.requests.map(r => [r.id, r.command, r.always]), [[one.id, 'ls', true], [two.id, 'cat README.md', true]]);
  assert.deepEqual(w.singles().map(i => i.approvalId), [other.id], 'another delivery is its own card');
  assert.deepEqual(group.options.map(o => o.id), ['accept_selected', 'accept_all', 'decline_all']);
  assert.equal(group.cwd, w.cwd);
  assert.match(group.summary, /실행 허가 2건/);
  assert.equal(group.id.startsWith('approvalgroup:d1:'), true);
});

test('accept all, decline all and select: chosen requests are accepted, the others declined, and a card of an older list answers 409', async t => {
  const w = await world(t);
  const [a, b, c] = ['ls', 'cat x', 'git status'].map(command => w.ask('d1', command));
  const answers = Promise.all([a, b, c].map(r => r.answer));
  const old = w.groups()[0];
  const d = w.ask('d1', 'pwd');      // a new request arrives: the earlier card no longer matches
  await assert.rejects(w.engine.answerDecision({ id: old.id, option: 'accept_all' }), error => error.status === 409);
  assert.equal(w.engine.approvals.list().length, 4, 'nothing was answered by the stale card');
  const card = w.groups()[0];
  await assert.rejects(w.engine.answerDecision({ id: card.id, option: 'accept_selected', ids: [] }), /고르세요/);
  await assert.rejects(w.engine.answerDecision({ id: card.id, option: 'accept_selected', ids: ['nope'] }), error => error.status === 409);
  const done = await w.engine.answerDecision({ id: card.id, option: 'accept_selected', ids: [a.id, c.id] });
  assert.deepEqual([done.result.accepted, done.result.declined], [2, 2]);
  assert.deepEqual(await Promise.all([a.answer, b.answer, c.answer, d.answer]), ['accept', 'decline', 'accept', 'decline']);
  assert.equal(w.groups().length + w.singles().length, 0);
  void answers;
  const [e, f] = ['ls', 'cat y'].map(command => w.ask('d3', command));
  await w.engine.answerDecision({ id: w.groups()[0].id, option: 'accept_all' });
  assert.deepEqual(await Promise.all([e.answer, f.answer]), ['accept', 'accept']);
  const [g, h] = ['ls', 'cat z'].map(command => w.ask('d4', command));
  await w.engine.answerDecision({ id: w.groups()[0].id, option: 'decline_all' });
  assert.deepEqual(await Promise.all([g.answer, h.answer]), ['decline', 'decline']);
});

test('always allow per row saves that exact command for the project, other tools and masked commands cannot be always-allowed', async t => {
  const w = await world(t);
  const a = w.ask('d1', 'npm run build'), b = w.ask('d1', '{"file_path":"x"}', { tool: 'Write', always: false }), c = w.ask('d1', 'ls');
  const card = w.groups()[0];
  assert.deepEqual(card.requests.map(r => r.always), [true, false, true]);
  await assert.rejects(w.engine.answerDecision({ id: card.id, option: 'accept_all', always: [b.id] }),
    error => error.status === 409 && /이번만/.test(error.message));
  assert.equal(w.engine.approvals.list().length, 3);
  const done = await w.engine.answerDecision({ id: card.id, option: 'accept_selected', ids: [c.id], always: [a.id] });
  assert.deepEqual([done.result.accepted, done.result.declined, done.result.always], [2, 1, 1]);
  assert.deepEqual(await Promise.all([a.answer, b.answer, c.answer]), ['accept', 'decline', 'accept']);
  const grants = (await w.engine.listAccessGrants(w.project.id)).filter(g => g.kind === 'command');
  assert.deepEqual(grants.map(g => [g.tool, g.value, g.status]), [['Bash', 'npm run build', 'granted']]);
  assert.equal(JSON.stringify(w.store.events(0, 5000)).includes('project.access_always'), true, 'the always decision is recorded as an event');
});

test('a request that was settled meanwhile (timeout, stop) makes the group answer 409 without changing the others', async t => {
  const w = await world(t);
  const a = w.ask('d1', 'ls'), b = w.ask('d1', 'cat x');
  const card = w.groups()[0];
  w.engine.approvals.answer(a.id, 'decline');
  await assert.rejects(w.engine.answerDecision({ id: card.id, option: 'accept_all' }), error => error.status === 409);
  assert.equal(w.engine.approvals.list().length, 1);
  b.answer.catch(() => {});
});

test('the card shows each command in full with a pick box and an always box, three buttons, no quick approve elsewhere, and escapes everything', async t => {
  const w = await world(t);
  w.ask('d1', 'echo "<b>x</b>"'); w.ask('d1', `ls\n${'a'.repeat(700)}`); w.ask('d1', '{"k":1}', { tool: 'Write', always: false });
  const html = renderDecisionCard(w.groups()[0]);
  assert.match(html, /실행 허가 요청 묶음/);
  assert.equal((html.match(/data-group-pick="/g) || []).length, 3);
  assert.equal((html.match(/data-group-always="/g) || []).length, 2, 'the write tool has no always box');
  assert.match(html, /echo &quot;&lt;b&gt;x&lt;\/b&gt;&quot;/);
  assert.equal(html.includes('<b>x'), false);
  assert.match(html, /<details class="approval-command-fold"><summary>Bash 전문\(\d+자\)/);
  for (const option of ['accept_selected', 'accept_all', 'decline_all']) assert.match(html, new RegExp(`data-decision-option="${option}"`));
  assert.match(html, /class="primary" data-decision="[^"]+" data-decision-option="accept_all"/);
  assert.equal(renderDecisionCard({ ...w.groups()[0], here: false, where: '이 기기' }).includes('data-decision-option'), false);
});

test('always-allow saving finishes before anything is answered: a request that vanishes meanwhile leaves every other request waiting (409)', async t => {
  const w = await world(t);
  const a = w.ask('d1', 'npm run build'), b = w.ask('d1', 'cat x'), c = w.ask('d1', 'ls');
  const card = w.groups()[0], original = w.engine.persistAlways;
  w.engine.persistAlways = async function (key, services) {
    const saved = await original.call(this, key, services);
    this.approvals.answer(c.id, 'decline');      // 저장하는 사이에 다른 요청이 시간 초과로 사라진 것과 같다
    return saved;
  };
  await assert.rejects(w.engine.answerDecision({ id: card.id, option: 'accept_selected', ids: [b.id], always: [a.id] }), error => error.status === 409);
  assert.deepEqual(w.engine.approvals.list().map(r => r.id).sort(), [a.id, b.id].sort(), 'the others are still waiting, none was answered');
  a.answer.catch(() => {});
  b.answer.catch(() => {});
});
