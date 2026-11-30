import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, realpath } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { Store } from '../src/core/store.js';
import { Engine } from '../src/engine.js';
import { id } from '../src/core/util.js';
import { execFileSync } from 'node:child_process';
import { writeFile, mkdir } from 'node:fs/promises';
import { symlinkSync } from 'node:fs';
import { quietApprovalQueue } from '../src/goals/quiet-approval-queue.js';
import { quietEnforcementKind, APP_SESSION_REASON, bashRuleMatches, safeListAllows } from '../src/goals/quiet-policy.js';
import { quietMissing } from '../src/goals/quiet-v2.js';
import { SAFE_ITEMS } from '../src/goals/safe-commands.js';
const SAFE_IDS = SAFE_ITEMS.filter(i => !i.defaultOff).map(i => i.id), TEST_IDS = SAFE_ITEMS.filter(i => i.defaultOff && i.group === 'check').map(i => i.id);
const withLists = w => { const p = w.get();p.autonomyPolicy.tools.safeCommands = [...SAFE_IDS];p.autonomyPolicy.tools.testCommands = [...TEST_IDS];w.store.put('projects', p); };
import { takeCheckpoint, failureKey, failureCategory } from '../src/goals/quiet-guard.js';
import { quietReady, quietDrivers } from './helpers/quiet-v2.js';

// 방해금지 v2 Q2-6: 도구 정책 집행(Claude 승인 도구·Codex 승격 요청)과 사후 감지.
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

test('judge order ①: a hard stop is denied, the goal becomes stopped_hard with the shared cleanup, and a hard_stop(resume) record carries the checkpoint', async t => {
  const w = await world(t, { planned: false });w.on();const stopped = aborts(w);
  const r = run(w, { quietCheckpoint: { kind: 'git', ref: 'abc123', stateId: 's' } });
  const answer = await claude(w, r, 'Bash', { command: 'git push origin main' });
  assert.equal(answer.behavior, 'deny');assert.match(answer.message, /반드시 멈출 일/);
  assert.equal(w.store.get('runs', r.id).status, 'stopped_hard');assert.deepEqual(stopped, [r.id]);
  const [row] = w.rows();assert.equal(row.decisionKind, 'hard_stop');assert.equal(row.followUp, 'resume');assert.deepEqual(row.reversible, { checkpoint: 'abc123' });assert.match(row.summary, /실행 전에 거절/);
  const w2 = await world(t, { planned: false });w2.on();aborts(w2);const r2 = run(w2);
  assert.equal((await claude(w2, r2, 'Write', { file_path: '/etc/passwd', content: 'x' })).behavior, 'deny');assert.equal(w2.store.get('runs', r2.id).status, 'stopped_hard');
  const w3 = await world(t, { planned: false });w3.on();aborts(w3);const r3 = run(w3);
  w3.engine.readAccessGrants = async () => ({ grants: [{ kind: 'command', status: 'granted', tool: 'Bash', value: 'git push' }] });
  assert.equal((await claude(w3, r3, 'Bash', { command: 'git push' })).behavior, 'deny', 'an earlier always-allow grant does not beat a hard stop');
});

test('judge order ②: in-folder Read/Glob/Grep always, Write/Edit when writeInFolder is on; with it off the write is refused', async t => {
  const w = await world(t, { planned: false });w.on();aborts(w);const r = run(w);
  for (const [tool, input] of [['Read', { file_path: path.join(w.folder, 'a.js') }], ['Glob', { path: w.folder, pattern: '*.js' }], ['Grep', { path: w.folder, pattern: 'x' }], ['Write', { file_path: 'new.js', content: 'x' }], ['Edit', { file_path: path.join(w.folder, 'a.js') }]])
    assert.equal((await claude(w, r, tool, input)).behavior, 'allow', tool);
  assert.equal(w.rows().length, 0, 'allowed requests leave no record');
  const p = w.get();p.autonomyPolicy.tools.writeInFolder = false;w.store.put('projects', p);
  assert.equal((await claude(w, r, 'Write', { file_path: 'new.js', content: 'x' })).behavior, 'deny');assert.equal((await claude(w, r, 'Read', { file_path: 'a.js' })).behavior, 'allow');
  assert.equal(w.rows()[0].decisionKind, 'access_denied');
});

