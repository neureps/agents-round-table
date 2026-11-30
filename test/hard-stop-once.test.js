import test from 'node:test';
import assert from 'node:assert/strict';
import { actionKey, allowableStop, hardStopPass } from '../src/goals/hard-stop-pass.js';
import { quietPolicyEnforcement } from '../src/goals/quiet-policy.js';
import { decisionItems } from '../src/goals/decisions.js';
import { quietDecisions } from '../src/goals/quiet-decisions.js';

// 2026-11-26 사용자 결정: 반드시 멈춤에 「이번 한 번 허용」 — 사람 클릭만, 그 동작 하나만, 비밀·과금 제외, 정책은 그대로.
function world(stop = { id: 'export', why: 'git push', key: 'cmd:git push origin main', phase: 'pre', at: 5 }) {
  const tables = { runs: new Map([['r', { id: 'r', projectId: 'p', status: 'stopped_hard', hardStop: stop, goal: 'g', criteria: [] }]]), projects: new Map([['p', { id: 'p', quietRecord: { resumeOpen: 1, confirmOpen: 0 } }]]),
    meta: new Map([['q', { id: 'q', kind: 'quiet-decision', projectId: 'p', decisionKind: 'hard_stop', followUp: 'resume', runId: 'r' }]]) };
  const resumed = [], engine = { ...quietDecisions, ...hardStopPass, now: () => 10, run: id => structuredClone(tables.runs.get(id)),
    resumeBlockedGoal: run => { resumed.push(run.id);tables.runs.set(run.id, { ...tables.runs.get(run.id), status: 'ready' });return { result: 'resumed' }; },
    store: { transaction: fn => fn(), event: () => {}, get: (t, id) => structuredClone(tables[t].get(id)), put: (t, row) => tables[t].set(row.id, row), where: t => [...tables[t].values()].map(x => structuredClone(x)) } };
  return { engine, tables, resumed };
}
test('only a person can allow it, only for destroy or export that has not run yet, and only the current stop', () => {
  for (const services of [{ viaChat: true }, { quietLead: true }]) assert.throws(() => world().engine.allowHardStopOnce('r', { at: 5 }, services), error => error.status === 403);
  assert.throws(() => world().engine.allowHardStopOnce('r', { at: 4 }), error => error.status === 409);
  for (const bad of [{ id: 'secret', key: 'cmd:x', phase: 'pre', at: 5 }, { id: 'billing', judged: true, at: 5 }, { id: 'export', key: 'cmd:git push', phase: 'post', at: 5 }]) {
    assert.equal(allowableStop(bad), false);assert.throws(() => world(bad).engine.allowHardStopOnce('r', { at: 5 }), error => error.status === 409);
  }
});
test('allowing resumes the goal, closes the stop record, and lets exactly that action through once', () => {
  const w = world();
  assert.deepEqual(w.engine.allowHardStopOnce('r', { at: 5 }), { result: 'resumed' });
  assert.equal(w.tables.meta.get('q').resolution.action, 'allowed_once');assert.equal(w.tables.projects.get('p').quietRecord.resumeOpen, 0);
  const hit = { id: 'export' };
  assert.match(w.engine.hardStopPassNote(w.tables.runs.get('r')), /git push origin main.*한 번만/);
  assert.equal(w.engine.useHardStopPass('r', hit, { command: 'git push origin main --force' }), false, 'a different command');
  assert.equal(w.engine.useHardStopPass('r', { id: 'destroy' }, { command: 'git push origin main' }), false, 'a different kind');
  assert.equal(w.engine.useHardStopPass('r', hit, { command: 'bash -lc "git push origin main"' }), true);
  assert.equal(w.engine.useHardStopPass('r', hit, { command: 'git push origin main' }, 'post'), true, 'the trace of the allowed run is not a new stop');
  assert.equal(w.engine.useHardStopPass('r', hit, { command: 'git push origin main' }), false, 'once');
  assert.equal(w.engine.useHardStopPass('r', hit, { command: 'git push origin main' }, 'post'), false);
});
test('a connection without a pre-run window uses the pass on the trace, once', () => {
  const w = world();w.engine.allowHardStopOnce('r', { at: 5 });
  const input = { command: 'git push origin main' };
  assert.equal(w.engine.useHardStopPass('r', { id: 'export' }, input, 'post'), true);
  assert.equal(w.engine.useHardStopPass('r', { id: 'export' }, input, 'post'), false);assert.equal(w.engine.useHardStopPass('r', { id: 'export' }, input), false);
});
test('a stop the lead or reviewer judged resumes without opening any command', () => {
  const w = world({ id: 'export', why: '원격에 올리기 포함', judged: true, at: 5 });
  w.engine.allowHardStopOnce('r', { at: 5 });
  assert.equal(w.engine.useHardStopPass('r', { id: 'export' }, { command: 'git push origin main' }), false, 'the real command is shown and asked again');
});
test('the decision card shows the action and offers only the confirmed allow', () => {
  const run = { id: 'r', projectId: 'p', status: 'stopped_hard', goal: '올리기', title: '올리기', criteria: [], version: 1, createdAt: 1, hardStop: { id: 'export', why: 'git push', key: 'cmd:git push origin main', phase: 'pre', at: 5 } };
  const card = decisionItems({ runs: [run], deliveries: [], sessions: [], elapsed: () => 0 }).items.find(i => i.kind === 'hardstop');
  assert.match(card.detail, /git push origin main/);assert.deepEqual(card.options.map(o => [o.id, o.confirm]), [['allowonce', true], ['drop', true]]);
  assert.equal(decisionItems({ runs: [{ ...run, hardStop: { ...run.hardStop, id: 'secret' } }], deliveries: [], sessions: [], elapsed: () => 0 }).items.some(i => i.kind === 'hardstop'), false);
  assert.equal(actionKey({ command: ['bash', '-lc', 'git push origin main'] }), 'cmd:git push origin main');assert.equal(typeof quietPolicyEnforcement.quietToolDecision, 'function');
});
test('the real judge: a push in quiet mode stops, the person allows it, the same push passes and the next one stops again', async t => {
  const { Store } = await import('../src/core/store.js'), { Engine } = await import('../src/engine.js');
  const { mkdtemp, rm, realpath } = await import('node:fs/promises'), os = await import('node:os'), path = await import('node:path');
  const work = await realpath(await mkdtemp(path.join(os.homedir(), '.rt-once-'))), store = new Store(), engine = new Engine(store);
  t.after(async () => { await engine.shutdown();store.close();await rm(work, { recursive: true, force: true }); });
  store.put('projects', { id: 'p', name: 'P', intake: { folder: work }, quietMode: { enabled: true, policyRevision: 1, startedAt: 1, endedAt: null, state: 'running', idleReason: null, generation: 1 },
    autonomyPolicy: { folder: work, shell: { workFolder: true }, readFolders: [], writeFolders: [], allowedCommands: [], tools: { writeInFolder: true, safeCommands: [], testCommands: [] } } });
  const run = { id: 'r', projectId: 'p', cwd: work, status: 'waiting_result', version: 1, startedAt: 1, goal: 'g', criteria: [], limits: { durationMs: 3600000 } };store.put('runs', run);
  const push = { command: 'git push origin main' };
  const first = await engine.quietToolDecision(run, { tool: 'Bash', input: push });
  assert.equal(first.step, 'hard');engine.quietEnforceDecision(run, first, { tool: 'Bash', input: push });
  const stopped = store.get('runs', 'r');assert.equal(stopped.status, 'stopped_hard');assert.equal(stopped.hardStop.key, 'cmd:git push origin main');
  engine.allowHardStopOnce('r', { at: stopped.hardStop.at });
  const resumed = store.get('runs', 'r');assert.notEqual(resumed.status, 'stopped_hard');
  const again = await engine.quietToolDecision(resumed, { tool: 'Bash', input: push });
  assert.deepEqual([again.allow, again.step], [true, 'once']);
  assert.equal((await engine.quietToolDecision(resumed, { tool: 'Bash', input: push })).step, 'hard');
  assert.equal((await engine.quietToolDecision(resumed, { tool: 'Bash', input: { command: 'rm -rf /usr/local/x' } })).step, 'hard');
});

