import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, realpath } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { Store } from '../src/core/store.js';
import { Engine } from '../src/engine.js';
import { quietReady } from './helpers/quiet-v2.js';
import { transition } from '../src/goals/run-state.js';
import { setDisabledProviders } from '../public/shared/labels.js';
// 이 파일은 실험 기능 Antigravity를 켠 상태의 동작을 본다(기본은 꺼짐, test/provider-switch.test.js).
process.env.ROUNDTABLE_ENABLE_ANTIGRAVITY = '1';
setDisabledProviders([]);

// 감사(2026-11-26): 사람이 누른 「목표 고치기」·「다시 시도」·카드 이어 가기도 명시적 재개다. 연속 무진척 횟수를 비우지 않으면 새 기회가 한 번뿐이다.
async function world(t) {
  const folder = await realpath(await mkdtemp(path.join(os.tmpdir(), 'rt-resume-')));
  const store = new Store(), engine = new Engine(store, { now: () => 1_000_000 });
  t.after(async () => { await engine.shutdown(); store.close(); });
  const project = engine.createProject({ name: 'R' });
  const seats = await quietReady(engine, store, project.id, { folder });
  const run = await engine.createRun({ projectId: project.id, sessionId: seats.worker.id, decisionFlow: false, goal: 'g', criteria: [{ id: 'c', label: 'c', type: 'actor' }] });
  const stuck = () => { const r = store.get('runs', run.id);r.noProgress = 2;r.blockedOutcome = { x: 1 };r.status === 'paused' || transition(r, 'paused');store.put('runs', r); };
  return { store, engine, run, stuck };
}

test('a human fix (fixGoal explicit) clears consecutive no-progress; a lead-made fix keeps the limit', async t => {
  const w = await world(t);
  w.stuck();
  await w.engine.fixGoal(w.run.id, '이렇게 고치세요', { explicit: false });
  assert.equal(w.store.get('runs', w.run.id).noProgress, 2, 'lead-made fix keeps the no-progress count');
  w.stuck();
  await w.engine.fixGoal(w.run.id, '이렇게 고치세요', { explicit: true });
  assert.equal(w.store.get('runs', w.run.id).noProgress, 0, 'human fix gives a fresh start');
});

test('a human revise/resume through the routes clears no-progress', async t => {
  const w = await world(t);
  w.stuck();
  w.engine.clearAccessBlock(w.engine.run(w.run.id));
  assert.equal(w.store.get('runs', w.run.id).noProgress, 0);
});

test('turning quiet mode off raises only the limits the night already passed, so running goals do not stop at once', async t => {
  const w = await world(t);
  const r = w.store.get('runs', w.run.id);r.startedAt = 0;r.status = 'monitoring';r.iteration = 12;r.messages = 5;r.limits = { ...r.limits, iterations: 10, messages: 30, durationMs: 3600000 };w.store.put('runs', r);
  const { allowAfterQuietOff } = await import('../src/goals/quiet-v2.js');
  assert.equal(allowAfterQuietOff(w.engine, r.projectId), 1);
  const after = w.store.get('runs', r.id);
  assert.equal(after.limits.iterations, 22, 'iterations: used + 10');
  assert.equal(after.limits.messages, 30, 'messages not reached: unchanged');
  assert.equal(allowAfterQuietOff(w.engine, r.projectId), 0, 'nothing to raise the second time');
});

test('after a restart, a CLI session goal is not left on a false "auto recovery" note: the scheduler stops retrying, the card tells the truth and notifies', async t => {
  const w = await world(t);
  const r = w.store.get('runs', w.run.id);r.startedAt = 0;transition(r, 'paused');r.restartRecovery = { id: 'rr1', status: 'ready', at: 1 };r.reason = '서버 재시작: 기존 앱 연결과 회신을 자동 확인합니다.';w.store.put('runs', r);
  const { MANUAL_RESTART_REASON } = await import('../src/goals/restart-policy.js');
  await w.engine.tick();
  const after = w.store.get('runs', r.id);
  assert.equal(after.reason, MANUAL_RESTART_REASON, 'one honest note instead of "자동 복구 대기: ...만 지원합니다" every 15 seconds');
  const card = w.engine.decisions().items.find(i => i.kind === 'recovery' && i.runId === r.id);
  assert.ok(card);assert.equal(card.notify, true);assert.match(card.detail, /자동 복구가 없어/);
  const first = JSON.stringify(w.store.get('runs', r.id));
  await w.engine.tick();
  assert.equal(JSON.stringify(w.store.get('runs', r.id)), first, 'later ticks write nothing');
});

