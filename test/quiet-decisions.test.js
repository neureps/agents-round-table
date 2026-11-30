import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, realpath } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { Store } from '../src/core/store.js';
import { Engine } from '../src/engine.js';
import { projectSummary } from '../src/web/state-summary.js';
import { DECISION_KINDS, collapseRows } from '../src/goals/quiet-decisions.js';
import { quietReady } from './helpers/quiet-v2.js';

// 방해금지 v2 Q2-3: 방해금지 중 결정 기록(저장·거부·묶음·페이지·처리·요약 카드).
async function world(t) {
  let at = 1_000_000;
  const folder = await realpath(await mkdtemp(path.join(os.tmpdir(), 'rt-quiet-dec-')));
  const store = new Store(), engine = new Engine(store, { now: () => at });
  t.after(async () => { await engine.shutdown(); store.close(); });
  const project = engine.createProject({ name: 'D' });
  const seats = await quietReady(engine, store, project.id, { folder });
  return { store, engine, id: project.id, seats, folder, tick: ms => { at += ms; return at; }, get: () => store.get('projects', project.id),
    rec: (entry, id = project.id) => engine.recordQuietDecision(id, { kind: 'retry', decidedBy: 'system', summary: '다시 시도함', ...entry }) };
}
const on = w => w.engine.setProjectQuietMode(w.id, true);
const off = w => w.engine.setProjectQuietMode(w.id, false);

test('a decision is recorded only while quiet is on and for the current generation; a malformed entry is a 400', async t => {
  const w = await world(t);
  assert.equal(w.rec({}), false, 'quiet is off: nothing is recorded');
  assert.equal(w.store.where('meta', 'kind', 'quiet-decision').length, 0);
  on(w);
  const row = w.rec({ kind: 'assumption', decidedBy: 'lead', followUp: 'confirm', summary: '  추천안으로   진행함 ', rationale: '근거 password=hunter2', goalTitle: '목표',
    evidence: ['d1', 'src/a.js@abc'], reversible: { checkpoint: 'abc123' }, review: [{ round: 1, verdict: 'fail', alternatives: ['대안 A'] }, { round: 2, verdict: 'pass', alternatives: [] }] });
  assert.ok(row && row.id && row.generation === 1);assert.equal(row.summary, '추천안으로 진행함');assert.equal(row.rationale.includes('hunter2'), false, 'secrets are masked');
  assert.deepEqual(row.review.map(r => [r.round, r.verdict]), [[1, 'fail'], [2, 'pass']]);assert.deepEqual(row.reversible, { checkpoint: 'abc123' });
  const stored = w.store.get('meta', `quiet-decision:${row.id}`);assert.equal(stored.quietGeneration, 1);assert.equal(stored.projectId, w.id);assert.equal(stored.kind, 'quiet-decision');assert.equal(stored.decisionKind, 'assumption');
  assert.equal(w.rec({ quietGeneration: 2 }), false, 'a stale or wrong generation is refused');assert.equal(w.rec({ quietGeneration: 1 }).generation, 1);
  assert.equal(w.rec({}, 'nope'), false, 'an unknown project is refused');
  const bad = (entry, pattern) => assert.throws(() => w.rec(entry), error => error.status === 400 && pattern.test(error.message), JSON.stringify(entry).slice(0, 60));
  bad({ kind: 'weird' }, /결정 종류/);bad({ decidedBy: 'user' }, /주체/);bad({ followUp: 'later' }, /후속/);bad({ summary: '   ' }, /요약/);
  bad({ review: [{ round: 3, verdict: 'pass' }] }, /리뷰 기록/);bad({ review: [{ round: 1, verdict: 'maybe' }] }, /리뷰 기록/);
  bad({ review: [{ round: 1, verdict: 'pass' }, { round: 2, verdict: 'pass' }, { round: 1, verdict: 'fail' }] }, /최대 2회/);
  assert.throws(() => w.engine.recordQuietDecision(w.id, null), /기록 형식/);
  assert.equal(DECISION_KINDS.length, 11);
  off(w);assert.equal(w.rec({}), false, 'OFF again: refused');
});

test('every record is also written to the decision ledger with its text masked, and the project keeps the open counts for the badge', async t => {
  const w = await world(t);on(w);
  w.rec({ kind: 'hard_stop', followUp: 'resume', summary: '비밀 token=abc123def 을 쓰려 해서 멈춤' });w.rec({ kind: 'assumption', decidedBy: 'lead', followUp: 'confirm', summary: '가정' });w.rec({ kind: 'retry' });
  const ledger = w.store.where('meta', 'kind', 'decision-record').filter(x => x.decisionKind === 'quiet_decision');
  assert.equal(ledger.length, 3);assert.ok(ledger.every(x => x.details.generation === 1 && x.actor.channel === 'quiet'));
  assert.equal(JSON.stringify(ledger).includes('abc123def'), false);
  assert.deepEqual(w.get().quietRecord, { resumeOpen: 1, confirmOpen: 1 });
  assert.deepEqual(projectSummary(w.get()).quietRecord, { resumeOpen: 1, confirmOpen: 1 });
  assert.equal(projectSummary({ id: 'x', name: 'n' }).quietRecord, undefined);
});

test('the list is newest first, filtered by group and generation, and consecutive plain rows of one kind are folded into one row with their ids', async t => {
  const w = await world(t);on(w);
  for (let i = 0; i < 5; i++) { w.tick(10);w.rec({ kind: 'retry', summary: `재시도 ${i}` }); }
  w.tick(10);w.rec({ kind: 'recovery', summary: '복구' });
  w.tick(10);w.rec({ kind: 'retry', summary: '재시도 마지막' });
  w.tick(10);w.rec({ kind: 'skipped', followUp: 'resume', summary: '건너뜀', goalTitle: 'G' });
  w.tick(10);w.rec({ kind: 'assumption', decidedBy: 'lead', followUp: 'confirm', summary: '가정' });
  const all = w.engine.quietDecisionList(w.id);
  assert.deepEqual(all.items.map(r => r.collapsed ? `${r.kind}x${r.count}` : r.kind), ['assumption', 'skipped', 'retry', 'recovery', 'retry', 'retry']
    .slice(0, 4).concat(['retry', 'retry']).map((k, i) => ['assumption', 'skipped', 'retry', 'recovery', 'retryx5'][i] ?? k).slice(0, 5));
  const grouped = w.engine.quietDecisionList(w.id, { group: 'none' });
  assert.deepEqual(grouped.items.map(r => r.collapsed ? `${r.kind}x${r.count}` : r.kind), ['retry', 'recovery', 'retryx5']);
  const folded = grouped.items.at(-1);assert.equal(folded.summary, '재시도 5회');assert.equal(folded.ids.length, 5);assert.ok(folded.at > folded.oldestAt);
  assert.deepEqual(w.engine.quietDecisionList(w.id, { group: 'resume' }).items.map(r => r.kind), ['skipped']);
  assert.deepEqual(w.engine.quietDecisionList(w.id, { group: 'confirm' }).items.map(r => r.kind), ['assumption']);
  assert.throws(() => w.engine.quietDecisionList(w.id, { group: 'all' }), /묶음 종류/);
  assert.throws(() => w.engine.quietDecisionList('nope'), error => error.status === 404);
  // a resolved or non-plain row is never folded
  assert.deepEqual(collapseRows([{ id: 'a', at: 3, kind: 'retry', followUp: 'none' }, { id: 'b', at: 2, kind: 'retry', followUp: 'confirm' }, { id: 'c', at: 1, kind: 'retry', followUp: 'none' }]).map(r => r.id || r.ids), ['a', 'b', 'c']);
});