// 결함 102: 반드시 멈출 일은 영구 허용 카드로 올리지 않고, Claude 방해금지 목표에는 「필요하면 한 번 실행해 사용자에게 묻게 하라」고 알린다.
test('102: push never becomes a permanent allow on an access card; covered shell commands are not asked again; the request tells Claude to try the needed hard-stop action', async () => {
  const { autoAddable, coveredByShell, hardStopNeed, shellPolicyLines } = await import('../src/goals/quiet/needs.js');
  const push = { kind: 'allowedCommand', value: '/usr/bin/git push origin master' };
  assert.equal(hardStopNeed(push), true);assert.equal(autoAddable(push), false);
  for (const value of ['/bin/rm -rf <write>', '/usr/bin/git push --force origin x', '/opt/homebrew/bin/npm publish']) assert.equal(autoAddable({ kind: 'allowedCommand', value }), false, value);
  for (const value of ['/usr/bin/git add <write>', '/opt/homebrew/bin/node --test <read>']) assert.equal(hardStopNeed({ kind: 'allowedCommand', value }), false, value);
  const on = { autonomyPolicy: { folder: '/w', shell: { workFolder: true } } };
  const left = [{ kind: 'allowedCommand', value: '/usr/bin/git add <write>' }, { kind: 'allowedCommand', value: '/usr/bin/git commit -m <arg>' }, push, { kind: 'allowedCommand', value: '/usr/bin/shasum /etc/hosts' }].filter(n => !coveredByShell(on, n));
  assert.deepEqual(left.map(n => n.value), [push.value, '/usr/bin/shasum /etc/hosts'], 'commands the work-folder shell already allows are not requested');
  assert.match(shellPolicyLines(on.autonomyPolicy).join('\n'), /임시 폴더.*하위 폴더는 테스트에 써도/);
  const { prompts } = await import('../src/goals/prompts.js');
  const body = (provider, quiet) => ({ ...prompts, store: { get: () => (quiet ? { quietMode: { enabled: true, policyRevision: 1, startedAt: 1, endedAt: null, state: 'running', idleReason: null, generation: 1 } } : {}), peek: () => null, where: () => [], all: () => [], peekWhere: () => [] },
    session: () => ({ id: 's', provider, mode: 'workspace-write', interface: 'cli' }), workSession: () => 's', specFor: () => '', accessNotice: () => '' }).prompt({ id: 'r', projectId: 'p', sessionId: 's', cwd: '/w', version: 1, iteration: 1, goal: 'g', criteria: [] }, 'work');
  assert.match(body('claude', true), /그 명령을 그대로 한 번 실행하세요.*「이번 한 번 허용」/);
  assert.doesNotMatch(body('codex', true), /그대로 한 번 실행하세요/);assert.doesNotMatch(body('claude', false), /그대로 한 번 실행하세요/);
});

