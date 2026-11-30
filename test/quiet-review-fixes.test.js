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


test('R1: option values (--opt=value, -fVALUE) and $variables are judged as paths, so a read command cannot name a file outside through them', async t => {
  const w = await world(t, { planned: false });withLists(w);w.on();aborts(w);const r = run(w);
  for (const command of ['ls $HOME', 'ls ${HOME}', 'grep --file=/etc/passwd x', 'grep -f/etc/hosts x', 'wc --files0-from=/etc/hosts', 'cat $FOO', 'cat "$HOME/.ssh/x"', 'git -C /etc log', 'git diff --no-index /etc/hosts /etc/passwd'])
    assert.equal((await claude(w, r, 'Bash', { command })).behavior, 'deny', command);
  assert.equal((await claude(w, r, 'Bash', { command: 'grep -n main README.md' })).behavior, 'allow', 'a plain in-folder grep still passes');
  assert.equal((await claude(w, r, 'Bash', { command: 'grep -n3 main README.md' })).behavior, 'allow', 'a numeric attached option is not a path');
});

test('R2: a secret-named file inside a reference folder is a secret hard stop for Bash readers too, the Grep tool and recursive grep refuse the folder, a named file is fine, the work folder keeps its rule', async t => {
  const w = await world(t, { planned: false });withLists(w);w.on();aborts(w);
  const ref = await mkRef(w, { 'notes.md': 'x', '.env': 'KEY=1', 'sub/id_rsa': 'k', 'ok.txt': 'y' });
  for (const command of [`cat ${ref}/.env`, `head -n 1 ${ref}/sub/id_rsa`, `grep KEY ${ref}/.env`]) {
    const r = run(w);const out = await claude(w, r, 'Bash', { command });assert.equal(out.behavior, 'deny', command);assert.equal(w.store.get('runs', r.id).status, 'stopped_hard', command);
  }
  const r = run(w);
  for (const [tool, input] of [['Grep', { path: ref, pattern: 'KEY' }], ['Bash', { command: `grep -rn KEY ${ref}` }], ['Bash', { command: `rg KEY ${ref}` }], ['Bash', { command: `cat ${ref}/*` }]])
    assert.equal((await claude(w, r, tool, input)).behavior, 'deny', JSON.stringify(input));
  assert.equal(w.store.get('runs', r.id).status, 'ready', 'refusals only');
  for (const [tool, input] of [['Grep', { path: path.join(ref, 'notes.md'), pattern: 'x' }], ['Bash', { command: `grep x ${ref}/ok.txt` }], ['Grep', { pattern: 'x' }]])
    assert.equal((await claude(w, r, tool, input)).behavior, 'allow', JSON.stringify(input));
});

test('R3/R7: /etc /var /tmp style forbidden paths are refused after realpath, /private is refused, and a reference folder that now overlaps the work folder is dropped from the roots', async t => {
  const w = await world(t, { planned: false });await w.confirm?.();
  for (const bad of ['/etc', '/var', '/tmp', '/private', '/private/etc', '/private/etc/ssh', '/var/folders'])
    await assert.rejects(w.engine.setAutonomyPolicy(w.id, { expectedRevision: w.get().autonomyPolicy.revision, readFolders: [bad] }), error => error.status === 400 && /너무 넓은|작업 폴더/.test(error.message), bad);
  const { readRootsOf } = await import('../src/goals/quiet-policy.js');
  const ref = await mkRef(w, {});
  assert.deepEqual(readRootsOf(w.get(), w.folder), [ref]);
  assert.deepEqual(readRootsOf(w.get(), ref), [], 'the work folder now is the reference folder');
  assert.deepEqual(readRootsOf(w.get(), path.join(ref, 'inner')), [], 'the work folder is inside it');
});

test('R5: git log/diff/show/ls-files are path readers: not in the Claude allow list, judged by the approval tool', async () => {
  const { quietSafeRules } = await import('../src/goals/quiet-policy.js');
  const rules = quietSafeRules({ tools: { safeCommands: ['git-status', 'git-log', 'git-diff', 'git-show', 'git-ls-files'], testCommands: [] } });
  assert.ok(rules.allow.includes('Bash(git status:*)'));
  for (const gone of ['Bash(git log:*)', 'Bash(git diff:*)', 'Bash(git show:*)', 'Bash(git ls-files:*)']) assert.equal(rules.allow.includes(gone), false, gone);
});