test('pages follow a cursor without repeating or losing rows, and each generation is its own period', async t => {
  const w = await world(t);on(w);
  for (let i = 0; i < 7; i++) { w.tick(10);w.rec({ kind: 'skipped', followUp: 'resume', summary: `건너뜀 ${i}`, goalTitle: `G${i}` }); }
  const seen = [];let cursor = null, pages = 0;
  do { const page = w.engine.quietDecisionList(w.id, { group: 'resume', limit: 3, cursor });seen.push(...page.items.map(r => r.summary));cursor = page.next;pages++; } while (cursor);
  assert.equal(pages, 3);assert.deepEqual(seen, [6, 5, 4, 3, 2, 1, 0].map(i => `건너뜀 ${i}`));
  assert.throws(() => w.engine.quietDecisionList(w.id, { cursor: 'bogus' }), /cursor/);
  off(w);w.tick(10);on(w);w.rec({ kind: 'idle', followUp: 'none', summary: '새 기간' });      // generation 3
  const current = w.engine.quietDecisionList(w.id);
  assert.equal(current.generation, 3);assert.deepEqual(current.items.map(r => r.summary), ['새 기간']);assert.equal(current.quietOn, true);
  assert.deepEqual(current.generations.map(g => [g.generation, g.current]), [[3, true], [1, false]]);
  const previous = w.engine.quietDecisionList(w.id, { generation: 1, group: 'resume', limit: 100 });
  assert.equal(previous.items.length, 7);assert.equal(previous.summary.generation, 1, 'the earlier period has its summary card');
  assert.equal(w.engine.quietDecisionList(w.id, { generation: 9 }).items.length, 0);
});

test('resolve: refused with 409 while quiet is on; confirm closes an assumption; revise needs a note and makes a goal candidate; resume reopens a blocked goal or makes a candidate', async t => {
  const w = await world(t);on(w);
  const confirm = w.rec({ kind: 'assumption', decidedBy: 'lead', followUp: 'confirm', summary: '추천안 A로 진행', goalTitle: '목표 A' });
  const second = w.rec({ kind: 'scope_choice', decidedBy: 'lead', followUp: 'confirm', summary: '범위를 좁게 해석', goalTitle: '목표 B' });
  const stop = w.rec({ kind: 'hard_stop', followUp: 'resume', summary: '폴더 밖 쓰기를 시도해 멈춤', goalTitle: '목표 C' });
  assert.throws(() => w.engine.resolveQuietDecision(w.id, confirm.id, { action: 'confirm' }), error => error.status === 409 && /방해금지 중/.test(error.message));
  assert.equal(w.get().quietRecord.confirmOpen, 2);
  off(w);
  const before = w.get().intake.firstGoals.length;
  const done = w.engine.resolveQuietDecision(w.id, confirm.id, { action: 'confirm' });
  assert.ok(done.resolvedAt);assert.equal(done.resolution.action, 'confirm');assert.deepEqual(w.get().quietRecord, { resumeOpen: 1, confirmOpen: 1 });
  assert.equal(w.get().intake.firstGoals.length, before, 'confirm creates nothing');
  assert.throws(() => w.engine.resolveQuietDecision(w.id, confirm.id, { action: 'confirm' }), error => error.status === 409 && /이미 처리/.test(error.message));
  assert.throws(() => w.engine.resolveQuietDecision(w.id, second.id, { action: 'revise' }), /수정 내용/);
  assert.throws(() => w.engine.resolveQuietDecision(w.id, second.id, { action: 'resume' }), error => error.status === 409);
  assert.throws(() => w.engine.resolveQuietDecision(w.id, stop.id, { action: 'confirm' }), error => error.status === 409);
  assert.throws(() => w.engine.resolveQuietDecision(w.id, second.id, { action: 'maybe' }), /처리 종류/);
  assert.throws(() => w.engine.resolveQuietDecision(w.id, 'nope', { action: 'confirm' }), error => error.status === 404);
  const other = w.engine.createProject({ name: 'other' });assert.throws(() => w.engine.resolveQuietDecision(other.id, second.id, { action: 'confirm' }), error => error.status === 404, 'another project cannot touch it');
  const revised = w.engine.resolveQuietDecision(w.id, second.id, { action: 'revise', note: '범위를 넓혀서 다시 (token=zzz999)' });
  const goals = w.get().intake.firstGoals, choices = w.get().intake.goalChoices;
  assert.equal(goals.length, before + 1);assert.match(goals.at(-1).title, /^수정: 목표 B/);assert.equal(goals.at(-1).description.includes('zzz999'), false);
  assert.equal(choices.at(-1).status, 'proposed');assert.equal(revised.resolution.candidateIndex, goals.length - 1);assert.equal(choices.at(-1).index, goals.length - 1);
  // resume without a run: a new goal candidate; start stays on the ordinary path
  const resumed = w.engine.resolveQuietDecision(w.id, stop.id, { action: 'resume' });
  assert.equal(resumed.resolution.candidateIndex, w.get().intake.firstGoals.length - 1);assert.deepEqual(w.get().quietRecord, { resumeOpen: 0, confirmOpen: 0 });
  assert.equal(w.store.all('runs').length, 0, 'nothing was started');
});