// 결함 103: 반드시 멈춤 하나에는 「내가 할 일」 카드 하나.
test('103: a goal waiting on an allow-once stop shows that one card; covered or hard-stop access requests and quiet-locked items are not on the to-do list', async () => {
  const { continuation } = await import('../src/goals/continuation.js'), { chatActions } = await import('../src/goals/chat/actions.js').then(m => ({ chatActions: Object.values(m).find(v => v && typeof v.chatActionItems === 'function') }));
  const { homeCards } = await import('../public/views/work-summary.js');
  const project = { id: 'p', autonomyPolicy: { folder: '/w', shell: { workFolder: true } }, continuation: { items: [{ id: 'i', runId: 'r', status: 'unresolved', title: '올리기', reason: '방해금지 중 반드시 멈출 일: git push' }] } };
  const stopped = { status: 'stopped_hard', hardStop: { id: 'export', key: 'cmd:git push', phase: 'pre', at: 1 } };
  assert.deepEqual({ ...continuation, store: { get: () => ({}), peek: () => stopped } }.continuationItems(project), []);
  assert.equal({ ...continuation, store: { get: () => ({}), peek: () => ({ status: 'stopped_hard' }) } }.continuationItems(project).length, 1, 'without an allow-once pass the old card stays');
  const row = (id, needs) => ({ id, projectId: 'p', type: 'request_access', status: 'pending_click', summary: 's', args: { needs: needs.map(value => ({ kind: 'allowedCommand', value })) } });
  const rows = [row('a', ['git add', 'git commit', 'git push origin master']), row('b', ['node bin/temp-stats.js']), row('c', ['/usr/bin/shasum /etc/hosts', 'git push'])];
  const cards = { ...chatActions, store: { where: () => rows, peek: () => project } }.chatActionItems();
  assert.deepEqual(cards.map(c => c.chatActionId), ['c']);assert.match(cards[0].summary, /접근 요청 1건: 허용 명령: \/usr\/bin\/shasum/);assert.doesNotMatch(`${cards[0].summary}${cards[0].detail.split('사용자 원문')[0]}`, /git push origin|git push(?!·)/);
  const hard = { id: 'hardstop:r:1', kind: 'hardstop', projectId: 'p', runId: 'r', summary: '사용자 확인이 필요해 멈춤', options: [{ id: 'allowonce' }], here: true };
  const locked = { id: 'plan', kind: 'intakeplan', projectId: 'p', summary: '계획', options: [{ id: 'approve' }], here: true, quietLock: { reviewing: false } };
  const open = { id: 'plan2', kind: 'intakeplan', projectId: 'p', summary: '계획', options: [{ id: 'approve' }], here: true }, other = { ...open, id: 'plan3', projectId: 'q' };
  const home = homeCards({ projects: [{ id: 'p', name: 'P' }, { id: 'q', name: 'Q' }], runs: [], sessions: [], deliveries: [], decisions: [locked, open, other, hard] });
  assert.deepEqual(home.todo.map(c => c.id).sort(), ['decision:hardstop:r:1', 'decision:plan3'], 'one card for the stopped project; another project keeps its plan');
  assert.deepEqual(homeCards({ projects: [{ id: 'p', name: 'P' }], runs: [], sessions: [], deliveries: [], decisions: [open] }).todo.map(c => c.id), ['decision:plan2'], 'the plan returns once the stop is decided');
});
test('103: dropping instead of allowing excludes the work, closes the record and cannot come from chat or the lead', () => {
  const w = world();
  for (const services of [{ viaChat: true }, { quietLead: true }]) assert.throws(() => w.engine.dropHardStop('r', { at: 5 }, services), error => error.status === 403);
  const decided = [];
  Object.assign(w.engine, { syncContinuation: () => ({ id: 'p', continuation: { contractDigest: 'c', contractRevision: 1, contract: {}, items: [{ id: 'i', runId: 'r', status: 'unresolved' }] } }), decideContinuationItem: (item, option, payload) => decided.push([item.ledgerItemId, option, typeof payload.ledgerDigest]) });
  assert.deepEqual(w.engine.dropHardStop('r', { at: 5 }), { dropped: true });
  assert.deepEqual(decided, [['i', 'exclude', 'string']]);assert.equal(w.tables.runs.get('r').hardStop, null);assert.equal(w.tables.runs.get('r').status, 'skipped');
  assert.equal(w.tables.meta.get('q').resolution.action, 'dropped');assert.deepEqual(w.resumed, []);
});

