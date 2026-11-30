import test from 'node:test';
import assert from 'node:assert/strict';
import { Store } from '../src/core/store.js';
import { Engine } from '../src/engine.js';
import { CliAdapters } from '../src/agents/adapters.js';
import { syncQuietStopState } from '../src/goals/quiet-v2.js';
import { resumesAskAfterRestart } from '../src/goals/quiet/run-policy.js';
import { effectiveAuto } from '../src/goals/autopilot/common.js';

// 구조 개선 6번: 한가한 tick의 프로젝트 행 읽기를 공유 행(peek)으로 바꿔도 결과(저장된 행과 시작한 자동 걸음)는 옛 구현과 같다.
const NOW = Date.UTC(2026, 11, 1, 12);
const Q = (state, extra = {}) => ({ enabled: true, policyRevision: 2, startedAt: NOW - 1000, endedAt: null, state, generation: 3, ...extra });
const CASES = [
  { id: 'plain', autopilot: { mode: 'auto' }, intake: {} },
  { id: 'step', autopilot: { mode: 'step' }, intake: {} },
  { id: 'no-intake', autopilot: { mode: 'auto' } },
  { id: 'stopped', autopilot: { mode: 'auto', stopped: { at: 1, reason: '예산' } }, intake: {} },
  { id: 'asking-plain', autopilot: { mode: 'auto', asking: true }, intake: {} },
  { id: 'asking-quiet', autopilot: { mode: 'auto', asking: true }, intake: {}, quietMode: Q('running') },
  { id: 'quiet-idle-guard', autopilot: { mode: 'auto' }, intake: {}, quietMode: Q('idle', { guardIdle: true, idleReason: '쉼' }) },
  { id: 'quiet-stopped-by-user-sync', autopilot: { mode: 'auto', stoppedByUser: true }, intake: {}, quietMode: Q('running') },
  { id: 'quiet-autopilot-stopped-sync', autopilot: { mode: 'auto', stopped: { at: 1, reason: '멈춤' } }, intake: {}, quietMode: Q('running') },
  { id: 'quiet-latch-clear', autopilot: { mode: 'auto' }, intake: {}, quietMode: Q('stopped_by_user') },
  { id: 'quiet-running', autopilot: { mode: 'auto' }, intake: {}, quietMode: Q('running') }
];
// 옛 구현(공유 행 이전): 모든 후보를 복사본으로 읽고 그 자리에서 고친다.
function oldTick(engine) {
  const candidates = new Map(engine.store.where('projects', 'autopilot.mode', 'auto').map(p => [p.id, p]));
  for (const project of candidates.values()) {
    const ap = engine.autopilotOf(project);
    if (syncQuietStopState(project)) engine.store.put('projects', project);
    if (!ap || !effectiveAuto(project) || ap.stopped || !project.intake || engine.autoRunning.has(project.id) || (project.quietMode?.state === 'idle' && project.quietMode.guardIdle === true)) continue;
    if (ap.asking && resumesAskAfterRestart(project)) { ap.asking = false;engine.store.put('projects', project); }
    if (ap.asking) {
      ap.asking = false;
      ap.stopped = { at: engine.now(), reason: '서버가 다시 시작돼 남은 일 확인이 중단됐습니다.', hint: '「이어서 자동 진행」을 누르면 다시 확인합니다.' };
      engine.store.put('projects', project);
      continue;
    }
    engine.autoRunning.add(project.id);
    engine.autoAdvance(project.id);
  }
}
// 저장 행 비교에서 문장 옆의 키(…Msg)는 뺀다: 옛 구현은 문장만 적었다.
const sentences = store => JSON.stringify(store.all('projects'), (key, value) => (key.endsWith('Msg') ? undefined : value));
function world(t) {
  const store = new Store(), adapters = new CliAdapters();adapters.deliver = async () => { throw new Error('no model calls'); };
  const engine = new Engine(store, { adapters, now: () => NOW }), started = [];
  t.after(async () => { await engine.shutdown().catch(() => {});store.close(); });
  engine.autoAdvance = async id => { started.push(id); };
  for (const c of CASES) store.put('projects', { name: c.id, roles: {}, ...JSON.parse(JSON.stringify(c)) });
  return { store, engine, started };
}