test('resume on a record that points at a goal moves a skipped or hard-stopped goal back to a paused one and tries the ordinary resume', async t => {
  const w = await world(t);on(w);
  const run = await w.engine.createRun({ projectId: w.id, sessionId: w.seats.worker.id, decisionFlow: false, goal: '막힌 일', criteria: [{ id: 'c', label: '확인', type: 'actor' }] });
  const stored = w.engine.run(run.id);stored.status = 'skipped';w.store.put('runs', stored);
  const row = w.rec({ kind: 'skipped', followUp: 'resume', summary: '같은 실패 3회로 건너뜀', goalTitle: '막힌 일', runId: run.id });
  off(w);
  const done = w.engine.resolveQuietDecision(w.id, row.id, { action: 'resume' });
  assert.equal(done.resolution.runId, run.id);assert.ok(['resumed', 'left_paused'].includes(done.resolution.result), JSON.stringify(done.resolution));
  assert.notEqual(w.engine.run(run.id).status, 'skipped', 'it is no longer in the skipped state');
  const another = await w.engine.createSession({ provider: 'codex', cwd: w.folder, mode: 'workspace-write', role: 'actor' });
  const finished = await w.engine.createRun({ projectId: w.id, sessionId: another.id, decisionFlow: false, goal: '끝난 일', criteria: [{ id: 'c', label: '확인', type: 'actor' }] });
  const ended = w.engine.run(finished.id);ended.status = 'completed';w.store.put('runs', ended);
  on(w);const gone = w.rec({ kind: 'hard_stop', followUp: 'resume', summary: '끝난 목표를 가리킴', runId: finished.id });off(w);
  const candidate = w.engine.resolveQuietDecision(w.id, gone.id, { action: 'resume' });
  assert.ok(Number.isSafeInteger(candidate.resolution.candidateIndex), 'a finished goal is not resumed: a candidate is made instead');
});

test('turning quiet off writes a deterministic summary card from the records; no model is called and the lead narrative stays empty', async t => {
  const w = await world(t);const startedAt = w.tick(100);on(w);
  w.tick(1000);w.rec({ kind: 'skipped', followUp: 'resume', summary: '건너뜀 1', goalTitle: 'G1', reversible: { checkpoint: 'cp-b' } });
  w.tick(1000);w.rec({ kind: 'hard_stop', followUp: 'resume', summary: '반드시 멈출 일', goalTitle: 'G2', reversible: { checkpoint: 'cp-a' } });
  w.tick(1000);w.rec({ kind: 'assumption', decidedBy: 'lead', followUp: 'confirm', summary: '가정 1' });w.rec({ kind: 'assumption', decidedBy: 'lead', followUp: 'confirm', summary: '가정 2' });
  w.rec({ kind: 'retry' });w.rec({ kind: 'retry' });
  w.store.put('meta', { id: 'goal-checkpoint:r1:1', kind: 'goal-checkpoint', projectId: w.id, runId: 'r1', version: 1, createdAt: w.tick(1) });
  w.store.put('meta', { id: 'goal-checkpoint:r0:1', kind: 'goal-checkpoint', projectId: w.id, runId: 'r0', version: 1, createdAt: 5 });      // before this period
  const calls = [];w.engine.adapters.deliver = async () => { calls.push(1);return { status: 'succeeded', result: '{}' }; };
  const endedAt = w.tick(500);off(w);
  const card = w.store.get('meta', `quiet-summary:${w.id}:1`);
  assert.deepEqual({ generation: card.generation, startedAt: card.startedAt, endedAt: card.endedAt }, { generation: 1, startedAt: startedAt + 0, endedAt });
  assert.deepEqual(card.counts, { completed: 1, skipped: 1, hardStops: 1, assumptions: 2, resumeOpen: 2, confirmOpen: 2, decisions: 6 });
  assert.deepEqual(card.resume.map(r => r.goalTitle), ['G2', 'G1'], 'newest first');assert.equal(card.confirm.length, 2);
  assert.deepEqual(card.checkpoints, ['cp-a', 'cp-b'], 'sorted and unique');assert.equal(card.leadNarrative, null);assert.equal(calls.length, 0);
  const again = w.engine.writeQuietSummary(w.id, 1, { startedAt: card.startedAt, endedAt: card.endedAt });
  assert.deepEqual(again, card, 'the same input gives the same card');
  assert.deepEqual(w.engine.quietDecisionList(w.id, { generation: 1 }).summary, card);
  const next = w.engine.quietDecisionList(w.id);assert.equal(next.quietOn, false);
});

test('the dead notification-key history is gone', async () => {
  const { readFile } = await import('node:fs/promises');
  const source = await readFile(path.resolve(import.meta.dirname, '../src/push/service.js'), 'utf8');
  assert.equal(/notificationKeys|push-quiet-notification-history/.test(source), false);
});

// 접근 부족(needs): 기록에 구조화해 남기고, 정책과 대조하고, 사용자가 직접 누른 한 번으로 더하고 다시 시작한다.
test('needs: normalized to four kinds, malformed ones dropped, compared with the policy (read folder, safe command), network and model copy are always manual', async t => {
  const { normalizeNeeds, needsGap, autoAddable } = await import('../src/goals/quiet/needs.js');
  assert.deepEqual(normalizeNeeds([{ kind: 'readFolder', value: ' /a/b ' }, { kind: 'readFolder', value: '/a/b' }, { kind: 'weird', value: 'x' }, { kind: 'network', value: 5 }, null, { kind: 'modelCopy', value: '모델 파일' }]),
    [{ kind: 'readFolder', value: '/a/b' }, { kind: 'modelCopy', value: '모델 파일' }]);
  const w = await world(t), ref = path.join(path.dirname(w.folder), 'rt-needs-ref'), { mkdir } = await import('node:fs/promises');await mkdir(ref, { recursive: true });
  const project = w.get(), needs = [{ kind: 'readFolder', value: ref }, { kind: 'readFolder', value: path.join(w.folder, 'inside') }, { kind: 'safeCommand', value: 'git-status' }, { kind: 'network', value: '패키지 설치' }, { kind: 'modelCopy', value: 'gguf' }];
  assert.deepEqual(needsGap(project, needs).map(n => n.kind), ['readFolder', 'safeCommand', 'network', 'modelCopy'], 'a folder inside the work folder needs nothing');
  project.autonomyPolicy.readFolders = [ref];project.autonomyPolicy.tools.safeCommands = ['git-status'];
  assert.deepEqual(needsGap(project, needs).map(n => n.kind), ['network', 'modelCopy']);
  assert.deepEqual([autoAddable(needs[0]), autoAddable(needs[2]), autoAddable({ kind: 'safeCommand', value: 'nope' }), autoAddable(needs[3]), autoAddable(needs[4])], [true, true, false, false, false]);
});