test('107: while a goal waits for an allow-once decision the plan card has no button and a person cannot start a new goal from it', async () => {
  const { renderDecisionCard } = await import('../public/views/render-decisions.js'), { intakePlan } = await import('../src/goals/intake-plan.js');
  const { hardStopPass } = await import('../src/goals/hard-stop-pass.js').then(m => ({ hardStopPass: Object.values(m).find(v => v && typeof v.hardStopWaiting === 'function') }));
  const stopped = { status: 'stopped_hard', hardStop: { id: 'export', key: 'cmd:git push', phase: 'pre', at: 1 } };
  const waiting = runs => hardStopPass.hardStopWaiting.call({ store: { where: () => runs } }, 'p');
  assert.equal(waiting([stopped]), true);assert.equal(waiting([{ ...stopped, supersededBy: 'x' }, { status: 'completed' }, { status: 'stopped_hard' }]), false);
  const html = renderDecisionCard({ id: 'intake:p:plan', kind: 'intakeplan', held: '먼저 허용 카드를 정하세요', title: 'P', options: [{ id: 'approve', label: '이 계획으로 진행' }], plan: {}, here: true });
  assert.match(html, /먼저 허용 카드/);assert.doesNotMatch(html, /<button/);
  const engine = { ...intakePlan, intakeOf: () => ({ intake: { status: 'confirmed' } }), intakePlanSnapshot: () => ({ digest: 'd', candidates: [{}], grants: [] }), hardStopWaiting: () => true };
  assert.throws(() => engine.approveIntakePlan('p', 'approve', { planDigest: 'd' }), error => error.status === 409 && /허용하거나 빼기/.test(error.message));
});

