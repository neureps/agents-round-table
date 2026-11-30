import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, realpath } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { Store } from '../src/core/store.js';
import { Engine } from '../src/engine.js';
import { CliAdapters } from '../src/agents/adapters.js';
import { sessionMode } from '../src/agents/sessions.js';
import { invocation } from '../src/agents/providers/cli.js';
import { id } from '../src/core/util.js';

// R3: 역할별 권한은 한 함수(sessionMode)에서 정하고 만들기·기존 앱 연결(attach)·빠른 시작이 같은 규칙을 쓴다.
const NATIVE = '5b0c1a64-8d0d-4f2b-9f2e-000000000001';
async function engineWith() {
  const folder = await realpath(await mkdtemp(path.join(os.tmpdir(), 'roundtable-session-mode-'))), store = new Store(), adapters = new CliAdapters();
  adapters.diagnose = async ({ provider }) => ({ provider,
    checks: [{ id: 'installed', status: 'ready' }, { id: 'cwd', status: 'ready' }, { id: 'login', status: 'ready' },
      { id: 'auth', status: 'ready' }], canTest: true });
  const created = [];
  adapters.createApp = async session => { created.push({ ...session });
    return Object.assign(session, { nativeId: id(), state: 'idle', appUrl: 'https://claude.ai/code/session_x' }); };
  adapters.inspectExisting = async session => ({ nativeId: session.nativeId, cwd: session.cwd, state: 'idle', appHostId: 'local' });
  const engine = new Engine(store, { adapters });
  return { folder, store, engine, adapters, created, close: async () => { await engine.shutdown(); store.close(); } };
}
const refused = error => error.status === 400 && /^리뷰는 읽기 전용입니다/.test(error.message);

test('sessionMode: a reviewer is always read-only (a write request is refused), other roles keep their choice, the app default is writing', () => {
  assert.equal(sessionMode({ role: 'reviewer' }), 'read-only');
  assert.equal(sessionMode({ role: 'reviewer', mode: 'read-only', interface: 'app' }), 'read-only');
  assert.throws(() => sessionMode({ role: 'reviewer', mode: 'workspace-write' }), refused);
  assert.throws(() => sessionMode({ role: 'reviewer', mode: 'workspace-write', interface: 'app' }), refused);
  for (const role of ['actor', 'coordinator', 'custom', undefined]) {
    assert.equal(sessionMode({ role, interface: 'app' }), 'workspace-write', `${role}: the app default`);
    assert.equal(sessionMode({ role, interface: 'app', mode: 'read-only' }), 'read-only', `${role}: a chosen read-only is kept`);
    assert.equal(sessionMode({ role, interface: 'cli' }), undefined, `${role}: the CLI keeps the adapter default`);
    assert.equal(sessionMode({ role, mode: 'workspace-write' }), 'workspace-write');
  }
});

test('creating: a read-only app reviewer is accepted for Codex and Claude, a writing one is refused before any provider call', async t => {
  const f = await engineWith();
  t.after(f.close);
  for (const provider of ['codex', 'claude']) {
    const made = await f.engine.createSession({ provider, interface: 'app', cwd: f.folder, name: `${provider}-reviewer`, role: 'reviewer', mode: 'read-only' });
    assert.equal(made.mode, 'read-only', provider);
    const implicit = await f.engine.createSession({ provider, interface: 'app', cwd: f.folder, name: `${provider}-implicit`, role: 'reviewer' });
    assert.equal(implicit.mode, 'read-only', `${provider}: no mode given`);
  }
  const before = f.created.length;
  for (const provider of ['codex', 'claude'])
    await assert.rejects(f.engine.createSession({ provider, interface: 'app', cwd: f.folder, name: 'bad', role: 'reviewer', mode: 'workspace-write' }),
      refused);
  assert.equal(f.created.length, before, 'the provider was not called');
  const actor = await f.engine.createSession({ provider: 'claude', interface: 'app', cwd: f.folder, name: 'actor-app', role: 'actor' });
  assert.equal(actor.mode, 'workspace-write');
});

test('attaching an existing Codex app: a read-only reviewer is accepted, a writing reviewer is refused, an executor keeps its chosen mode', async t => {
  const f = await engineWith();
  t.after(f.close);
  for (const connection of ['desktop', 'app-server']) {
    const attached = await f.engine.attachSession({ provider: 'codex', connection, nativeId: id(), cwd: f.folder, role: 'reviewer', mode: 'read-only',
      name: `attached-${connection}` });
    assert.equal(attached.mode, 'read-only', connection);
    assert.equal(attached.role, 'reviewer');
  }
  await assert.rejects(f.engine.attachSession({ provider: 'codex', connection: 'desktop', nativeId: NATIVE, cwd: f.folder, role: 'reviewer',
    mode: 'workspace-write', name: 'bad-attach' }), refused);
  assert.equal(f.store.all('sessions').some(s => s.nativeId === NATIVE), false, 'nothing was registered');
  const worker = await f.engine.attachSession({ provider: 'codex', connection: 'desktop', nativeId: id(), cwd: f.folder, role: 'actor',
    mode: 'read-only', name: 'attached-actor' });
  assert.equal(worker.mode, 'read-only', 'a chosen read-only is kept for an executor');
  const writer = await f.engine.attachSession({ provider: 'codex', connection: 'desktop', nativeId: id(), cwd: f.folder, role: 'actor',
    name: 'attached-writer' });
  assert.equal(writer.mode, 'workspace-write', 'the app default');
});

test('the quick-start preset path uses the same rule: its reviewer is read-only', async t => {
  const f = await engineWith();
  t.after(f.close);
  const reviewer = await f.engine.quickAgent({ provider: 'claude', role: 'reviewer' }, f.folder, f.folder);
  assert.deepEqual([reviewer.role, reviewer.mode], ['reviewer', 'read-only']);
});

test('sessions that already exist are not changed retroactively: an old writing reviewer stays as it is', async t => {
  const f = await engineWith();
  t.after(f.close);
  const old = await f.engine.createSession({ provider: 'claude', cwd: f.folder, name: 'old-reviewer', role: 'actor', mode: 'workspace-write' });
  f.store.put('sessions', { ...f.engine.session(old.id), role: 'reviewer' });      // data written before the rule existed
  assert.equal(f.engine.session(old.id).mode, 'workspace-write');
  assert.equal(f.engine.session(old.id).role, 'reviewer');
});

test('what is sent to each provider follows the session mode, so a review that is forced read-only really runs read-only (S-1)', () => {
  const base = { cwd: '/work', authMode: 'subscription', nativeId: null, requestedId: 'req-1' };
  const read = provider => invocation({ ...base, provider, mode: 'read-only' }), write = provider => invocation({ ...base, provider, mode: 'workspace-write' });
  const codex = read('codex').args.join(' ');
  assert.match(codex, /-s read-only/);
  assert.match(codex, /sandbox_mode="read-only"/);
  assert.match(write('codex').args.join(' '), /-s workspace-write/);
  assert.match(read('gemini').args.join(' '), /--approval-mode plan/);
  assert.match(write('gemini').args.join(' '), /--approval-mode auto_edit/);
  const claude = read('claude').args.join(' ');
  assert.match(claude, /--permission-mode manual/);
  assert.match(claude, /--tools Read,Glob,Grep/);
  assert.match(write('claude').args.join(' '), /--permission-mode acceptEdits/);
});