test('review roles: the intake server refuses a read-only-incapable provider (Antigravity) and never picks it as the default reviewer', async () => {
  const { resolveProjectRoles } = await import('../src/goals/project-roles.js');
  const lead = { provider: 'claude', model: null, effort: null };
  assert.throws(() => resolveProjectRoles({ workMode: 'lead', reviewer: { provider: 'antigravity' } }, { lead, usableProviders: ['claude', 'antigravity'] }), /읽기 전용/);
  assert.equal(resolveProjectRoles({ workMode: 'lead' }, { lead, usableProviders: ['claude', 'antigravity'] }).reviewer.provider, 'claude');
  assert.notEqual(resolveProjectRoles({ workMode: 'lead' }, { lead, usableProviders: ['claude', 'codex', 'antigravity'] }).reviewer.provider, 'antigravity');
});

test('grant card inputs carry data-k so a redraw keeps what the user typed', async () => {
  const src = await (await import('node:fs/promises')).readFile(new URL('../public/views/render-grants.js', import.meta.url), 'utf8');
  for (const id of ['grant-add-kind', 'grant-add-value', 'safe-add-value']) assert.match(src, new RegExp(`id="${id}" data-k="${id}"`));
});

test('quick start does not offer a provider that cannot take the read-only reviewer seat', async () => {
  const { renderQuickOptions, roleChoice } = await import('../public/views/render-quick.js');
  const providers = [{ provider: 'claude', label: 'Claude', usable: true }, { provider: 'antigravity', label: 'Antigravity', usable: true }];
  const options = { folders: ['/work/app'], minutes: [60], completions: ['confirm'], presets: ['solo', 'review'], workers: {}, canLead: {}, models: {} };
  const selection = { folder: '/work/app', provider: 'antigravity', completion: 'confirm', minutes: 60, preset: 'review', reviewer: 'antigravity' };
  assert.equal(roleChoice(options, providers, selection).reviewer, 'claude');
  const html = renderQuickOptions(options, providers, selection);
  assert.ok(!html.includes('data-qs-reviewer="antigravity"'));
  assert.match(html, /data-qs-reviewer="claude" aria-pressed="true"/);
  assert.match(html, /<button type="button" disabled aria-pressed="false">Antigravity<\/button>/);
  assert.equal(roleChoice(options, [providers[1]], selection).reviewer, null);
});

test('access kinds are shown with plain names, never as internal codes', async () => {
  const { ACCESS_KIND_NAMES, accessKindName } = await import('../public/shared/labels.js');
  const { NEED_KINDS } = await import('../src/goals/quiet/needs.js');
  for (const kind of NEED_KINDS) assert.ok(Object.hasOwn(ACCESS_KIND_NAMES, kind), kind);
  assert.equal(accessKindName('writeFolder'), '폴더 쓰기');
  assert.equal(accessKindName('somethingNew'), '기타 접근');
  assert.equal(accessKindName('toString'), '기타 접근');
});