test('an access_denied record keeps its needs with covered and auto marks; "add and restart" turns quiet off, adds the read folder and the safe command, turns quiet on and resumes the skipped goal', async t => {
  const w = await world(t), ref = path.join(path.dirname(w.folder), 'rt-needs-ref2'), { mkdir } = await import('node:fs/promises');await mkdir(ref, { recursive: true });
  on(w);
  const run = await w.engine.createRun({ projectId: w.id, sessionId: w.seats.worker.id, decisionFlow: false, goal: '막힌 일', criteria: [{ id: 'c', label: '확인', type: 'actor' }] });
  const stored = w.engine.run(run.id);stored.status = 'skipped';w.store.put('runs', stored);
  const row = w.rec({ kind: 'access_denied', decidedBy: 'lead', followUp: 'resume', summary: '접근 부족으로 건너뜀', goalTitle: '막힌 일', runId: run.id,
    needs: [{ kind: 'readFolder', value: ref }, { kind: 'safeCommand', value: 'git-status' }, { kind: 'modelCopy', value: '모델 파일 복사' }] });
  assert.deepEqual(row.needs.map(n => n.kind), ['readFolder', 'safeCommand', 'modelCopy']);
  const listed = w.engine.quietDecisionList(w.id, { group: 'resume' }).items[0].needs;
  assert.deepEqual(listed.map(n => [n.kind, n.covered, n.auto]), [['readFolder', false, true], ['safeCommand', false, true], ['modelCopy', false, false]]);
  // 사용자 클릭이 아닌 호출은 거절한다
  await assert.rejects(() => w.engine.addNeedsAndRestart(w.id, row.id, { viaChat: true }), error => error.status === 403);
  await assert.rejects(() => w.engine.addNeedsAndRestart(w.id, row.id, { quietLead: true }), error => error.status === 403);
  const { PUBLIC_ACTOR, actorOf } = await import('../src/core/actor.js');
  await assert.rejects(() => w.engine.addNeedsAndRestart(w.id, row.id, { actor: PUBLIC_ACTOR }), error => error.status === 403, 'an unverified public request cannot widen access');
  assert.deepEqual(w.get().autonomyPolicy.readFolders ?? [], [], 'nothing changed after the refusals');
  assert.equal(w.get().quietMode.enabled, true);
  const done = await w.engine.addNeedsAndRestart(w.id, row.id, { actor: actorOf({ publicReq: true, verified: true }) });
  assert.equal(done.policyChanged, true);assert.equal(done.restarted, true);assert.deepEqual(done.manual.map(n => n.kind), ['modelCopy']);
  const project = w.get();
  assert.equal(project.quietMode.enabled, true, 'quiet is on again');assert.ok(project.quietMode.generation >= 2, 'a new quiet period');
  assert.deepEqual(project.autonomyPolicy.readFolders, [await (await import('node:fs/promises')).realpath(ref)]);
  assert.ok(project.autonomyPolicy.tools.safeCommands.includes('git-status'));
  assert.ok(['resumed', 'left_paused'].includes(done.resolution.result), JSON.stringify(done.resolution));
  assert.notEqual(w.engine.run(run.id).status, 'skipped');
  await assert.rejects(() => w.engine.addNeedsAndRestart(w.id, row.id, {}), error => error.status === 409, 'a record is processed once');
  assert.equal(w.engine.quietDecisionList(w.id, { generation: 1 }).items.find(i => i.id === row.id)?.needs.every(n => n.covered || !n.auto), true);
});

// 결함 29·30: 총괄이 값 뒤에 「 · 설명」을 붙인 실제 모양. 설명을 떼어 폴더는 정책에 더해지고, 더할 수 없는 명령은 진짜 이유(옵션 거절)를 보인다.
test('needs carrying a " · note" after the value: the folder is added to the policy and quiet is on again, and the command that cannot be added shows its real reason (not "one line")', async t => {
  const w = await world(t), ref = path.join(path.dirname(w.folder), 'rt-needs-ref3'), { mkdir, realpath } = await import('node:fs/promises');await mkdir(ref, { recursive: true });
  on(w);
  const run = await w.engine.createRun({ projectId: w.id, sessionId: w.seats.worker.id, decisionFlow: false, goal: '막힌 일', criteria: [{ id: 'c', label: '확인', type: 'actor' }] });
  const stored = w.engine.run(run.id);stored.status = 'skipped';w.store.put('runs', stored);
  const row = w.rec({ kind: 'access_denied', decidedBy: 'lead', followUp: 'resume', summary: '접근 부족으로 건너뜀', goalTitle: '막힌 일', runId: run.id,
    needs: [{ kind: 'readFolder', value: `${ref} · 전역 패키지 유무 확인, 읽기만` }, { kind: 'allowedCommand', value: '/opt/homebrew/bin/node --test /tmp/x/test/ · v4 시험 첫 실행, 오프라인' }, { kind: 'modelCopy', value: 'data://x' }] });
  const item = w.engine.quietNeedItems(w.get())[0];
  assert.ok(item?.options.length, 'the folder can be added: a button exists');
  assert.doesNotMatch(item.detail, /한 줄\(공백 하나 간격\)/, 'the real reason is shown, not the one-line message');
  assert.match(item.detail, /--test/, 'the rejected option is named');
  const { actorOf } = await import('../src/core/actor.js');
  const done = await w.engine.addNeedsAndRestart(w.id, row.id, { actor: actorOf({ publicReq: true, verified: true }) });
  assert.equal(done.policyChanged, true);
  assert.deepEqual(w.get().autonomyPolicy.readFolders, [await realpath(ref)], 'the folder is in the policy');
  assert.equal(w.get().quietMode.enabled, true, 'quiet is on again');
  assert.deepEqual(done.manual.map(n => n.kind).sort(), ['modelCopy'], 'the node command is a development tool: in a Codex project the sandbox decides, so it is not left over');
});

test('a read folder that does not exist yet does not block the other needs: it is returned as manual with the reason, the existing folder is added and quiet is on again', async t => {
  const w = await world(t), ref = path.join(path.dirname(w.folder), 'rt-needs-ref4'), { mkdir, realpath } = await import('node:fs/promises');await mkdir(ref, { recursive: true });
  on(w);
  const run = await w.engine.createRun({ projectId: w.id, sessionId: w.seats.worker.id, decisionFlow: false, goal: '막힌 일', criteria: [{ id: 'c', label: '확인', type: 'actor' }] });
  const stored = w.engine.run(run.id);stored.status = 'skipped';w.store.put('runs', stored);
  const missing = path.join(path.dirname(w.folder), 'rt-needs-not-there-yet');
  const row = w.rec({ kind: 'access_denied', decidedBy: 'lead', followUp: 'resume', summary: '접근 부족으로 건너뜀', goalTitle: '막힌 일', runId: run.id, needs: [{ kind: 'readFolder', value: ref }, { kind: 'readFolder', value: missing }] });
  const { actorOf } = await import('../src/core/actor.js');
  const done = await w.engine.addNeedsAndRestart(w.id, row.id, { actor: actorOf({ publicReq: true, verified: true }) });
  assert.deepEqual(w.get().autonomyPolicy.readFolders, [await realpath(ref)]);
  assert.equal(w.get().quietMode.enabled, true);
  assert.deepEqual(done.manual.map(n => [n.kind, n.value === missing, /아직 없습니다/.test(n.note)]), [['readFolder', true, true]]);
});

