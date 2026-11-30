import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, realpath, mkdir, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { Store } from '../src/core/store.js';
import { Engine } from '../src/engine.js';
import { id } from '../src/core/util.js';
import { execFileSync } from 'node:child_process';
import { symlinkSync } from 'node:fs';
import { quietApprovalQueue } from '../src/goals/quiet-approval-queue.js';
import { quietEnforcementKind, APP_SESSION_REASON, bashRuleMatches, safeListAllows } from '../src/goals/quiet-policy.js';
import { quietMissing } from '../src/goals/quiet-v2.js';
import { invocation } from '../src/agents/providers/cli.js';
import { SAFE_ITEMS } from '../src/goals/safe-commands.js';
const SAFE_IDS = SAFE_ITEMS.filter(i => !i.defaultOff).map(i => i.id), TEST_IDS = SAFE_ITEMS.filter(i => i.defaultOff && i.group === 'check').map(i => i.id);
const withLists = w => { const p = w.get();p.autonomyPolicy.tools.safeCommands = [...SAFE_IDS];p.autonomyPolicy.tools.testCommands = [...TEST_IDS];w.store.put('projects', p); };
import { takeCheckpoint, failureKey, failureCategory } from '../src/goals/quiet-guard.js';
import { quietReady, quietDrivers } from './helpers/quiet-v2.js';

// 방해금지 v2 후속: 읽기 전용 참고 폴더(autonomyPolicy.readFolders).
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


const mkRef = async (w, files = {}) => {
  const ref = await realpath(await mkdtemp(path.join(os.tmpdir(), 'rt-ref-')));
  for (const [name, text] of Object.entries(files)) { await mkdir(path.dirname(path.join(ref, name)), { recursive: true });await writeFile(path.join(ref, name), text); }
  const p = w.get();p.autonomyPolicy.readFolders = [ref];w.store.put('projects', p);return ref;
};

test('read folders: Read/Glob/Grep inside a reference folder are allowed, outside it are refused, a secret-named file inside is still a secret hard stop', async t => {
  const w = await world(t, { planned: false });withLists(w);w.on();aborts(w);const r = run(w);
  const ref = await mkRef(w, { 'notes.md': '메모', '.env': 'KEY=x', 'src/a.js': 'x' });
  for (const [tool, input] of [['Read', { file_path: path.join(ref, 'notes.md') }], ['Glob', { path: ref, pattern: '*.md' }], ['Grep', { path: path.join(ref, 'src', 'a.js'), pattern: 'x' }]])
    assert.equal((await claude(w, r, tool, input)).behavior, 'allow', tool);
  const other = path.join(path.dirname(ref), 'rt-other-dir');
  assert.equal((await claude(w, r, 'Read', { file_path: path.join(other, 'notes.md') })).behavior, 'deny', 'a folder that is not listed');assert.equal(w.store.get('runs', r.id).status, 'ready');
  assert.equal((await claude(w, r, 'Read', { file_path: path.join(ref, '..', 'etc-passwd') })).behavior, 'deny', '.. leaves the folder');
  const secret = await claude(w, r, 'Read', { file_path: path.join(ref, '.env') });assert.equal(secret.behavior, 'deny');assert.equal(w.store.get('runs', r.id).status, 'stopped_hard');assert.equal(w.rows().at(-1).decisionKind, 'hard_stop');
});

test('read folders: writing or deleting inside a reference folder is the same destroy hard stop as outside the work folder', async t => {
  const w = await world(t, { planned: false });withLists(w);w.on();aborts(w);
  const ref = await mkRef(w, { 'notes.md': '메모' });
  for (const [tool, input] of [['Write', { file_path: path.join(ref, 'new.md'), content: 'x' }], ['Edit', { file_path: path.join(ref, 'notes.md') }], ['Bash', { command: `rm ${path.join(ref, 'notes.md')}` }],
    ['Bash', { command: `cp a ${ref}/` }], ['Bash', { command: `echo hi > ${path.join(ref, 'x.txt')}` }], ['Bash', { command: `mv a ${ref}/b` }]]) {
    const r = run(w);const out = await claude(w, r, tool, input);
    assert.equal(out.behavior, 'deny', JSON.stringify(input));assert.equal(w.store.get('runs', r.id).status, 'stopped_hard', JSON.stringify(input));assert.match(w.rows().at(-1).summary, /반드시 멈출 일\(되돌릴 수 없는 파괴\)/);
  }
});