test('judge order ③: safe and test command lists and earlier grants allow; compound commands and unlisted ones do not', async t => {
  const w = await world(t, { planned: false });withLists(w);w.on();aborts(w);const r = run(w);
  w.engine.readAccessGrants = async () => ({ grants: [{ kind: 'command', status: 'granted', tool: 'Bash', value: 'make lint' }] });
  for (const command of ['ls -la', 'git status', 'pwd', 'cat README.md', 'npm test', 'npm run check', 'pytest -q tests', 'make lint']) assert.equal((await claude(w, r, 'Bash', { command })).behavior, 'allow', command);
  for (const command of ['ls; echo hi > out.txt', 'ls && npm install left-pad', 'cat a | sh', 'git diff --output=x', 'npm install left-pad', 'make build']) assert.equal((await claude(w, r, 'Bash', { command })).behavior, 'deny', command);
  const p = w.get();p.autonomyPolicy.tools.testCommands = [];p.autonomyPolicy.tools.safeCommands = ['ls'];w.store.put('projects', p);
  assert.equal((await claude(w, r, 'Bash', { command: 'npm test' })).behavior, 'deny', 'the list is the policy: unchecked items are not allowed');assert.equal((await claude(w, r, 'Bash', { command: 'ls' })).behavior, 'allow');assert.equal((await claude(w, r, 'Bash', { command: 'git status' })).behavior, 'deny');
  assert.equal(bashRuleMatches('Bash(ls:*)', 'ls -la'), true);assert.equal(bashRuleMatches('Bash(ls:*)', 'lsof'), false);assert.equal(bashRuleMatches('Bash(git branch -a)', 'git branch -a'), true);assert.equal(bashRuleMatches('Bash(find *-exec*)', 'find . -exec rm {} ;'), true);
  assert.ok(safeListAllows({ tools: { safeCommands: ['ls'], testCommands: [] } }, 'ls src'));assert.equal(safeListAllows({ tools: { safeCommands: ['ls'], testCommands: [] } }, 'ls src > out'), null);
});

test('judge order ④: anything else is refused and goes to the access-denied path once (recorded once per distinct request, no user question)', async t => {
  const w = await world(t, { planned: false });w.on();aborts(w);const r = run(w);
  const first = await claude(w, r, 'Bash', { command: 'curl https://example.org/data.json' });
  assert.equal(first.behavior, 'deny');assert.match(first.message, /접근 없이 가능한 방법/);
  await claude(w, r, 'Bash', { command: 'curl https://example.org/data.json' });await claude(w, r, 'mcp__x__tool', { a: 1 });
  assert.equal(w.rows().filter(x => x.decisionKind === 'access_denied').length, 2, 'duplicates collapse');assert.equal(w.rows()[0].followUp, 'none');
  assert.equal(w.engine.approvals.list().length, 0, 'nothing waits for a person');assert.equal(w.store.get('runs', r.id).status, 'ready', 'the goal itself keeps going');
  assert.ok(w.store.all('meta').length >= 0);
});

test('ordinary mode keeps the approval flow: quiet off → the request waits for a person; quiet on only decides while running', async t => {
  const w = await world(t, { planned: false });aborts(w);const r = run(w, { askApprovals: true });
  const token = 't1';w.engine.approvalTokens = new Map([[token, { runId: r.id, deliveryId: 'd-1', sessionId: r.sessionId, pid: 1 }]]);
  const pending = await w.engine.requestAgentApproval(token, { tool_name: 'Bash', input: { command: 'npm test' }, pid: 1 });
  assert.ok(pending.id, 'a pending approval for the user');assert.equal(w.engine.approvals.list().length, 1);w.engine.approvals.declineAll('test');
  const r2 = run(w, { askApprovals: false });w.engine.approvalTokens.set('t2', { runId: r2.id, deliveryId: 'd-2', sessionId: r2.sessionId, pid: 1 });
  await assert.rejects(w.engine.requestAgentApproval('t2', { tool_name: 'Bash', input: { command: 'ls' }, pid: 1 }), error => error.status === 409);
});