test('the lead reply may carry needs: validateLead keeps well-formed ones and the prompt asks for them', async () => {
  const { validateLead } = await import('../src/goals/quiet/delegate/protocol.js');
  const { leadPrompt } = await import('../src/goals/quiet/delegate/prompts.js');
  const options = [{ id: 'skip' }];
  const ok = validateLead({ choice: 'skip', rationale: '접근 부족', hardStop: null, needs: [{ kind: 'readFolder', value: '/x/y' }, { kind: 'bad', value: 'z' }] }, { options, questions: null });
  assert.deepEqual(ok.value.needs, [{ kind: 'readFolder', value: '/x/y' }]);
  assert.deepEqual(validateLead({ choice: 'skip', rationale: 'r' }, { options, questions: null }).value.needs, []);
  assert.match(leadPrompt({ autonomyPolicy: {} }, { kind: 'x', options: [{ id: 'skip' }] }), /needs/);
});

test('the loop skip for missing access records the lead proposal needs on the access_denied row', async t => {
  const w = await world(t);on(w);
  const run = await w.engine.createRun({ projectId: w.id, sessionId: w.seats.worker.id, decisionFlow: false, goal: '막힌 일', criteria: [{ id: 'c', label: '확인', type: 'actor' }] });
  const stored = w.engine.run(run.id);stored.status = 'blocked';stored.reason = '읽기 폴더가 허용되지 않았습니다';w.store.put('runs', stored);
  let finished = false;
  w.engine.quietLoopAccessSkip({ projectId: w.id, generation: 1, evidence: new Set(), item: { runId: run.id } }, w.engine.run(run.id),
    { rationale: '대안 없음', needs: [{ kind: 'readFolder', value: '/x/y' }] }, [], '막힌 일', () => { finished = true; });
  assert.equal(finished, true);
  const [row] = w.engine.quietDecisionList(w.id, { group: 'resume' }).items;
  assert.equal(row.kind, 'access_denied');assert.deepEqual(row.needs.map(n => [n.kind, n.value]), [['readFolder', '/x/y']]);
});

// 재발 방지: 결정 프롬프트가 허용된 접근과 사용자의 최신 지시를 알고, 보류된 계획은 이유가 바뀌면 다시 올라오고, 멈춘 상태가 보이고, 같은 목표의 재실행이 반복으로 세어지지 않는다.
const chatRow = (w, text, at) => w.store.put('deliveries', { id: `chat-${at}`, kind: 'user_chat', projectId: w.id, status: 'succeeded', createdAt: at, userText: text, attempts: [] });
test('the decision prompts list the allowed access (read folders, commands, network) with the policy revision, and the recent user instructions, so an old blocked record cannot override them', async t => {
  const { leadPrompt, reviewerPrompt } = await import('../src/goals/quiet/delegate/prompts.js');
  const w = await world(t);on(w);
  const project = w.get();project.autonomyPolicy = { ...project.autonomyPolicy, revision: 2, updatedAt: 1_000_000, readFolders: ['/ref/labproj'], tools: { writeInFolder: true, safeCommands: ['git-status'], testCommands: [] } };
  w.store.put('projects', project);
  chatRow(w, '읽기 폴더 승인합니다 password=hunter2', 2_000_000);chatRow(w, '모델은 이미 복사했습니다', 2_000_100);
  const notes = w.engine.quietUserNotes(w.get());
  assert.equal(notes.length, 2);assert.equal(JSON.stringify(notes).includes('hunter2'), false, 'secrets are masked');
  const lead = leadPrompt(w.get(), { kind: 'x', options: [{ id: 'later' }] }, { userNotes: notes }), review = reviewerPrompt(w.get(), { kind: 'x', options: [] }, {}, 1, { userNotes: notes });
  for (const prompt of [lead, review]) {
    assert.match(prompt, /"readFolders":\["\/ref\/labproj"\]/);assert.match(prompt, /"safeCommands":\["git-status"\]/);assert.match(prompt, /"revision":2/);
    assert.match(prompt, /최근 사용자 지시·승인/);assert.match(prompt, /모델은 이미 복사했습니다/);assert.match(prompt, /옛 막힘 기록보다 앞섭니다/);
  }
  assert.doesNotMatch(leadPrompt(w.get(), { kind: 'x', options: [{ id: 'later' }] }), /최근 사용자 지시/, 'no notes, no block');
});

test('a goal started from the plan carries the allowed access and the recent user instructions in its text', async t => {
  const w = await world(t);on(w);
  const bare = w.engine.goalAccessContext(w.get());
  assert.match(bare, /node --check/, 'in quiet mode the only line without read folders, commands or instructions is the syntax-check note');assert.doesNotMatch(bare, /읽기만 허용된 폴더|사용자가 승인한 명령|읽을 수 없는 경로|사용자가 대화로/);
  const project = w.get();project.autonomyPolicy.readFolders = ['/ref/a'];project.autonomyPolicy.tools.safeCommands = ['git-status'];w.store.put('projects', project);
  chatRow(w, '모델 사본은 .local/models 에 있습니다', 3_000_000);
  const text = w.engine.goalAccessContext(w.get());
  assert.match(text, /읽기만 허용된 폴더\(쓰기 금지\): \/ref\/a/);assert.doesNotMatch(text, /git-status/, 'default command items are noise for a goal');assert.match(text, /모델 사본은 \.local\/models/);
});

