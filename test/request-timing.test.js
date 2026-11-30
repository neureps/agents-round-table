import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { Store } from '../src/core/store.js';
import { Engine } from '../src/engine.js';
import { startServer } from '../src/web/server.js';
import { createRequestTiming, normalizePath } from '../src/web/request-timing.js';
import { createRefreshGate } from '../public/lib/refresh-gate.js';

test('request timing keeps only path, count, durations and bytes: ids are folded, no query, no content, one event per window', () => {
  const store = new Store();let t = 0;const timing = createRequestTiming(store, { now: () => t, windowMs: 1000 });
  assert.equal(normalizePath('/api/runs/24d76815-40c6-40f6-a5c7-cb5b60089649/add-time'), '/api/runs/:id/add-time');
  assert.equal(normalizePath('/api/projects/12/chat'), '/api/projects/:n/chat');
  for (const ms of [10, 20, 30, 40]) timing.record('GET', '/api/state/summary', 200, ms, 1000);
  timing.record('POST', '/api/runs/24d76815-40c6-40f6-a5c7-cb5b60089649/add-time', 500, 5, 20);
  t = 2000;timing.record('GET', '/api/state/summary', 200, 50, 2000);      // 창이 지났다: 이벤트 한 건
  const events = store.events(0, 50).filter(e => e.kind === 'http.timing');
  assert.equal(events.length, 1);
  const summary = events[0].data.paths.find(p => p.path === 'GET /api/state/summary');
  assert.deepEqual([summary.count, summary.totalMs, summary.maxMs, summary.totalBytes, summary.maxBytes, summary.p50Ms], [5, 150, 50, 6000, 2000, 30]);
  assert.equal(events[0].data.paths.find(p => p.path.includes(':id')).errors, 1);
  assert.doesNotMatch(JSON.stringify(events[0].data), /24d76815|token|cookie|\?/);
  store.close();
});

test('the server records each request (path, ms, response bytes) and writes the window on close, never the events stream', async t => {
  const store = new Store(), engine = new Engine(store);const dir = await mkdtemp(path.join(os.tmpdir(), 'rt-timing-'));engine.dataDir = dir;
  const web = await startServer({ store, engine, port: 0, defaultCwd: dir });
  t.after(async () => { await engine.shutdown().catch(() => {});store.close();await rm(dir, { recursive: true, force: true }); });
  const headers = { Authorization: `Bearer ${web.adminToken}` };
  const body = await (await fetch(`${web.origin}/api/state/summary?secret=zzz`, { headers })).text();
  await new Promise(r => setTimeout(r, 50));
  await web.close();
  const event = store.events(0, 100).find(e => e.kind === 'http.timing');
  assert.ok(event, 'a window was written when the server closed');
  const row = event.data.paths.find(p => p.path === 'GET /api/state/summary');
  assert.equal(row.count, 1);assert.equal(row.totalBytes, Buffer.byteLength(body));assert.ok(row.maxMs >= 0);
  assert.doesNotMatch(JSON.stringify(event.data), /secret|zzz/);
});

test('refresh gate: a hidden tab does not refresh on server events or the timer, and reads once when it is visible again', () => {
  let hidden = true, runs = 0;const gate = createRefreshGate({ isHidden: () => hidden, run: () => { runs++;return 'ran'; } });
  assert.equal(gate.allow(), false);assert.equal(gate.allow(), false);assert.equal(gate.visible(), null, 'still hidden');
  hidden = false;assert.equal(gate.visible(), 'ran');assert.equal(gate.visible(), null, 'only once');assert.equal(runs, 1);
  assert.equal(gate.allow(), true);assert.equal(gate.visible(), null, 'nothing was held back');
});
