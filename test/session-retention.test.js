import test from 'node:test';
import assert from 'node:assert/strict';
import { Store } from '../src/core/store.js';
import { Engine } from '../src/engine.js';
import { sessionRetentionCandidates, DAY_MS, RETENTION_DAYS } from '../src/goals/session-retention.js';

const NOW = Date.UTC(2026, 10, 25, 12);
async function world(t) {
  const store = new Store(), engine = new Engine(store, { now: () => NOW });
  t.after(async () => { await engine.shutdown(); store.close(); });
  const put = (id, extra = {}) => { store.put('sessions', { id, name: id, provider: 'claude', role: 'actor', state: 'idle', instance: `i-${id}`, nativeId: null, cwd: '/tmp', mode: 'read-only', createdAt: NOW - 90 * DAY_MS, lastSeen: NOW - 40 * DAY_MS, ...extra });return id; };
  return { store, engine, put };
}

test('9 (2): retention candidates are sessions unused for 30 days that nothing references; recent, referenced, chat-bound, archived and busy ones are never candidates', async t => {
  const { store, engine, put } = await world(t);
  const old = put('old'), recent = put('recent', { lastSeen: NOW - 2 * DAY_MS }), archived = put('archived', { archivedAt: NOW - DAY_MS }), chat = put('chat'), usedByRun = put('usedByRun'), busy = put('busy', { state: 'working' }), withDelivery = put('withDelivery'), usedLately = put('usedLately');
  store.put('projects', { id: 'p', name: 'P', chatSession: { sessionId: chat }, intake: {}, roles: {} });
  store.put('runs', { id: 'r1', projectId: 'p', status: 'ready', goal: 'g', version: 1, sessionId: usedByRun, criteria: [], createdAt: NOW - 50 * DAY_MS });
  store.put('deliveries', { id: 'd-old', sessionId: withDelivery, runId: null, projectId: 'p', kind: 'user_chat', status: 'queued', version: 0, createdAt: NOW - 45 * DAY_MS, attempts: [] });
  store.put('deliveries', { id: 'd-new', sessionId: usedLately, runId: null, projectId: 'p', kind: 'user_chat', status: 'succeeded', version: 0, createdAt: NOW - DAY_MS, finishedAt: NOW - DAY_MS, attempts: [] });
  const ids = sessionRetentionCandidates(engine).map(c => c.id);
  assert.deepEqual(ids, [old], `only the untouched old session: ${ids}`);
  assert.equal(sessionRetentionCandidates(engine)[0].ageDays, 40);
  for (const id of [recent, archived, chat, usedByRun, busy, withDelivery, usedLately]) assert.ok(!ids.includes(id), `${id} is not a candidate`);
  assert.deepEqual(sessionRetentionCandidates(engine, { days: 100 }).map(c => c.id), [], 'a longer period keeps it');
  assert.equal(RETENTION_DAYS, 30);
});

test('9 (2): the daily tick only records an event (no session row changes), skips the first call after start, and runs once a day', async t => {
  const { store, engine, put } = await world(t);
  put('old');
  const before = JSON.stringify(store.all('sessions'));
  let clock = NOW;engine.now = () => clock;
  assert.equal(engine.sessionRetentionTick(), undefined, 'the first call only starts the timer');
  clock += DAY_MS + 1000;
  const found = engine.sessionRetentionTick();
  assert.equal(found.length, 1);
  const event = store.events(0, 100).find(e => e.kind === 'session.retention_candidates');
  assert.ok(event);assert.equal(event.data.count, 1);assert.equal(event.data.days, 30);assert.deepEqual(event.data.byRole, { actor: 1 });
  assert.equal(JSON.stringify(store.all('sessions')), before, 'nothing is archived or removed');
  engine.sessionRetentionTick();assert.equal(store.events(0, 100).filter(e => e.kind === 'session.retention_candidates').length, 1, 'not again within the day');
});