test('a plan the lead deferred is raised again when the policy revision changes or the user writes in the chat; the loop marker for the plan item is cleared; a deferral with nothing active shows as stalled after 10 minutes and the mark clears when work resumes', async t => {
  const w = await world(t);on(w);
  const project = w.get();project.intake.planDeferred = { digest: 'd', at: w.tick(0), policyRevision: 1 };
  if (!(project.intake.goalChoices || []).some(c => c.status === 'proposed')) { project.intake.firstGoals = [...(project.intake.firstGoals || []), { title: '남은 후보', description: '아직 결정할 일' }];project.intake.goalChoices = [...(project.intake.goalChoices || []), { id: 'held-candidate', index: project.intake.firstGoals.length - 1, status: 'proposed' }]; }      // 결정할 후보가 남아 있어야 보류가 유지된다
  project.quietLoopHandled = { generation: 1, keys: { 'intake:p:plan@abc': true, 'confirm:r@x': true } };w.store.put('projects', project);
  w.engine.quietDeferredTick(w.get());
  assert.deepEqual(Object.keys(w.get().quietLoopHandled.keys), ['intake:p:plan@abc', 'confirm:r@x'], 'nothing changed yet: not raised');
  const p2 = w.get();p2.autonomyPolicy.revision = 2;p2.autonomyPolicy.updatedAt = w.tick(1000);w.store.put('projects', p2);
  w.engine.quietDeferredTick(w.get());
  assert.deepEqual(Object.keys(w.get().quietLoopHandled.keys), ['confirm:r@x'], 'a policy change re-raises the deferred plan item only');
  const again = w.get();again.quietLoopHandled.keys['intake:p:plan@abc'] = true;w.store.put('projects', again);
  w.engine.quietDeferredTick(w.get());
  assert.deepEqual(Object.keys(w.get().quietLoopHandled.keys).sort(), ['confirm:r@x', 'intake:p:plan@abc'], 'the same revision is not raised twice');
  chatRow(w, '진행하세요', w.tick(1000));
  w.engine.quietDeferredTick(w.get());
  assert.deepEqual(Object.keys(w.get().quietLoopHandled.keys), ['confirm:r@x'], 'a new user message re-raises it once more');
  // 멈춤 표시: 진행 중 목표가 없고 보류만 남음
  assert.equal(w.get().quietStall?.shown, false);assert.equal(projectSummary(w.get()).quietStall, undefined, 'not shown before 10 minutes');
  w.tick(11 * 60_000);w.engine.quietDeferredTick(w.get());
  assert.equal(w.get().quietStall.shown, true);assert.match(projectSummary(w.get()).quietStall.reason, /보류된 계획/);
  const run = await w.engine.createRun({ projectId: w.id, sessionId: w.seats.worker.id, decisionFlow: false, goal: '일', criteria: [{ id: 'c', label: '확인', type: 'actor' }] });
  assert.ok(run);w.engine.quietDeferredTick(w.get());
  assert.equal(w.get().quietStall, undefined, 'an active goal clears the stall mark');
  off(w);assert.equal(projectSummary(w.get()).quietStall, undefined);
});

test('a goal skipped for missing access is not counted as repeated once the policy changed or the user wrote after the skip', async t => {
  const w = await world(t);on(w);
  const run = await w.engine.createRun({ projectId: w.id, sessionId: w.seats.worker.id, decisionFlow: false, goal: '막힌 일', criteria: [{ id: 'c', label: '확인', type: 'actor' }] });
  assert.equal(w.engine.accessChangedSince(w.get(), run), false, 'no access_denied record, nothing to compare');
  w.tick(10);w.rec({ kind: 'access_denied', decidedBy: 'lead', followUp: 'resume', summary: '접근 부족', runId: run.id });
  assert.equal(w.engine.accessChangedSince(w.get(), run), false, 'nothing changed after the skip');
  const p = w.get();p.autonomyPolicy.updatedAt = w.tick(10);w.store.put('projects', p);
  assert.equal(w.engine.accessChangedSince(w.get(), run), true, 'a policy change after the skip');
  const q = w.get();q.autonomyPolicy.updatedAt = 1;w.store.put('projects', q);
  chatRow(w, '허용했습니다', w.tick(10));
  assert.equal(w.engine.accessChangedSince(w.get(), run), true, 'a user message after the skip');
});

test('a goal skipped for missing access can be split: the lead splitTo becomes new goal candidates the plan loop picks up (plan raised again, record written); without splitTo nothing changes', async t => {
  const { validateLead } = await import('../src/goals/quiet/delegate/protocol.js');
  const ok = validateLead({ choice: 'stop', rationale: 'r', hardStop: null, splitTo: [{ title: '준비 정리', description: '읽기만으로 가능' }, { title: '', description: 'x' }, 'bad'] }, { options: [{ id: 'stop' }], questions: null });
  assert.deepEqual(ok.value.splitTo, [{ title: '준비 정리', description: '읽기만으로 가능' }]);
  assert.deepEqual(validateLead({ choice: 'stop', rationale: 'r' }, { options: [{ id: 'stop' }], questions: null }).value.splitTo, []);
  const w = await world(t);on(w);
  const project = w.get();project.quietLoopHandled = { generation: 1, keys: { 'intake:p:plan@abc': true } };project.intake.planDeferred = { digest: 'd', at: 1 };w.store.put('projects', project);
  const run = await w.engine.createRun({ projectId: w.id, sessionId: w.seats.worker.id, decisionFlow: false, goal: '측정', criteria: [{ id: 'c', label: '확인', type: 'actor' }] });
  const stored = w.engine.run(run.id);stored.status = 'blocked';stored.reason = '셸 거절';w.store.put('runs', stored);
  const ctx = { projectId: w.id, generation: 1, evidence: new Set(), item: { runId: run.id } };
  w.engine.quietLoopAccessSkip(ctx, w.engine.run(run.id), { rationale: '셸 없음', needs: [], splitTo: [] }, [], '측정', () => {});
  assert.equal(w.get().intake.firstGoals.length, 0, 'no split, no candidates');
  const run2 = await w.engine.createRun({ projectId: w.id, sessionId: w.seats.worker.id, decisionFlow: false, goal: '측정 2', criteria: [{ id: 'c', label: '확인', type: 'actor' }] });
  const s2 = w.engine.run(run2.id);s2.status = 'blocked';s2.reason = '셸 거절';w.store.put('runs', s2);
  w.engine.quietLoopAccessSkip({ ...ctx, item: { runId: run2.id } }, w.engine.run(run2.id), { rationale: '셸 없음', needs: [], splitTo: [{ title: '준비만 하기', description: '읽기·기록만' }] }, [], '측정 2', () => {});
  const after = w.get();
  assert.deepEqual(after.intake.firstGoals.map(g => g.title), ['준비만 하기']);
  assert.equal(after.intake.goalChoices.at(-1).status, 'proposed');assert.equal(after.intake.planApprovalRequired, true);assert.equal(after.intake.planDeferred, null);
  assert.deepEqual(Object.keys(after.quietLoopHandled.keys), [], 'the plan item is picked up again by the loop');
  const rows = w.engine.quietDecisionList(w.id, {}).items;
  assert.ok(rows.some(r => r.kind === 'scope_choice' && /하위 작업 1개/.test(r.summary)));
  assert.ok(rows.some(r => r.kind === 'access_denied'));
});

