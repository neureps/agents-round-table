import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { Store } from '../src/core/store.js';
import { Engine } from '../src/engine.js';
import { startServer } from '../src/web/server.js';

// 목표 대화 조회: 같은 내용이면 본문 없이 304(바이트 절약), 내용이 바뀌면 새 본문과 새 태그. 본문은 태그 없는 요청과 같다.
test('project chat: unchanged answers 304 without a body; a change gives a new body and tag; same body as an untagged read', async t => {
  const store = new Store(), engine = new Engine(store), dir = await mkdtemp(path.join(os.tmpdir(), 'rt-etag-'));engine.dataDir = dir;
  const web = await startServer({ store, engine, port: 0, defaultCwd: dir });
  t.after(async () => { await web.close().catch(() => {});await engine.shutdown().catch(() => {});store.close();await rm(dir, { recursive: true, force: true }); });
  const project = engine.createProject({ name: 'E' });
  const headers = { Authorization: `Bearer ${web.adminToken}` }, url = `${web.origin}/api/projects/${project.id}/chat?role=all&limit=50`;
  const first = await fetch(url, { headers }), text = await first.text(), tag = first.headers.get('etag');
  assert.equal(first.status, 200);assert.ok(tag);
  const again = await fetch(url, { headers: { ...headers, 'If-None-Match': tag } });
  assert.equal(again.status, 304);assert.equal((await again.text()).length, 0);
  assert.equal(again.headers.get('etag'), tag);
  assert.equal(await (await fetch(url, { headers })).text(), text, 'the tagged read and a plain read carry the same body');
  assert.equal((await fetch(url, { headers: { ...headers, 'If-None-Match': '"other"' } })).status, 200, 'a stale tag gets the full body');
  store.put('meta', { id: 'legacy-1', kind: 'conversation-message', projectId: project.id, sessionId: 'x', messageId: 'legacy-1', status: 'done', createdAt: 5 });
  const later = await fetch(url, { headers: { ...headers, 'If-None-Match': tag } });
  assert.equal(later.status, 200, 'a changed conversation is sent in full');
  assert.notEqual(later.headers.get('etag'), tag);
});

test('client conditional read: sends the last tag, returns the earlier body on 304, and a changed body replaces it', async () => {
  const { apiRevalidated } = await import('../public/shared/api.js');
  const seen = [], real = globalThis.fetch;
  const bodies = [{ n: 1 }, null, { n: 2 }];let i = 0;
  globalThis.fetch = async (_url, options) => {
    seen.push(options.headers['If-None-Match'] || null);
    const body = bodies[i++];
    return body ? new Response(JSON.stringify(body), { status: 200, headers: { ETag: `"t${body.n}"` } }) : new Response(null, { status: 304 });
  };
  try {
    const a = await apiRevalidated('/projects/p/chat'), b = await apiRevalidated('/projects/p/chat'), c = await apiRevalidated('/projects/p/chat');
    assert.deepEqual([a, b, c], [{ n: 1 }, { n: 1 }, { n: 2 }]);
    assert.deepEqual(seen, [null, '"t1"', '"t1"']);
    c.n = 99;assert.deepEqual(await apiRevalidated('/projects/p/chat'), { n: 2 }, 'a 304 returns the stored body, unaffected by a caller changing its copy');
  } finally { globalThis.fetch = real; }
});