test('108: the decision box puts cards that unblock work first and notices last', async () => {
  const { sheetOrder } = await import('../public/views/render-decisions.js');
  assert.deepEqual(sheetOrder([{ id: 'n', kind: 'autonight' }, { id: 'p', kind: 'intakeplan', held: 'x' }, { id: 'c', kind: 'confirm' }, { id: 'i', kind: 'blocked', info: true }, { id: 'h', kind: 'hardstop' }]).map(i => i.id), ['h', 'c', 'n', 'p', 'i']);
});

test('110: the public address shows the stop card; a verified login may answer it, an unverified one is told where to', async () => {
  const { actorOf } = await import('../src/core/actor.js'), { homeCards } = await import('../public/views/work-summary.js');
  const run = { id: 'r', projectId: 'p', seq: 7, status: 'stopped_hard', goal: '올리기', criteria: [], version: 1, createdAt: 1, hardStop: { id: 'export', why: 'git push', key: 'cmd:git push origin master', phase: 'pre', at: 1 } };
  const card = extra => decisionItems({ runs: [run], deliveries: [], sessions: [], elapsed: () => 0, redact: true, ...extra }).items.find(i => i.kind === 'hardstop');
  const verified = card({ trusted: true }), other = card({ trusted: false });
  assert.notEqual(verified.here, false);assert.match(verified.detail, /git push origin master/);assert.match(verified.summary, /^7\. 올리기 — /);
  assert.equal(other.here, false);assert.doesNotMatch(`${other.summary}${other.detail}`, /git push/);
  assert.equal(homeCards({ projects: [{ id: 'p', name: 'P' }], runs: [], sessions: [], deliveries: [], decisions: [other] }).todo[0].id, `decision:${other.id}`, 'never silently hidden');
  const w = world();
  assert.throws(() => w.engine.allowHardStopOnce('r', { at: 5 }, { actor: actorOf({ publicReq: true }) }), error => error.status === 403);
  assert.deepEqual(w.engine.allowHardStopOnce('r', { at: 5 }, { actor: actorOf({ publicReq: true, verified: true }) }), { result: 'resumed' });
});
test('109: after a person allows a stop while quiet mode rests, the goal works under quiet rules and the allowed push passes', async t => {
  const { Store } = await import('../src/core/store.js'), { Engine } = await import('../src/engine.js'), { quietApprove } = await import('../src/goals/quiet/tool-decision.js'), { quietReady, forceQuiet } = await import('./helpers/quiet-v2.js');
  const { mkdtemp, rm, realpath } = await import('node:fs/promises'), os = await import('node:os'), path = await import('node:path'), { transition } = await import('../src/goals/run-state.js');
  const work = await realpath(await mkdtemp(path.join(os.homedir(), '.rt-wake-'))), store = new Store(), engine = new Engine(store);
  t.after(async () => { await engine.shutdown();store.close();await rm(work, { recursive: true, force: true }); });
  const project = engine.createProject({ name: 'W' }), seats = await quietReady(engine, store, project.id, { folder: work });
  forceQuiet(store, project.id);
  const run = await engine.createRun({ projectId: project.id, sessionId: seats.worker.id, decisionFlow: false, goal: 'g', criteria: [{ id: 'c', label: 'c', type: 'actor' }] });
  const stopped = store.get('runs', run.id);transition(stopped, 'paused');transition(stopped, 'monitoring');transition(stopped, 'stopped_hard');stopped.startedAt = Date.now();stopped.hardStop = { id: 'export', why: 'git push', key: 'cmd:git push origin master', phase: 'pre', at: 9 };store.put('runs', stopped);
  engine.quietIdle(project.id, '보류한 계획이 사용자 결정을 기다리는 중');
  assert.equal(engine.quietRunOwner(store.get('runs', run.id)), null);
  engine.allowHardStopOnce(run.id, { at: 9 });
  assert.equal(store.get('projects', project.id).quietMode.state, 'running');
  const ask = command => quietApprove(engine, store.get('runs', run.id), { tool: 'Bash', input: { command } });
  assert.ok(engine.quietRunOwner(store.get("runs", run.id)), "the approval gate no longer takes the resting branch");
  assert.equal((await ask("git push origin master")).allow, true);
  engine.quietIdle(project.id, '쉼');
  const p = store.get('projects', project.id);p.autopilot.stoppedByUser = true;store.put('projects', p);
  assert.equal(engine.quietResumeByPerson(project.id), false, 'a stop the user made stays');
});
test('111: an old dropped stop left as stopped is closed as skipped; a stop still waiting is not; a judged stop says it will ask again', async () => {
  const { accessGap } = await import('../src/goals/access-gap.js').then(m => ({ accessGap: Object.values(m).find(v => v && typeof v.closeFinishedResumeRecords === 'function') }));
  const runs = new Map([['old', { id: 'old', projectId: 'p', status: 'stopped_hard' }], ['wait', { id: 'wait', projectId: 'p', status: 'stopped_hard', hardStop: { at: 1 } }], ['other', { id: 'other', projectId: 'p', status: 'stopped_hard' }]]);
  const rows = [{ kind: 'quiet-decision', decisionKind: 'hard_stop', runId: 'old', at: 1, resolution: { action: 'dropped' } }];
  accessGap.closeFinishedResumeRecords.call({ store: { peekWhere: table => (table === 'runs' ? [...runs.values()] : rows), get: (t, id) => structuredClone(runs.get(id)), put: (t, row) => runs.set(row.id, row), peekAll: () => [] } });
  assert.deepEqual([...runs.values()].map(r => r.status), ['skipped', 'stopped_hard', 'stopped_hard']);
  const run = { id: 'r', projectId: 'p', status: 'stopped_hard', goal: 'g', criteria: [], version: 1, createdAt: 1, hardStop: { id: 'export', why: '원격에 올리기', judged: true, at: 1 } };
  assert.match(decisionItems({ runs: [run], deliveries: [], sessions: [], elapsed: () => 0 }).items.find(i => i.kind === 'hardstop').options[0].label, /한 번 더 묻습니다/);
});