test('an idle quiet project (for example no progress) shows as stalled after 10 minutes, with the idle reason; the mark goes away when it runs again or quiet is off', async t => {
  const w = await world(t);on(w);
  const project = w.get();project.quietMode.state = 'idle';project.quietMode.idleReason = '연속 무진척';w.store.put('projects', project);
  w.engine.quietStallTick(w.get());
  assert.equal(w.get().quietStall.shown, false);assert.equal(projectSummary(w.get()).quietStall, undefined);
  w.tick(11 * 60_000);w.engine.quietStallTick(w.get());
  assert.equal(projectSummary(w.get()).quietStall.reason, '진척 없는 목표가 이어져 쉬고 있습니다', 'the plain sentence, not the internal reason code');assert.equal(projectSummary(w.get()).quietStall.kind, 'stall');
  const running = w.get();running.quietMode.state = 'running';running.quietMode.idleReason = null;w.store.put('projects', running);
  w.engine.quietDeferredTick(w.get());
  assert.equal(w.get().quietStall, undefined, 'running again clears it');
  const idle2 = w.get();idle2.quietMode.state = 'idle';idle2.quietMode.idleReason = '이유';idle2.quietStall = { since: 1, reason: '이유', shown: true };w.store.put('projects', idle2);
  off(w);w.engine.quietStallTick(w.get());
  assert.equal(w.get().quietStall, undefined);
});

// 임시 완료(사용자 확인 대기): 방해금지 중 사용자가 정한 확인만 남은 목표는 「임시 완료」로 닫고 진척으로 센다. 아침에 확인하면 정식 완료, 거절하면 다시 연다.
async function provisionalGoal(w, n) {
  const seat = n === 1 ? w.seats.worker : await w.engine.createSession({ provider: 'codex', cwd: w.folder, mode: 'workspace-write', role: 'actor', name: `실행 ${n}` });
  const run = await w.engine.createRun({ projectId: w.id, sessionId: seat.id, decisionFlow: false, goal: `확인 목표 ${n}`, criteria: [{ id: 'c', label: '확인', type: 'actor' }] });
  const stored = w.engine.run(run.id);
  Object.assign(stored, { status: 'awaiting_user', reason: '결과 확인 대기', iteration: 1, createdAt: 100 + n, criteria: [{ id: 's', type: 'actor', label: '실행 결과', status: 'passed', origin: { kind: 'system_result' }, evidence: [] },
    { id: 'm', type: 'manual', label: '사용자가 결과를 확인하고 완료로 정한다', status: 'pending', evidence: [] }] });
  const delivery = { id: `res-${n}`, kind: 'work', runId: run.id, version: stored.version, projectId: w.id, sessionId: seat.id, status: 'succeeded', createdAt: 100 + n, result: '결과', attempts: [] };
  w.store.put('deliveries', delivery);stored.lastDeliveryId = delivery.id;
  w.store.put('runs', stored);
  return { run: stored, item: { id: `confirm:${run.id}:i1:m`, kind: 'confirm', runId: run.id, criterionId: 'm', resultId: delivery.id } };
}
test('three confirm-completion goals handled in quiet mode become three provisional completions: no idle, counted as progress, listed for the morning', async t => {
  const w = await world(t);on(w);
  const made = [await provisionalGoal(w, 1), await provisionalGoal(w, 2), await provisionalGoal(w, 3)];
  for (const { item } of made) await w.engine.runQuietItem(w.id, item, 1, { controller: new AbortController() });
  const rows = w.engine.quietDecisionList(w.id, { group: 'confirm' }).items.filter(r => r.kind === 'provisional_done');
  assert.equal(rows.length, 3);assert.match(rows[0].summary, /임시 완료\(사용자 확인 대기\)/);assert.equal(rows[0].kindLabel, '임시 완료');
  for (const { run } of made) { const saved = w.engine.run(run.id);assert.equal(saved.status, 'awaiting_user', 'it is still waiting for the user, not formally completed');assert.ok(saved.provisionalDone, 'marked as provisional');assert.notEqual(saved.status, 'skipped'); }
  const runs = w.store.all('runs').filter(r => r.projectId === w.id);
  assert.equal(w.engine.quietIdleCheck(w.get(), runs), false, 'three provisional completions are progress, not "no progress"');
  assert.notEqual(w.get().quietMode.state, 'idle');
  // 앞의 두 건이 건너뜀이어도 임시 완료가 끼면 무진척이 아니다
  const skipped = runs.slice(0, 2).map((r, i) => ({ ...r, id: `s${i}`, status: 'skipped', provisionalDone: undefined, createdAt: i }));
  assert.equal(w.engine.quietIdleCheck(w.get(), [...skipped, runs[2]]), false);
  assert.equal(w.engine.quietIdleCheck(w.get(), [...skipped, { ...skipped[0], id: 's3', createdAt: 5 }]), true, 'three skipped in a row still rest');
  off(w);
  const card = w.engine.quietDecisionList(w.id, {}).summary;
  assert.equal(card.counts.provisionalOpen, 3, 'the summary card says how many results wait for confirmation');
});

test('in the morning the user confirms a provisional completion (formal completion) or rejects it (the goal is reopened with the reason); only the user, only with quiet off', async t => {
  const w = await world(t);on(w);
  const a = await provisionalGoal(w, 1), b = await provisionalGoal(w, 2);
  await w.engine.runQuietItem(w.id, a.item, 1, { controller: new AbortController() });await w.engine.runQuietItem(w.id, b.item, 1, { controller: new AbortController() });
  const rows = w.engine.quietDecisionList(w.id, { group: 'confirm' }).items.filter(r => r.kind === 'provisional_done');
  const rowOf = run => rows.find(r => r.runId === run.id);
  await assert.rejects(() => w.engine.resolveQuietDecision(w.id, rowOf(a.run).id, { action: 'confirm' }), error => error.status === 409, 'quiet is still on');
  off(w);
  await assert.rejects(() => w.engine.resolveQuietDecision(w.id, rowOf(a.run).id, { action: 'confirm' }, { viaChat: true }), error => error.status === 403);
  await assert.rejects(() => w.engine.resolveQuietDecision(w.id, rowOf(b.run).id, { action: 'reject', note: '  ' }), error => error.status === 400, 'a rejection needs a reason');
  const confirmed = await w.engine.resolveQuietDecision(w.id, rowOf(a.run).id, { action: 'confirm' });
  assert.equal(confirmed.resolution.action, 'completed');assert.equal(w.engine.run(a.run.id).status, 'completed', 'formal completion');assert.equal(w.engine.run(a.run.id).provisionalDone, undefined);
  const rejected = await w.engine.resolveQuietDecision(w.id, rowOf(b.run).id, { action: 'reject', note: '결과 파일 이름이 다릅니다' });
  assert.equal(rejected.resolution.action, 'reopened');
  const reopened = w.engine.run(b.run.id);
  assert.notEqual(reopened.status, 'completed');assert.notEqual(reopened.status, 'awaiting_user', 'the goal is working again');
  await assert.rejects(() => w.engine.resolveQuietDecision(w.id, rowOf(a.run).id, { action: 'confirm' }), error => error.status === 409, 'processed once');
});