test('autopilotTick on shared rows gives the same stored rows and the same started steps as the old copy-and-edit version for every project shape', async t => {
  const fresh = world(t), old = world(t);
  fresh.engine.autopilotTick();oldTick(old.engine);
  assert.deepEqual(fresh.started, old.started);
  assert.ok(fresh.started.length > 0, 'some project actually advances');
  assert.equal(sentences(fresh.store), sentences(old.store));
  fresh.engine.autoRunning.clear();old.engine.autoRunning.clear();fresh.started.length = 0;old.started.length = 0;
  fresh.engine.autopilotTick();oldTick(old.engine);      // 두 번째 tick(고쳐진 뒤)도 같다
  assert.deepEqual(fresh.started, old.started);assert.equal(sentences(fresh.store), sentences(old.store));
});

test('an idle autopilotTick does not copy project rows (nothing to change means no parse of the large rows)', async t => {
  const w = world(t);
  const big = w.store.get('projects', 'quiet-running');big.notes = '가'.repeat(240000);w.store.put('projects', big);
  w.engine.autopilotTick();w.engine.autoRunning.clear();
  let gets = 0;const get = w.store.get.bind(w.store);w.store.get = (...a) => { gets++;return get(...a); };
  const rows = w.store.where.bind(w.store);let wheres = 0;w.store.where = (...a) => { wheres++;return rows(...a); };
  w.engine.autopilotTick();
  assert.equal(wheres, 0, 'candidates come from the shared index read');assert.equal(gets, 0, 'no copy is made when the sync has nothing to write');
});

test('quietLoopTick on shared rows starts the same item as the old copy-based read and never changes a project row', async t => {
  const run = async fromPeek => {
    const w = world(t), started = [];
    const project = w.store.get('projects', 'quiet-running');project.quietMode.generation = 3;w.store.put('projects', project);
    const items = [{ id: 'access:1', kind: 'access', projectId: 'quiet-running', here: true, info: false, quietRecordId: 'k1', title: 'x' }];
    w.engine.collectDecisionsShared = () => ({ items });w.engine.runQuietItem = async (id, item) => { started.push([id, item.id]); };w.engine.quietDesiredDiff = () => {};
    if (!fromPeek) w.store.peekWhere = (table, field, v) => w.store.where(table, field, v);      // 옛 방식: 복사본으로 읽는다
    const before = JSON.stringify(w.store.all('projects'));
    w.engine.quietLoopTick();await Promise.all([...w.engine.quietLoopJobs.values()].map(j => j.promise));
    return { started, changed: JSON.stringify(w.store.all('projects')) !== before };
  };
  const fresh = await run(true), old = await run(false);
  assert.deepEqual(fresh, old);assert.deepEqual(fresh.started, [['quiet-running', 'access:1']]);
});

test('quietGuardTick idle handling on shared rows gives the same stored projects as the in-place version across the stall timeline', async t => {
  const build = () => {
    const w = world(t);
    for (const [id, reason, stall] of [['q-rest', '남은 일 없음', undefined], ['q-stall', '연속 무진척입니다', undefined], ['q-shown', '연속 무진척입니다', { since: NOW - 11 * 60_000, reason: '연속 무진척', shown: false, kind: 'stall' }], ['q-run', undefined, { since: 1, reason: 'x', shown: true, kind: 'stall' }], ['q-off', undefined, { since: 1, reason: 'x', shown: true, kind: 'stall' }]]) {
      const base = { id, name: id, autopilot: { mode: 'auto' }, intake: {}, roles: {} };
      w.store.put('projects', id === 'q-off' ? { ...base, ...(stall ? { quietStall: stall } : {}) } : { ...base, quietMode: Q(id === 'q-run' ? 'running' : 'idle', reason ? { idleReason: reason } : {}), ...(stall ? { quietStall: stall } : {}) });
    }
    return w;
  };
  const fresh = build(), old = build();
  old.store.peekWhere = (table, field, v) => old.store.where(table, field, v);old.engine.quietStallCheck = p => old.engine.quietStallTick(p);      // 옛 방식: 복사본으로 읽고 그 자리에서 고친다
  for (const step of [0, 12 * 60_000]) {
    for (const w of [fresh, old]) w.engine.now = () => NOW + step;
    fresh.engine.quietGuardTick();old.engine.quietGuardTick();
    assert.equal(JSON.stringify(fresh.store.all('projects').filter(p => p.id.startsWith('q-'))), JSON.stringify(old.store.all('projects').filter(p => p.id.startsWith('q-'))), `after +${step}ms`);
  }
  assert.ok(fresh.store.get('projects', 'q-stall').quietStall?.shown === true, 'the warning shows after ten minutes');
});