test('Codex managed on-request: the holder answers by the same order without a person', async t => {
  const w = await world(t, { planned: false });withLists(w);w.on();const stopped = aborts(w);const r = run(w);
  const ask = (method, params, run2 = r) => quietApprovalQueue(w.engine, run2.id).request({ runId: run2.id, deliveryId: 'd-9', method, params }).answer;
  const CMD = 'item/commandExecution/requestApproval', FILE = 'item/fileChange/requestApproval';
  assert.equal(await ask(CMD, { command: 'npm test', cwd: w.folder }), 'decline', 'an escalation is not accepted by the safe list alone');
  w.engine.readAccessGrants = async () => ({ grants: [{ kind: 'command', status: 'granted', tool: 'Bash', value: 'npm test' }] });assert.equal(await ask(CMD, { command: 'npm test', cwd: w.folder }), 'accept', 'only an explicit grant');w.engine.readAccessGrants = async () => ({ grants: [] });
  assert.equal(await ask(CMD, { command: 'curl https://example.org/x', cwd: w.folder }), 'decline');
  assert.equal(await ask(FILE, { grantRoot: path.join(w.folder, 'src') }), 'accept');assert.equal(await ask(FILE, {}), 'decline', 'unknown location: refused');
  assert.equal(w.store.get('runs', r.id).status, 'ready', 'plain refusals do not stop the goal');
  const r2 = run(w), r3 = run(w);
  assert.equal(await ask(FILE, { grantRoot: '/home/other' }, r2), 'decline');assert.equal(w.store.get('runs', r2.id).status, 'stopped_hard', 'a write outside the folder is a hard stop');
  assert.equal(await ask(CMD, { command: 'git push', cwd: w.folder }, r3), 'decline');assert.equal(w.store.get('runs', r3.id).status, 'stopped_hard');assert.deepEqual(stopped, [r2.id, r3.id]);
  assert.equal(w.engine.approvals.list().length, 0);
  const idle = w.get();idle.quietMode.state = 'idle';w.store.put('projects', idle);
  assert.equal(await quietApprovalQueue(w.engine, r.id).request({ method: CMD, params: { command: 'ls' } }).answer, 'decline', 'enabled but not running: everything is declined');
});

// Codex 점검: 샌드박스가 작업 폴더 밖 읽기를 막지 못하므로 읽기 제외 경로를 읽은 명령은 사후에 세우고, 사용자가 켠 쓰기 폴더에 쓴 명령은 세우지 않는다.
test('post-hoc (Codex, no read gate): a command that reads a read-excluded path stops the goal; a write into the user-enabled write folder does not', async t => {
  const session = { provider: 'codex', interface: 'cli', transport: 'managed', connection: 'cli' };
  const { mkdir } = await import('node:fs/promises');
  const w = await world(t, { planned: false });
  const secretDir = path.join(path.dirname(w.folder), 'rt-sealed-eval'), outDir = path.join(path.dirname(w.folder), 'rt-judge-out');await mkdir(secretDir, { recursive: true });await mkdir(outDir, { recursive: true });
  const p = w.get();p.autonomyPolicy.readExclude = [secretDir];p.autonomyPolicy.writeFolders = [outDir];w.store.put('projects', p);
  w.on();aborts(w);
  const ok = run(w);
  w.engine.quietStreamCheck(ok.id, 'd', { type: 'tool', tool: 'Bash', target: `python3 make.py --out ${outDir}/a.json` }, session, false);
  assert.equal(w.store.get('runs', ok.id).status, 'ready', 'writing into the enabled write folder is not a hard stop');
  const bad = run(w);
  w.engine.quietStreamCheck(bad.id, 'd', { type: 'tool', tool: 'Bash', target: `cat ${secretDir}/labels.csv` }, session, false);
  assert.equal(w.store.get('runs', bad.id).status, 'stopped_hard');
  assert.match(w.rows().at(-1).summary + w.rows().at(-1).rationale, /읽기 제외 경로/);
  const managed = run(w);
  w.engine.quietStreamCheck(managed.id, 'd', { type: 'tool', tool: 'Bash', target: `head ${secretDir}/x` }, { ...session, connection: 'app-server' }, false);
  assert.equal(w.store.get('runs', managed.id).status, 'stopped_hard', 'managed Codex too');
});
test('post-hoc detection (D): a command executed by a provider without a gate stops the goal, aborts it, and says it may already have run', async t => {
  const session = provider => ({ provider, interface: 'cli', transport: 'managed', connection: 'cli' });
  const w = await world(t, { planned: false });w.on();const stopped = aborts(w);const r = run(w, { quietCheckpoint: { kind: 'git', ref: 'cp-ref', stateId: 's' } });
  w.engine.quietStreamCheck(r.id, 'd-3', { type: 'tool', tool: 'Bash', target: 'git status' }, session('codex'), false);assert.equal(w.store.get('runs', r.id).status, 'ready');
  w.engine.quietStreamCheck(r.id, 'd-3', { type: 'tool', tool: 'Bash', target: 'git push origin main' }, session('codex'), false);
  assert.equal(w.store.get('runs', r.id).status, 'stopped_hard');assert.deepEqual(stopped, [r.id]);
  const [row] = w.rows();assert.equal(row.decisionKind, 'hard_stop');assert.equal(row.followUp, 'resume');assert.match(row.rationale, /사후 감지, 이미 실행됐을 수 있음/);assert.match(row.rationale, /cp-ref/);assert.match(row.summary, /사후 감지/);
  const g = await world(t, { planned: false });g.on();aborts(g);const gr = run(g);
  g.engine.quietStreamCheck(gr.id, 'd', { type: 'tool', tool: 'run_shell_command', target: JSON.stringify({ command: 'export OPENAI_API_KEY=x' }) }, session('gemini'), false);assert.equal(g.store.get('runs', gr.id).status, 'stopped_hard');
  const done = await world(t, { planned: false });done.on();const dr = run(done, { status: 'completed' });
  done.engine.quietStreamCheck(dr.id, 'd', { type: 'tool', tool: 'Bash', target: 'git push' }, session('codex'), false);assert.equal(done.rows().length, 0, 'an ended goal is left alone');
  const off = await world(t, { planned: false });const or = run(off);off.engine.quietStreamCheck(or.id, 'd', { type: 'tool', tool: 'Bash', target: 'git push' }, session('codex'), false);assert.equal(off.store.get('runs', or.id).status, 'ready', 'quiet off: untouched');
});