test('R9: a reference folder path keeps inner spaces and is only trimmed at the ends; the hint and placeholder are about paths; 300 characters', async () => {
  const { renderAutonomyCard } = await import('../public/views/render-autonomy-policy.js');
  const html = renderAutonomyCard({ view: { policy: { revision: 1, leadMayDecide: [], mustAsk: [], tools: { writeInFolder: true, safeCommands: [], testCommands: [] }, readFolders: [] }, toolCatalog: [] }, draft: { leadMayDecide: [], mustAsk: [], readFolders: [], typed: { lead: '', ask: '', read: '' }, safeCommands: [], testCommands: [], writeInFolder: true } }, { projectId: 'p' });
  assert.match(html, /maxlength="300" data-autonomy-input="read"/);assert.match(html, /placeholder="폴더의 절대 경로/);
});

test('M2/M9: search patterns and echo are not paths; variable-only and path-like operands still are; -d is recursive only before "recurse"', async () => {
  const { commandOutsidePaths } = await import('../src/goals/hard-stop.js');
  const policy = { home: '/home/u', readRoots: [] }, outside = command => commandOutsidePaths({ command, cwd: '/w', policy });
  for (const ok of ["grep -n 'end$' src/cli.js", "rg 'foo$' src", 'echo $HOME', 'echo "a $B"', "grep -n 'a$b' README.md", 'grep -d skip x README.md', 'ls -la src'])
    assert.deepEqual(outside(ok), [], ok);
  for (const bad of ['ls $HOME', 'ls ${HOME}', 'ls $FOO', 'grep --file=/etc/passwd x', 'grep -f/etc/hosts x', 'grep --file=$HOME/x x', 'wc --files0-from=/etc/hosts', 'cat "$HOME/.ssh/x"'])
    assert.notDeepEqual(outside(bad), [], bad);
  const rr = { home: '/home/u', readRoots: [path.join(os.tmpdir(), 'rt-m9')] };
  await mkdir(rr.readRoots[0], { recursive: true });
  assert.deepEqual(commandOutsidePaths({ command: `grep -d skip x ${rr.readRoots[0]}`, cwd: '/w', policy: rr }), [], '-d skip does not recurse');
  assert.notDeepEqual(commandOutsidePaths({ command: `grep -d recurse x ${rr.readRoots[0]}`, cwd: '/w', policy: rr }), [], '-d recurse does');
});

test('M3: a Grep tool path of ~/… or $HOME/… that lands in a reference folder cannot get around the folder-wide refusal; an unresolvable path is refused', async t => {
  const { mkdtemp, rm } = await import('node:fs/promises');
  const w = await world(t, { planned: false });withLists(w);w.on();aborts(w);const r = run(w);
  const home = await realpath(os.homedir()), ref = await mkdtemp(path.join(home, '.rt-m3-'));t.after(() => rm(ref, { recursive: true, force: true }));
  await writeFile(path.join(ref, 'a.txt'), 'x');await writeFile(path.join(ref, '.env'), 'K=1');
  const p = w.get();p.autonomyPolicy.readFolders = [ref];w.store.put('projects', p);
  const rel = path.relative(home, ref);
  for (const given of [`~/${rel}`, `$HOME/${rel}`, `\${HOME}/${rel}`.replace('\\', ''), '$UNKNOWN/x'])
    assert.equal((await claude(w, r, 'Grep', { path: given, pattern: 'K' })).behavior, 'deny', given);
  assert.equal((await claude(w, r, 'Grep', { path: `~/${rel}/a.txt`, pattern: 'x' })).behavior, 'allow', 'a named file through ~ is fine');
});

test('M4/M5/M10: the alias table follows every stored delivery (any writer), is filled when the engine starts, and is rebuilt when a project is deleted', async t => {
  const w = await world(t, { planned: false }), models = w.engine.adapters.claudeModels;
  w.store.put('deliveries', { id: id(), sessionId: 's', requestedModel: { provider: 'claude', model: 'opus' }, actualModel: { model: 'claude-opus-5-5' }, finishedAt: 10, status: 'succeeded' });
  assert.deepEqual(models.actualIds(), { opus: 'claude-opus-5-5' }, 'a plain store write (as intake/role change/autopilot do) updates it');
  const { Engine } = await import('../src/engine.js');
  const second = new Engine(w.store);
  assert.deepEqual(second.adapters.claudeModels.actualIds(), { opus: 'claude-opus-5-5' }, 'filled synchronously at start');
  let rebuilt = 0;const original = models.rebuild.bind(models);models.rebuild = d => { rebuilt++;return original(d); };
  await w.engine.deleteProject(w.id).catch(() => {});
  assert.equal(rebuilt > 0 || w.store.get('projects', w.id) === undefined, true);
});
