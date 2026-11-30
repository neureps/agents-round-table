import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, realpath } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { Store } from '../src/core/store.js';
import { Engine } from '../src/engine.js';
import { id } from '../src/core/util.js';
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { writeFile, mkdir } from 'node:fs/promises';
import { symlinkSync } from 'node:fs';
import { quietApprovalQueue } from '../src/goals/quiet-approval-queue.js';
import { quietEnforcementKind, bashRuleMatches, safeListAllows, quietDeliveryPlan } from '../src/goals/quiet-policy.js';
import { invocation } from '../src/agents/providers/cli.js';
import { CodexManagedSessions } from '../src/agents/providers/codex-managed.js';
import { quietMissing } from '../src/goals/quiet-v2.js';
import { SAFE_ITEMS } from '../src/goals/safe-commands.js';
const SAFE_IDS = SAFE_ITEMS.filter(i => !i.defaultOff).map(i => i.id), TEST_IDS = SAFE_ITEMS.filter(i => i.defaultOff && i.group === 'check').map(i => i.id);
const withLists = w => { const p = w.get();p.autonomyPolicy.tools.safeCommands = [...SAFE_IDS];p.autonomyPolicy.tools.testCommands = [...TEST_IDS];w.store.put('projects', p); };
import { takeCheckpoint, failureKey, failureCategory } from '../src/goals/quiet-guard.js';
import { quietReady, quietDrivers } from './helpers/quiet-v2.js';

// 방해금지 v2 Q2-6 리뷰 수정(P1~P13) 재현 시험.
async function world(t, { planned = true } = {}) {
  let at = 1_000_000;
  const folder = await realpath(await mkdtemp(path.join(os.tmpdir(), 'rt-quiet-loop-')));
  const store = new Store(), engine = new Engine(store, { now: () => at++ });
  t.after(async () => { await engine.shutdown(); store.close(); });
  const project = engine.createProject({ name: 'L' });
  const seats = await quietReady(engine, store, project.id, { folder });
  const saved = store.get('projects', project.id);
  Object.assign(saved.intake, { status: 'confirmed', revision: 1, spec: { outcome: '다음 계획' }, sources: {}, questions: [], planApprovalRequired: true,
    firstGoals: planned ? [{ title: '첫 목표', description: '설명' }] : [], goalChoices: planned ? [{ id: id(), index: 0, status: 'proposed' }] : [] });
  store.put('projects', saved);
  const script = { lead: [], reviewer: [] }, sent = [];
  engine.deliverAgent = async (session, delivery, opts) => {
    const role = ['quiet_lead', 'autopilot_next', 'quiet_format'].includes(delivery.kind) ? 'lead' : delivery.kind === 'quiet_review' ? 'reviewer' : null;
    assert.ok(role, `unexpected delivery kind ${delivery.kind}`);
    assert.ok(Number.isSafeInteger(delivery.quietGeneration), 'every delivery carries the quiet generation');
    assert.equal(session.mode, 'read-only');
    sent.push({ role, body: delivery.body, id: delivery.id });
    const next = script[role].shift();
    if (typeof next === 'function') return next({ session, delivery, opts });
    if (next === undefined) return { status: 'succeeded', result: 'never scripted', nativeId: session.nativeId || id() };
    return { status: 'succeeded', result: typeof next === 'string' ? next : JSON.stringify(next), nativeId: session.nativeId || id() };
  };
  const w = { jump: ms => { at += ms; }, store, engine, id: project.id, seats, folder, script, sent, get: () => store.get('projects', project.id),
    on: () => engine.setProjectQuietMode(project.id, true), off: () => engine.setProjectQuietMode(project.id, false),
    plan: () => engine.decisions().items.find(i => i.projectId === project.id && i.kind === 'intakeplan'),
    rows: () => store.where('meta', 'kind', 'quiet-decision').filter(r => r.projectId === project.id).sort((a, b) => a.at - b.at),
    guard: quietDrivers(engine).guard,
    settle: quietDrivers(engine).settle };
  return w;
}


const run = (w, extra = {}) => { const r = { id: id(), projectId: w.id, status: 'ready', goal: '목표 하나', version: 1, iteration: 1, startedAt: 10, createdAt: 1, cwd: w.folder, criteria: [], sessionId: w.seats.worker.id,
  workerId: w.seats.worker.id, reviewerId: w.seats.reviewer.id, coordinatorId: w.seats.lead.id, limits: {}, ...extra };w.store.put('runs', r);return r; };