test('a provisional completion does not hold the project slot (a new goal can start, quiet on or off); rejecting while another goal runs waits and reopens when that goal ends', async t => {
  const w = await world(t);on(w);
  const a = await provisionalGoal(w, 1);
  assert.match(w.engine.startBusyReason({ projectId: w.id }) || '', /다른 목표가 실행 중/, 'a plain awaiting_user goal still holds the slot');
  await w.engine.runQuietItem(w.id, a.item, 1, { controller: new AbortController() });
  assert.ok(w.engine.run(a.run.id).provisionalDone);
  assert.equal(w.engine.startBusyReason({ projectId: w.id }), null, 'a provisional completion does not hold the slot while quiet is on');
  off(w);
  assert.equal(w.engine.startBusyReason({ projectId: w.id }), null, 'nor after quiet is turned off');
  // another goal runs in the same project
  const b = await provisionalGoal(w, 2);
  const live = w.engine.run(b.run.id);live.status = 'running';delete live.reason;w.store.put('runs', live);
  assert.match(w.engine.startBusyReason({ projectId: w.id }) || '', /다른 목표가 실행 중/);
  const row = w.engine.quietDecisionList(w.id, { group: 'confirm' }).items.find(r => r.kind === 'provisional_done' && r.runId === a.run.id);
  const waiting = await w.engine.resolveQuietDecision(w.id, row.id, { action: 'reject', note: '다시 해 주세요' });
  assert.equal(waiting.resolution.action, 'reopen_waiting');
  assert.equal(w.engine.run(a.run.id).status, 'awaiting_user', 'it does not reopen while the other goal runs');
  assert.ok(w.engine.run(a.run.id).reopenPending);
  w.engine.provisionalReopenTick();await new Promise(r => setTimeout(r, 30));
  assert.equal(w.engine.run(a.run.id).status, 'awaiting_user', 'still waiting on the tick');
  const done = w.engine.run(b.run.id);done.status = 'completed';w.store.put('runs', done);
  w.engine.provisionalReopenTick();
  for (let i = 0; i < 100 && w.engine.reopenJobs?.size; i++) await new Promise(r => setTimeout(r, 20));
  const reopened = w.engine.run(a.run.id);
  assert.notEqual(reopened.status, 'awaiting_user', 'reopened once the other goal ended');assert.equal(reopened.reopenPending, undefined);assert.equal(reopened.provisionalDone, undefined);
  const after = w.engine.quietDecisionList(w.id, { group: 'confirm' }).items.find(r => r.id === row.id);
  assert.equal(after.resolution.action, 'reopened');
});

test('records that ask for the same access show as one card, and one click handles the others too', async t => {
  const w = await world(t), ref = path.join(path.dirname(w.folder), 'rt-needs-ref5'), { mkdir } = await import('node:fs/promises');await mkdir(ref, { recursive: true });
  on(w);
  for (let i = 0; i < 3; i++) w.rec({ kind: 'access_denied', decidedBy: 'lead', followUp: 'none', summary: `접근 부족 ${i}`, goalTitle: `막힌 일 ${i}`, needs: [{ kind: 'readFolder', value: `${ref} · 설명 ${i}` }] });
  assert.equal(w.engine.quietNeedItems(w.get()).length, 1, 'one card for the same access');
  const { actorOf } = await import('../src/core/actor.js');
  const item = w.engine.quietNeedItems(w.get())[0];
  await w.engine.addNeedsAndRestart(w.id, item.quietRecordId, { actor: actorOf({ publicReq: true, verified: true }) });
  assert.equal(w.engine.quietNeedItems(w.get()).length, 0, 'the duplicates are closed by the same click');
});

// 결함 37: 목표 본문의 앱 맥락 블록과 총괄 정책 요약이 사용자가 켠 셸·쓰기 폴더를 그대로 알려 준다(허용을 금지로 바꿔 전하지 않는다).
test('the goal context block and the lead policy summary state the enabled shell scopes and write folders, and drop the "code is not allowed" lines when the work-folder shell is on', async t => {
  const w = await world(t);on(w);
  const off = w.engine.goalAccessContext(w.get());
  assert.match(off, /코드 실행은 허용되지 않습니다/);assert.doesNotMatch(off, /허용됨 — 작업 폴더 셸/, 'off by default: the old guidance stays');
  w.engine.setProjectQuietMode(w.id, false);
  const out = path.join(path.dirname(w.folder), 'rt-ctx-out');
  await w.engine.setAutonomyPolicy(w.id, { expectedRevision: w.get().autonomyPolicy.revision, shell: { workFolder: true, network: true, localServer: true }, writeFolders: [out] });
  w.engine.setProjectQuietMode(w.id, true);
  const text = w.engine.goalAccessContext(w.get());
  assert.match(text, /허용됨 — 작업 폴더 셸: .*git push·작업 폴더 밖 쓰기·삭제 계열·비밀 폴더·읽기 제외 경로·sudo는 계속 막습니다/);
  assert.match(text, /허용됨 — 네트워크 허용/);assert.match(text, /허용됨 — 127\.0\.0\.1 서버 허용/);assert.match(text, new RegExp(`허용됨 — 추가 쓰기 폴더.*${out}`));
  assert.doesNotMatch(text, /코드 실행은 허용되지 않습니다|명령을 하나씩 따로 내세요/);assert.match(text, /node·python 실행/);
  const { leadPrompt } = await import('../src/goals/quiet/delegate/prompts.js');
  const prompt = leadPrompt(w.get(), { id: 'x', kind: 'decision', title: 't', options: [{ id: 'a' }], questions: null }, { options: [{ id: 'a' }] });
  assert.match(String(prompt), /"shell":\{"workFolder":true,"network":true,"localServer":true\}/);assert.match(String(prompt), /shellScope/);
});