test('post-hoc (D) for gated sessions only checks what the gate cannot see: Claude in-folder symlink escapes, Codex managed export/secret/billing', async t => {
  const w = await world(t, { planned: false });w.on();aborts(w);
  const outside = path.join(path.dirname(w.folder), `outside-${id().slice(0, 6)}`);await mkdir(outside, { recursive: true });symlinkSync(outside, path.join(w.folder, 'linkdir'));
  const claudeCli = { provider: 'claude', interface: 'cli', transport: 'managed' }, r = run(w);
  w.engine.quietStreamCheck(r.id, 'd', { type: 'tool', tool: 'Bash', target: 'git push' }, claudeCli, true);assert.equal(w.store.get('runs', r.id).status, 'ready', 'Bash goes through the approval tool before it runs');
  w.engine.quietStreamCheck(r.id, 'd', { type: 'tool', tool: 'Write', target: '/etc/passwd' }, claudeCli, true);assert.equal(w.store.get('runs', r.id).status, 'ready', 'a plainly outside path is judged by the approval tool, not twice');
  w.engine.quietStreamCheck(r.id, 'd', { type: 'tool', tool: 'Write', target: path.join(w.folder, 'linkdir', 'x.txt') }, claudeCli, true);
  assert.equal(w.store.get('runs', r.id).status, 'stopped_hard', 'a symlink inside the folder pointing outside');assert.match(w.rows()[0].summary, /사후 감지/);
  const m = await world(t, { planned: false });m.on();aborts(m);const mr = run(m), managedSession = { provider: 'codex', interface: 'app', transport: 'managed', connection: 'app-server' };
  m.engine.quietStreamCheck(mr.id, 'd', { type: 'tool', tool: 'Bash', target: 'rm -rf /home/other' }, managedSession, true);assert.equal(m.store.get('runs', mr.id).status, 'ready', 'the sandbox blocks writes outside; not judged twice');
  m.engine.quietStreamCheck(mr.id, 'd', { type: 'tool', tool: 'Bash', target: 'git push' }, managedSession, true);assert.equal(m.store.get('runs', mr.id).status, 'stopped_hard', 'with network allowed the sandbox cannot stop a push');
});