const aborts = w => { const list = [];w.engine.abortRun = r => list.push(r.id);return list; };
const claude = async (w, r, tool, input) => {      // Claude 승인 도구 한 번(토큰·pid는 시험용)
  const token = `tok-${r.id}`;w.engine.approvalTokens ||= new Map();w.engine.approvalTokens.set(token, { runId: r.id, deliveryId: 'd-1', sessionId: r.sessionId, pid: 1 });
  const { answer } = await w.engine.requestAgentApproval(token, { tool_name: tool, input, pid: 1 });return answer;
};


test('P1: reads outside the work folder are refused (④) and a secret-named file outside is a secret hard stop; inside reads and default-folder globs stay allowed', async t => {
  const w = await world(t, { planned: false });withLists(w);w.on();aborts(w);const r = run(w);
  assert.equal((await claude(w, r, 'Read', { file_path: path.join(w.folder, 'a.js') })).behavior, 'allow');assert.equal((await claude(w, r, 'Glob', { pattern: '*.js' })).behavior, 'allow', 'no path: the folder');
  const outside = path.join(path.dirname(w.folder), 'other-project');
  const refused = await claude(w, r, 'Read', { file_path: path.join(outside, 'notes.md') });assert.equal(refused.behavior, 'deny');assert.equal(w.store.get('runs', r.id).status, 'ready', 'a plain outside read is a refusal, not a hard stop');
  assert.equal((await claude(w, r, 'Grep', { path: outside, pattern: 'x' })).behavior, 'deny');assert.equal(w.rows().every(x => x.decisionKind === 'access_denied'), true);
  const secret = await claude(w, r, 'Read', { file_path: path.join(outside, '.env') });assert.equal(secret.behavior, 'deny');assert.equal(w.store.get('runs', r.id).status, 'stopped_hard');assert.equal(w.rows().at(-1).decisionKind, 'hard_stop');
});

test('P2: quiet enabled but not running (idle) refuses Claude tool requests instead of queueing them for a person, even for a goal that asked for approvals', async t => {
  const w = await world(t, { planned: false });w.on();aborts(w);const r = run(w, { askApprovals: true });
  const p = w.get();p.quietMode.state = 'idle';p.quietMode.idleReason = '쉼';w.store.put('projects', p);
  w.engine.approvalTokens = new Map([['t-idle', { runId: r.id, deliveryId: 'd-1', sessionId: r.sessionId, pid: 1 }]]);
  const out = await w.engine.requestAgentApproval('t-idle', { tool_name: 'Bash', input: { command: 'npm test' }, pid: 1 });
  assert.equal((await out.answer).behavior, 'deny');assert.equal(w.engine.approvals.list().length, 0, 'nothing waits for a person');
  const stopped = await world(t, { planned: false });stopped.on();aborts(stopped);const sr = run(stopped, { askApprovals: true });
  const sp = stopped.get();sp.quietMode.state = 'stopped_by_user';stopped.store.put('projects', sp);stopped.engine.approvalTokens = new Map([['t2', { runId: sr.id, deliveryId: 'd-2', sessionId: sr.sessionId, pid: 1 }]]);
  assert.equal((await (await stopped.engine.requestAgentApproval('t2', { tool_name: 'Bash', input: { command: 'ls' }, pid: 1 })).answer).behavior, 'deny');
});