test('resume records of a completed goal are closed and no longer counted; others stay', async () => {
  const { accessGap } = await import('../src/goals/access-gap.js');
  const { quietDecisions } = await import('../src/goals/quiet-decisions.js');
  const meta = new Map(), projects = new Map([['p', { id: 'p', quietRecord: { resumeOpen: 4, confirmOpen: 0 } }]]);
  const runs = new Map([['done', { id: 'done', status: 'completed' }], ['stopped', { id: 'stopped', status: 'cancelled' }]]);
  const row = (id, runId, decisionKind) => meta.set(id, { id, kind: 'quiet-decision', projectId: 'p', followUp: 'resume', runId, decisionKind });
  row('a', 'done', 'access_denied'); row('b', 'done', 'skipped'); row('c', 'done', 'hard_stop'); row('d', 'stopped', 'skipped');
  const tables = { meta, projects, runs };
  const engine = { ...accessGap, ...quietDecisions, now: () => 10, store: { transaction: fn => fn(), event: () => {}, peekAll: t => [...tables[t].values()],
    peekWhere: t => [...tables[t].values()], peek: (t, id) => tables[t].get(id), get: (t, id) => structuredClone(tables[t].get(id)), put: (t, x) => tables[t].set(x.id, x) } };
  engine.closeFinishedResumeRecords(); engine.closeFinishedResumeRecords();
  assert.deepEqual([...meta.values()].map(r => Boolean(r.resolvedAt)), [true, true, false, false]);
  assert.equal(projects.get('p').quietRecord.resumeOpen, 2);
});

test('a stopped goal is closed as replaced when a goal with exactly the same title starts', async () => {
  const { accessGap } = await import('../src/goals/access-gap.js');
  const { quietDecisions } = await import('../src/goals/quiet-decisions.js');
  const tables = { projects: new Map([['p', { id: 'p', quietRecord: { resumeOpen: 1, confirmOpen: 0 } }]]), runs: new Map(), meta: new Map() };
  const run = (id, goal, status, createdAt, extra = {}) => tables.runs.set(id, { id, projectId: 'p', goal, status, createdAt, startedAt: createdAt, seq: createdAt, ...extra });
  run('old', '변경 올리기', 'stopped_hard', 1);run('step1', '1단계 정리', 'skipped', 2);run('new', '변경 올리기', 'waiting_result', 3);run('step2', '2단계 정리', 'waiting_result', 4);
  tables.meta.set('r', { id: 'r', kind: 'quiet-decision', projectId: 'p', followUp: 'resume', runId: 'old', decisionKind: 'hard_stop' });
  const events = [], engine = { ...accessGap, ...quietDecisions, now: () => 10, store: { transaction: fn => fn(), event: name => events.push(name),
    where: (t, key, v) => [...tables[t].values()].filter(x => [v].flat().includes(x[key])).map(x => structuredClone(x)), peekWhere: (t, key, v) => [...tables[t].values()].filter(x => [v].flat().includes(x[key])),
    peek: (t, id) => tables[t].get(id), get: (t, id) => structuredClone(tables[t].get(id)), put: (t, x) => tables[t].set(x.id, x) } };
  engine.closeReplacedStoppedRuns();engine.closeReplacedStoppedRuns();
  assert.equal(tables.runs.get('old').status, 'cancelled');assert.match(tables.runs.get('old').reason, /새 목표 「3\. 변경 올리기」로 대체/);
  assert.equal(tables.runs.get('step1').status, 'skipped', 'a different step is a different goal');
  assert.equal(tables.meta.get('r').resolution.action, 'goal_replaced');assert.equal(tables.projects.get('p').quietRecord.resumeOpen, 0);
  assert.deepEqual(events, ['run.superseded']);
});

test('the same shell switch asked for two reasons is one item on the access card', async () => {
  const { accessCardPlan } = await import('../src/goals/access-card.js');
  const engine = { projectUsesCodex: () => false, accessWorkFolder: () => '/w' }, project = { autonomyPolicy: {}, intake: { folder: '/w' } };
  for (const needs of [[{ kind: 'shell', value: 'workFolder' }, { kind: 'network', value: 'https://example.com' }, { kind: 'allowedCommand', value: 'node --test' }],
    [{ kind: 'network', value: 'https://example.com' }, { kind: 'allowedCommand', value: 'node --test' }]]) {
    const plan = accessCardPlan(engine, project, needs), shells = plan.pick.filter(p => p.expands.some(e => e.value === 'workFolder'));
    assert.equal(shells.length, 1, JSON.stringify(plan.pick.map(p => p.value)));
    assert.match(shells[0].value, /인터넷 사용에(도)? 필요/);
    assert.equal(plan.pick.length, 2, 'work-folder shell and internet, one box each');
  }
});