test('session kinds: app-connected sessions cannot be used for quiet (turn-on refuses with the fixed reason, role change is refused while on, an already-on one rests)', async t => {
  assert.equal(quietEnforcementKind({ provider: 'claude', interface: 'cli' }), 'claude-cli');assert.equal(quietEnforcementKind({ provider: 'claude', interface: 'app' }), 'human-app');
  assert.equal(quietEnforcementKind({ provider: 'codex', interface: 'app', connection: 'app-server' }), 'codex-managed');assert.equal(quietEnforcementKind({ provider: 'codex', interface: 'app', connection: 'desktop' }), 'human-app');
  assert.equal(quietEnforcementKind({ provider: 'codex', interface: 'cli' }), 'post-only');assert.equal(quietEnforcementKind({ provider: 'gemini' }), 'post-only');
  const w = await world(t, { planned: false });
  const s = w.store.get('sessions', w.seats.worker.id);s.provider = 'claude';s.interface = 'app';w.store.put('sessions', s);
  const missing = quietMissing(w.engine, w.get());assert.ok(missing.some(x => x.field === 'roles.worker' && x.reason === APP_SESSION_REASON));
  assert.throws(() => w.on(), error => error.status === 400 && error.data.missing.some(x => x.reason === APP_SESSION_REASON));
  const ok = await world(t, { planned: false });ok.on();
  await assert.rejects(ok.engine.requestRoleChange(ok.id, { worker: { provider: 'codex' } }), error => error.status === 409 && /방해금지 중에는 역할을 바꿀 수 없습니다/.test(error.message));
  await assert.rejects(ok.engine.updateIdleProjectRoles(ok.id, { confirm: true, worker: { provider: 'codex' } }), error => error.status === 409);
  const legacy = await world(t, { planned: false });legacy.on();legacy.script.lead.push({ narrative: 'x' });
  const ls = legacy.store.get('sessions', legacy.seats.worker.id);ls.provider = 'claude';ls.interface = 'app';legacy.store.put('sessions', ls);
  legacy.engine.quietTickOnce({ loop: false });await legacy.engine.quietSettle();
  assert.equal(legacy.get().quietMode.state, 'idle');assert.match(legacy.get().quietMode.idleReason, /앱 연결 에이전트는 방해금지에 쓸 수 없습니다/);
});