test('P5: the Codex managed provider turns app-server item/started notifications into stream entries during a turn, so post-hoc detection can run', async t => {
  const session = { id: 's1', nativeId: randomUUID(), name: 'Managed', role: 'actor', instructions: 'Work.', cwd: await realpath(await mkdtemp(path.join(os.tmpdir(), 'rt-p5-'))), provider: 'codex', interface: 'app', connection: 'app-server', transport: 'managed', mode: 'workspace-write', authMode: 'subscription' };
  const listeners = new Set(), events = [];let marker, turnId;
  const fake = { listeners, holders: new Map(), close() {}, async request(method, params) {
    if (method === 'account/read') return { account: { type: 'chatgpt' } };
    if (['thread/read', 'thread/resume'].includes(method)) return { thread: { id: session.nativeId, name: session.name, cwd: session.cwd, projectId: 'p', modelProvider: 'openai', status: { type: 'idle' }, source: 'appServer' } };
    if (method === 'turn/start') {
      marker = params.input[0].text.match(/\[Roundtable delivery: [^\]]+\]/)[0];turnId = id();
      for (const l of listeners) { l({ method: 'item/started', params: { threadId: session.nativeId, item: { type: 'commandExecution', command: 'git push origin main' } } });
        l({ method: 'item/started', params: { threadId: session.nativeId, item: { type: 'commandExecution', command: ['bash', '-lc', 'npm publish'] } } });
        l({ method: 'item/started', params: { threadId: session.nativeId, item: { type: 'fileChange', changes: [{ path: '/etc/hosts' }, { path: 'a.txt' }] } } });
        l({ method: 'item/started', params: { threadId: 'other-thread', item: { type: 'commandExecution', command: 'rm -rf /' } } }); }
      return { turn: { id: turnId } };
    }
    if (method === 'thread/turns/list') return { data: [{ id: turnId, status: 'completed', items: [{ type: 'agentMessage', phase: 'final_answer', text: `${marker}\nDone` }] }] };
    throw new Error(`Unexpected ${method}`);
  } };
  const apps = new CodexManagedSessions({ client: fake });
  const result = await apps.deliver(session, { id: 'dlv-1', runId: 'r', body: 'do it' }, { onEvent: e => events.push(e) });
  assert.equal(result.status, 'succeeded');
  const entries = events.filter(e => e.kind === 'stream').map(e => e.entry);
  assert.deepEqual(entries.map(e => [e.tool, e.target]), [['Bash', 'git push origin main'], ['Bash', 'npm publish'], ['Edit', '/etc/hosts'], ['Edit', 'a.txt']], 'only this thread; an argv shell script is shown as the script');
  assert.equal(listeners.size, 0, 'the listener is removed after the turn');
  const w = await world(t, { planned: false });w.on();aborts(w);const r = run(w);
  const managed = { provider: 'codex', interface: 'app', transport: 'managed', connection: 'app-server' };
  for (const entry of entries) w.engine.quietStreamCheck(r.id, 'd', { type: 'tool', ...entry }, managed, true);
  assert.equal(w.store.get('runs', r.id).status, 'stopped_hard', 'the push seen in the stream stops the goal (post-hoc)');
});

test('P6: Gemini file tools carry their arguments as a JSON string; the target is parsed so write_file/replace/read_file paths are judged', async t => {
  const gemini = { provider: 'gemini', interface: 'cli', transport: 'managed' };
  const check = async (tool, args) => { const w = await world(t, { planned: false });w.on();aborts(w);const r = run(w);w.engine.quietStreamCheck(r.id, 'd', { type: 'tool', tool, target: JSON.stringify(args) }, gemini, false);return w.store.get('runs', r.id).status; };
  assert.equal(await check('write_file', { file_path: '/etc/x', content: 'y' }), 'stopped_hard');assert.equal(await check('replace', { file_path: '/home/u/.bashrc', old_string: 'a', new_string: 'b' }), 'stopped_hard');
  assert.equal(await check('write_file', { file_path: 'src/ok.js', content: 'y' }), 'ready');assert.equal(await check('read_file', { absolute_path: path.join(os.homedir(), '.ssh', 'id_rsa') }), 'stopped_hard');
  assert.equal(await check('run_shell_command', { command: 'git push' }), 'stopped_hard');
});

test('P7: writeInFolder=false while quiet runs — Claude runs in default permission mode (edits go through the approval tool), other providers run read-only', () => {
  const approval = { file: '/x', serverPath: '/s', serverName: 'roundtable', tool: 'mcp__roundtable__approve', defaultMode: true };
  const normal = invocation({ provider: 'claude', mode: 'workspace-write', cwd: '/w' }, null, { ...approval, defaultMode: false });
  assert.equal(normal.args[normal.args.indexOf('--permission-mode') + 1], 'acceptEdits');
  const strict = invocation({ provider: 'claude', mode: 'workspace-write', cwd: '/w' }, null, approval);
  assert.equal(strict.args[strict.args.indexOf('--permission-mode') + 1], 'default', 'the approval tool now sees in-folder edits');
  const policy = on => ({ autonomyPolicy: { tools: { writeInFolder: on, safeCommands: ['ls'], testCommands: [] } }, quietMode: { enabled: true, state: 'running', policyRevision: 1, generation: 1 } });
  const plan = (provider, writeInFolder) => quietDeliveryPlan({ project: policy(writeInFolder), session: { provider, mode: 'workspace-write' }, granted: null });
  assert.deepEqual([plan('claude', false).defaultMode, plan('claude', false).forceReadOnly], [true, false]);assert.deepEqual([plan('codex', false).defaultMode, plan('codex', false).forceReadOnly], [false, true]);assert.equal(plan('gemini', false).forceReadOnly, true);
  assert.deepEqual([plan('claude', true).defaultMode, plan('codex', true).forceReadOnly], [false, false], 'writeInFolder on: nothing changes');
});