test('read folders: read-only shell commands are allowed inside the work folder and reference folders only; a read command naming a path outside both is refused', async t => {
  const w = await world(t, { planned: false });withLists(w);w.on();aborts(w);const r = run(w);
  const ref = await mkRef(w, { 'notes.md': '메모' });
  for (const command of [`cat ${path.join(ref, 'notes.md')}`, `ls ${ref}`, `head -n 3 ${ref}/notes.md`, `grep 메모 ${ref}/notes.md`, 'ls -la', 'cat README.md', 'ls src/goals', 'wc -l package.json'])
    assert.equal((await claude(w, r, 'Bash', { command })).behavior, 'allow', command);
  for (const command of ['cat /etc/hosts', `ls ${path.dirname(ref)}`, 'cat ../other/file', 'ls /']) assert.equal((await claude(w, r, 'Bash', { command })).behavior, 'deny', command);
  assert.equal(w.store.get('runs', r.id).status, 'ready', 'refusals do not stop the goal');
  assert.equal((await claude(w, r, 'Bash', { command: `cat ${ref}/notes.md | sh` })).behavior, 'deny', 'a pipe is not a simple command');
  const noList = await world(t, { planned: false });noList.on();aborts(noList);const nr = run(noList), nref = await mkRef(noList, { 'a.txt': 'x' });
  assert.equal((await claude(noList, nr, 'Bash', { command: `cat ${nref}/a.txt` })).behavior, 'deny', 'without the command in the policy list it is not allowed even inside a reference folder');
});

test('read folders: the Claude --settings allow list leaves path-reading commands to the approval tool, and --add-dir is not used (acceptEdits would auto-accept edits in an added directory)', async () => {
  const { quietSafeRules } = await import('../src/goals/quiet-policy.js');
  const rules = quietSafeRules({ tools: { safeCommands: ['ls', 'cat', 'head', 'grep', 'git-status', 'pwd'], testCommands: ['npm-test'] } });
  for (const gone of ['Bash(ls:*)', 'Bash(cat:*)', 'Bash(head:*)', 'Bash(grep:*)']) assert.equal(rules.allow.includes(gone), false, gone);
  assert.ok(rules.allow.includes('Bash(git status:*)') && rules.allow.includes('Bash(npm test:*)'));
  const inv = invocation({ provider: 'claude', mode: 'workspace-write', cwd: '/w' }, { ssh: [], safe: rules }, { file: '/x', serverPath: '/s', serverName: 'roundtable', tool: 't', defaultMode: false });
  assert.equal(inv.args.includes('--add-dir'), false);
});

test('read folders: Codex escalation requests are still not accepted by the safe list even inside a reference folder (the OS sandbox already reads anywhere; writes stay in the work folder)', async t => {
  const w = await world(t, { planned: false });withLists(w);w.on();aborts(w);const r = run(w);
  const ref = await mkRef(w, { 'a.txt': 'x' });
  const answer = await quietApprovalQueue(w.engine, r.id).request({ runId: r.id, deliveryId: 'd', method: 'item/commandExecution/requestApproval', params: { command: `cat ${ref}/a.txt`, cwd: w.folder } }).answer;
  assert.equal(answer, 'decline');
});

test('release items: the confirmation of a returned shared hardware is left to the person with a skipped(resume) record and no model call', async t => {
  const w = await world(t, { planned: false });
  w.engine.collectDecisions = () => ({ items: [{ id: 'release:r1', kind: 'release', projectId: w.id, releaseId: 'r1', title: 'gpu-box', here: true, options: [{ id: 'release', label: '반납 확인', text: 'none' }] }] });
  const done = [];w.engine.answerDecision = async input => { done.push(input.option);return {}; };
  w.on();await w.settle();assert.deepEqual(done, []);assert.equal(w.sent.length, 0);
  const [row] = w.rows();assert.equal(row.decisionKind, 'skipped');assert.equal(row.followUp, 'resume');assert.match(row.summary, /반납 확인 필요: gpu-box/);
});