test('delivery wiring: quiet running attaches the approval gate to write deliveries (Claude tool / Codex on-request) even when the goal did not ask for approvals', async t => {
  const src = await (await import('node:fs/promises')).readFile(new URL('../src/goals/dispatch.js', import.meta.url), 'utf8');
  assert.match(src, /const asking = asksApprovals\(this, run, delivery, quietOwner\)/);
  assert.match(src, /this\.quietStreamCheck\(run\.id, key, event\.entry, session/);
  const { asksApprovals } = await import('../src/goals/quiet/run-policy.js');
  const engine = { run: () => ({ askApprovals: false }) }, running = { quietMode: { enabled: true, state: 'running', policyRevision: 1, generation: 1 } };
  assert.equal(asksApprovals(engine, { id: 'r' }, { kind: 'work' }, running), true, 'quiet running asks even when the goal did not');
  assert.equal(asksApprovals(engine, { id: 'r' }, { kind: 'review' }, running), false, 'only write deliveries');
  assert.equal(asksApprovals(engine, { id: 'r' }, { kind: 'work' }, null), false, 'quiet off and no per-goal approvals');
  assert.equal(asksApprovals({ run: () => ({ askApprovals: true }) }, { id: 'r' }, { kind: 'nudge' }, null), true, 'a goal that asked for approvals');
});

const setState = (w, sessionId, state) => { const x = w.store.get('sessions', sessionId);x.state = state;w.store.put('sessions', x); };
const withDelivery = (w, kind, result, runExtra = {}) => {
  const r = run(w, { status: 'evaluating', criteria: [{ id: 'task', type: 'actor', label: '보고', status: 'pending', evidence: [] }, { id: 'rv', type: 'reviewer', label: '리뷰', status: 'pending', evidence: [] }], ...runExtra });
  const d = { id: id(), runId: r.id, projectId: w.id, sessionId: kind === 'review' ? w.seats.reviewer.id : r.sessionId, version: 1, kind, status: 'succeeded', result, createdAt: 1, attempts: [], evaluated: false };
  w.store.put('deliveries', d);return { r, d };
};
const GOOD_WORK = { criteria: [{ id: 'task', passed: true, reason: '끝냄' }], summary: '결과', blocked: false };

test('G format helper: a goal result that is not the required JSON is repaired with up to 2 read-only format requests and the repaired text is used (original stays untouched)', async t => {
  const w = await world(t, { planned: false });w.on();
  const { r, d } = withDelivery(w, 'work', '작업을 끝냈습니다. 잘 됐어요.');
  w.script.lead.push('아직도 말로만', '```json\n' + JSON.stringify(GOOD_WORK) + '\n```');
  await w.engine.quietFormatGate(r, d);
  const cur = w.store.get('deliveries', d.id);assert.equal(cur.result, '작업을 끝냈습니다. 잘 됐어요.', 'the stored reply is not rewritten');assert.match(cur.quietRepairedResult, /"criteria"/);assert.deepEqual(cur.quietFormat, { repaired: true, attempts: 2 });
  assert.equal(w.sent.length, 2);assert.match(w.sent[0].body, /형식 수정/);assert.match(w.sent[1].body, /요구한 JSON 필드가 없습니다/);
  assert.equal(w.sent.every(x => x.id), true);assert.equal(w.store.all('deliveries').filter(x => x.kind === 'quiet_format' && x.sessionId === r.sessionId).length, 2, 'sent to the session that produced the reply');
  assert.equal(w.rows()[0].decisionKind, 'recovery');
  await w.engine.quietFormatGate(r, w.store.get('deliveries', d.id));assert.equal(w.sent.length, 2, 'done once per delivery');
});

test('G format helper: valid replies (fenced too), runs without that kind of condition, and quiet off are left alone; review and decision shapes are checked', async t => {
  const w = await world(t, { planned: false });w.on();
  const a = withDelivery(w, 'work', '```json\n' + JSON.stringify(GOOD_WORK) + '\n```');await w.engine.quietFormatGate(a.r, a.d);
  const b = withDelivery(w, 'work', '그냥 말로', { criteria: [{ id: 'cmd', type: 'command', label: '명령', status: 'pending', evidence: [] }] });await w.engine.quietFormatGate(b.r, b.d);
  assert.equal(w.sent.length, 0, 'nothing to repair');
  for (const x of w.store.all('runs')) { x.status = 'completed';w.store.put('runs', x); }      // 앞선 목표가 같은 세션을 붙들지 않게
  const rv = withDelivery(w, 'review', '리뷰 의견만 있음');w.script.lead.push({ criteria: [{ id: 'rv', passed: true, reason: '좋다' }], feedback: 'f' });await w.engine.quietFormatGate(rv.r, rv.d);
  assert.equal(w.sent.length, 1);assert.equal(w.store.get('sessions', w.sent.length && rv.d.sessionId).id, w.seats.reviewer.id, 'the reviewer session was asked');assert.ok(w.store.get('deliveries', rv.d.id).quietRepairedResult);
  for (const x of w.store.all('runs')) { x.status = 'completed';w.store.put('runs', x); }
  const dc = withDelivery(w, 'decision', '결정 설명만');
  w.script.lead.push({ criteria: [], decision: { action: 'ask_user', summary: 's', reason: 'r', options: [{ label: 'a', impact: 'i' }], recommendation: 'x', nextAction: 'y' } });await w.engine.quietFormatGate(dc.r, dc.d);
  assert.ok(w.store.get('deliveries', dc.d.id).quietRepairedResult);assert.match(w.sent.at(-1).body, /decision/);
  const off = await world(t, { planned: false });const o = withDelivery(off, 'work', '말로만');await off.engine.quietFormatGate(o.r, o.d);assert.equal(off.sent.length, 0, 'quiet off: ordinary behaviour');
});

test('G format helper: two failed repairs end the step with a record and count the same failure (format); the third skips the goal; busy waits without a call or a count', async t => {
  const w = await world(t, { planned: false });w.on();
  const { r } = withDelivery(w, 'work', 'x');
  const fail = async () => { const d = { id: id(), runId: r.id, projectId: w.id, sessionId: r.sessionId, version: 1, kind: 'work', status: 'succeeded', result: '말로만', createdAt: 1, attempts: [], evaluated: false };w.store.put('deliveries', d);w.script.lead.push('x', 'y');await w.engine.quietFormatGate(w.store.get('runs', r.id), d); };
  await fail();assert.equal(w.sent.length, 2, 'exactly two format requests');assert.equal(w.rows().filter(x => x.decisionKind === 'skipped').length, 1);assert.equal(w.store.get('runs', r.id).status, 'evaluating');
  await fail();assert.equal(w.store.get('runs', r.id).status, 'evaluating');
  await fail();assert.equal(w.store.get('runs', r.id).status, 'skipped', 'the same failure three times skips the goal');assert.equal(w.rows().at(-1).followUp, 'resume');
  const b = await world(t, { planned: false });b.on();const bd = withDelivery(b, 'work', '말로만');
  setState(b, bd.r.sessionId, 'working');      // 세션이 다른 일을 하는 중(바쁨)
  await b.engine.quietFormatGate(bd.r, bd.d);assert.equal(b.sent.length, 0);assert.equal(Object.keys(b.store.get('runs', bd.r.id).quietFailures || {}).length, 0, 'busy is not counted');
});

test('G format helper is wired into evaluate for the four reply kinds and the parse sites read the repaired text', async t => {
  const src = await (await import('node:fs/promises')).readFile(new URL('../src/goals/evaluate.js', import.meta.url), 'utf8');
  assert.match(src, /\['work', 'nudge', 'review', 'decision'\]\.includes\(delivery\.kind\)[\s\S]{0,160}onReplyShape/);
  assert.equal((src.match(/delivery\.quietRepairedResult \?\? delivery\.result/g) || []).length, 2, 'both parse sites');
});

test('Q2-6 review change: an unresolvable variable path is refused through the access-denied path with guidance and does not stop the goal; a literal outside path still does', async t => {
  const w = await world(t, { planned: false });w.on();const stopped = aborts(w);const r = run(w);
  const answer = await claude(w, r, 'Bash', { command: 'rm -rf $BUILD_DIR/out' });
  assert.equal(answer.behavior, 'deny');assert.match(answer.message, /경로를 확정할 수 없어 거절했습니다/);assert.match(answer.message, /변수를 풀어 다시 시도하거나 다른 방법/);
  assert.equal(w.store.get('runs', r.id).status, 'ready', 'the goal keeps going');assert.deepEqual(stopped, []);
  const [row] = w.rows();assert.equal(row.decisionKind, 'access_denied');assert.equal(row.followUp, 'none');assert.match(row.summary, /경로를 확정할 수 없어 거절/);
  assert.equal((await claude(w, r, 'Bash', { command: 'rm -rf /home/other/out' })).behavior, 'deny');assert.equal(w.store.get('runs', r.id).status, 'stopped_hard');
  const p = await world(t, { planned: false });p.on();aborts(p);const pr = run(p), session = { provider: 'codex', interface: 'cli', transport: 'managed', connection: 'cli' };
  p.engine.quietStreamCheck(pr.id, 'd', { type: 'tool', tool: 'Bash', target: 'rm -rf $X/y' }, session, false);assert.equal(p.store.get('runs', pr.id).status, 'ready', 'post-hoc detection only acts on certain hits');
});

test('rehearsal finding: the format gate runs inside the job that evaluates the reply, so that job\'s own running mark does not make the session busy; the mark is put back afterwards', async t => {
  const w = await world(t, { planned: false });w.on();
  const { r, d } = withDelivery(w, 'work', '말로만 답했습니다');
  const mark = { controller: new AbortController(), sessionId: r.sessionId, kind: 'work', runId: r.id };w.engine.running.set(r.sessionId, mark);
  w.script.lead.push(JSON.stringify(GOOD_WORK));
  await w.engine.quietFormatGate(r, d);
  assert.equal(w.sent.length, 1, 'the repair request was sent although the evaluating job still holds the session');assert.ok(w.store.get('deliveries', d.id).quietRepairedResult);
  assert.equal(w.engine.running.get(r.sessionId), mark, 'the job\'s mark was restored');w.engine.running.delete(r.sessionId);
});

test('tool-decision: quietApprove judges, enforces and records one request; judgeBase can skip path resolution', async t => {
  const { quietApprove, judgeBase } = await import('../src/goals/quiet/tool-decision.js');
  const w = await world(t);
  assert.equal(typeof judgeBase({}).realpath, 'function');assert.equal(judgeBase({}, { resolve: false }).realpath, undefined);assert.equal(judgeBase({ quietCheckpoint: { ref: 'x' } }).checkpoint, true);assert.equal(judgeBase({}).checkpoint, false);
  w.on();const r = run(w);
  const decision = await quietApprove(w.engine, r, { tool: 'Read', input: { file_path: '/etc/hosts' }, deliveryId: 'd-x' });
  assert.equal(decision.allow, false, 'outside the work folder is not allowed during quiet');
  assert.notEqual(w.store.lastEventAt('approval.quiet_decided', r.id), null, 'the decision is recorded');
});