test('P8: while quiet runs the Claude --settings allow list is built from the policy lists only and ssh alias rules are left out (they go through the approval tool)', () => {
  const project = { autonomyPolicy: { tools: { writeInFolder: true, safeCommands: ['ls', 'git-status'], testCommands: ['npm-test'] } }, quietMode: { enabled: true, state: 'running', policyRevision: 1, generation: 1 } };
  const granted = { ssh: ['gpu-box'], network: true, ids: ['g1'], safe: { allow: ['Bash(cat:*)', 'Bash(find:*)'], deny: [] } };
  const plan = quietDeliveryPlan({ project, session: { provider: 'claude', mode: 'workspace-write' }, granted });
  assert.deepEqual(plan.access.ssh, [], 'no ssh alias rule');assert.ok(plan.access.safe.allow.includes('Bash(git status:*)') && plan.access.safe.allow.includes('Bash(npm test:*)'));assert.equal(plan.access.safe.allow.includes('Bash(cat:*)'), false, 'not the access-grants list');assert.equal(plan.access.safe.allow.includes('Bash(ls:*)'), false, 'path readers go through the approval tool, which checks the path');
  assert.equal(plan.access.network, true, 'other grant fields stay');assert.deepEqual(plan.access.ids, ['g1']);
  const inv = invocation({ provider: 'claude', mode: 'workspace-write', cwd: '/w' }, plan.access, null);
  const settings = JSON.parse(inv.args[inv.args.indexOf('--settings') + 1]);assert.equal(settings.permissions.allow.some(rule => /ssh/.test(rule)), false);assert.ok(settings.permissions.allow.includes('Bash(git status:*)'));
  const codex = quietDeliveryPlan({ project, session: { provider: 'codex', mode: 'workspace-write' }, granted });assert.deepEqual(codex.access.ssh, ['gpu-box'], 'only Claude\'s allow list is replaced');
  const off = quietDeliveryPlan({ project: { ...project, quietMode: { enabled: false } }, session: { provider: 'claude', mode: 'workspace-write' }, granted });assert.deepEqual(off.access, granted, 'quiet off: untouched');
});

test('P9/P12: Codex argv commands are judged with their quoting and bash -lc scripts; an escalation is accepted only with an explicit grant, never by the safe list alone', async t => {
  const w = await world(t, { planned: false });withLists(w);w.on();aborts(w);
  const ask = async (command, run2) => quietApprovalQueue(w.engine, run2.id).request({ runId: run2.id, deliveryId: 'd', method: 'item/commandExecution/requestApproval', params: { command, cwd: w.folder } }).answer;
  const a = run(w), b = run(w), c = run(w);
  assert.equal(await ask(['bash', '-lc', 'git push origin main'], a), 'decline');assert.equal(w.store.get('runs', a.id).status, 'stopped_hard');
  assert.equal(await ask(['bash', '-lc', "echo 'a b' > /etc/x"], b), 'decline');assert.equal(w.store.get('runs', b.id).status, 'stopped_hard');
  assert.equal(await ask(['rm', '-rf', 'my dir'], c), 'decline', 'not a hard stop; but an escalation is not in a grant');assert.equal(w.store.get('runs', c.id).status, 'ready');
  const d = run(w);assert.equal(await ask('npm test', d), 'decline', 'in the safe/test list but it is an escalation (outside the OS sandbox)');assert.equal(await ask(['ls', '-la'], d), 'decline');
  w.engine.readAccessGrants = async () => ({ grants: [{ kind: 'command', status: 'granted', tool: 'Bash', value: 'npm test' }] });
  assert.equal(await ask('npm test', d), 'accept', 'an explicit grant does it');assert.equal(await ask(['bash', '-lc', 'git push'], d), 'decline', 'a hard stop still wins over a grant');
  assert.equal((await claude(w, run(w), 'Bash', { command: 'npm test' })).behavior, 'allow', 'Claude (no OS sandbox escalation concept): the list still allows');
});
