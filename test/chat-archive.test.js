import test from 'node:test';
import assert from 'node:assert/strict';
import { Store } from '../src/core/store.js';
import { Engine } from '../src/engine.js';
import { agentGroups } from '../public/shared/agent-names.js';
import { sessionSummary } from '../src/web/state-summary.js';

const NOW = Date.UTC(2026, 10, 28, 3);
async function world(t) {
  const store = new Store(), engine = new Engine(store, { now: () => NOW });
  t.after(async () => { await engine.shutdown(); store.close(); });
  const put = (id, extra = {}) => { store.put('sessions', { id, name: id, provider: 'claude', role: 'coordinator', state: 'disconnected', instance: `i-${id}`, nativeId: null, cwd: '/tmp', mode: 'read-only', createdAt: NOW - 1000, ...extra });return id; };
  const delivery = (id, sessionId, status) => store.put('deliveries', { id, sessionId, runId: null, projectId: 'p', kind: 'user_chat', status, version: 0, createdAt: NOW - 1000, attempts: [] });
  return { store, engine, put, delivery };
}

test('replaced chat sessions are marked archived, never removed; the current one, busy ones and ordinary agents are left alone', async t => {
  const { store, engine, put, delivery } = await world(t);
  put('old', { chatFor: 'p', createdFor: 'p' });put('done', { chatFor: 'p', createdFor: 'p' });put('open', { chatFor: 'p', createdFor: 'p' });
  put('current', { chatFor: 'p', createdFor: 'p' });put('plain', { createdFor: 'p' });put('lone', { chatFor: 'q', createdFor: 'q' });
  store.put('projects', { id: 'p', name: 'P', chatSession: { sessionId: 'current' }, intake: {}, roles: {} });
  store.put('projects', { id: 'q', name: 'Q', intake: {}, roles: {} });      // 지금 대화 세션이 없는 프로젝트는 건드리지 않는다
  delivery('d1', 'done', 'succeeded');delivery('d2', 'open', 'queued');
  const rows = store.all('sessions').length;
  assert.deepEqual(engine.archiveReplacedChatSessions().map(a => a.sessionId).sort(), ['done', 'old']);
  assert.equal(store.all('sessions').length, rows, 'no row is removed');
  assert.equal(store.all('deliveries').length, 2);
  assert.equal(store.get('sessions', 'old').archivedAt, NOW);
  for (const id of ['current', 'open', 'plain', 'lone']) assert.equal(store.get('sessions', id).archivedAt, undefined, id);
  const event = store.events(0, 100).find(e => e.kind === 'session.chat_archived');
  assert.equal(event.data.count, 2);
  assert.deepEqual(engine.archiveReplacedChatSessions(), [], 'a second pass changes nothing');
  const shown = sessionSummary(store.get('sessions', 'old'));
  assert.equal(shown.archivedAt, NOW);assert.equal(shown.chatFor, 'p');
  assert.equal(agentGroups(store.all('sessions').filter(s => !s.archivedAt), { projects: store.all('projects') }).flatMap(g => g.items).length, rows - 2);
});

test('the first tick after start archives them once', async t => {
  const { store, engine, put } = await world(t);
  put('old', { chatFor: 'p', createdFor: 'p' });put('current', { chatFor: 'p', createdFor: 'p' });
  store.put('projects', { id: 'p', name: 'P', chatSession: { sessionId: 'current' }, intake: {}, roles: {} });
  await engine.tick();
  assert.equal(store.get('sessions', 'old').archivedAt, NOW);
});