test('chatActionsTick and chatBundleEnrichTick read meta rows by kind as shared rows and handle the same rows as before', async t => {
  const run = async old => {
    const w = world(t), tried = [], enriched = [];
    for (const [id, status] of [['a1', 'waiting'], ['a2', 'pending_click'], ['a3', 'waiting'], ['a4', 'done']]) w.store.put('meta', { id, kind: 'chat-action', projectId: 'plain', status });
    for (const [id, enrich, status] of [['b1', 'pending', 'open'], ['b2', 'pending', 'closed'], ['b3', 'none', 'open']]) w.store.put('meta', { id, kind: 'chat-bundle', projectId: 'plain', enrich, status, at: NOW });
    w.engine.tryChatAction = async row => { tried.push(row.id); };w.engine.enrichBundle = async id => { enriched.push(id); };
    if (old) w.store.peekWhere = (table, field, v) => w.store.where(table, field, v);
    await w.engine.chatActionsTick();await w.engine.chatBundleEnrichTick();
    return { tried, enriched, bundles: JSON.stringify(w.store.where('meta', 'kind', 'chat-bundle')) };
  };
  const fresh = await run(false), old = await run(true);
  assert.deepEqual(fresh, old);assert.deepEqual(fresh.tried, ['a1', 'a3']);assert.deepEqual(fresh.enriched, ['b1']);
});

test('chatProactiveTick builds the decision list once for all projects (not once per project) and reads rows as shared rows', async t => {
  const w = world(t);let built = 0;const decisions = w.engine.decisions.bind(w.engine);
  w.engine.decisions = (...a) => { built++;return decisions(...a); };
  w.engine.chatProactiveTick();
  assert.equal(built, 1, `decisions built ${built} times for ${w.store.all('projects').length} projects`);
});

// 결함 75: 자동 진행이 멈춘 프로젝트의 홈 카드에는 멈춘 이유가 늘 보이고, 시계 시간으로 센 옛 예산 멈춤은 한 번 실제 작업 시간으로 다시 판정한다.
test('75: the home card of a project whose autopilot stopped shows the reason and the way on, with or without quiet mode', async () => {
  const { homeCards } = await import('../public/views/work-summary.js');
  const project = { id: 'p1', name: '과일', createdAt: 1, intake: { status: 'confirmed' }, autopilot: { mode: 'auto', stopped: { at: 1, reason: '예산(360분)에 도달했습니다.' } } };
  const html = homeCards({ projects: [project], runs: [], sessions: [], deliveries: [], decisions: [] }).work.map(c => c.html).join('');
  assert.match(html, /자동 진행 멈춤 — 예산\(360분\)에 도달했습니다\./);assert.match(html, /이어서 자동 진행/);
  const running = homeCards({ projects: [{ ...project, autopilot: { mode: 'auto' } }], runs: [], sessions: [], deliveries: [], decisions: [] }).work.map(c => c.html).join('');
  assert.doesNotMatch(running, /자동 진행 멈춤/);
});

test('75: an old budget stop (no rule mark) is judged once on the work-time rule: under budget it is lifted, over budget it is kept and marked; a new stop carries the mark', async t => {
  const w = world(t);
  const mk = (id, spans) => {
    w.store.put('projects', { id, name: id, roles: {}, intake: { status: 'confirmed' }, autopilot: { mode: 'auto', budget: { rounds: 5, goals: 3, minutes: 360 }, budgetBase: { goals: 0, rounds: 0, at: NOW - 20 * 3600000 }, stopped: { at: NOW - 3600000, reason: '예산(360분)에 도달했습니다.', hint: 'x', budget: true } } });
    spans.forEach(([a, b], i) => w.store.put('deliveries', { id: `${id}-d${i}`, projectId: id, sessionId: 'sa', kind: 'user_chat', status: 'succeeded', createdAt: NOW - a * 60000, finishedAt: NOW - b * 60000, attempts: [] }));
  };
  mk('under', [[600, 570], [200, 170]]);      // 작업 60분(대기 10시간은 세지 않는다)
  mk('over', [[900, 400]]);                        // 작업 500분
  w.engine.autoAdvance = async () => {};
  w.engine.autopilotTick();w.engine.autopilotTick();
  const under = w.store.get('projects', 'under').autopilot, over = w.store.get('projects', 'over').autopilot;
  assert.equal(under.stopped, undefined, 'under the work-time budget: the stop is lifted');assert.ok(under.log.some(e => e.step === 'budget-rejudged'));
  assert.equal(over.stopped.rule, 'work-time', 'over the budget: kept and marked so it is not judged again');assert.equal(over.log, undefined);
});
