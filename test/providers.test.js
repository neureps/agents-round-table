import test from 'node:test';
import assert from 'node:assert/strict';
import { CliAdapters } from '../src/agents/adapters.js';
import { providers, providerFor, appRoutes } from '../src/agents/providers/index.js';

const session = extra => ({ provider: 'codex', interface: 'app', transport: 'managed', connection: 'app-server', nativeId: 'n', name: 'agent', cwd: '/x', authMode: 'subscription', ...extra });

test('the registry maps every session shape to exactly one provider, in order', () => {
  const route = s => providerFor(s).id;
  assert.equal(route(session()), 'codex-managed');
  assert.equal(route(session({ connection: 'desktop' })), 'codex-desktop');
  assert.equal(route(session({ connection: undefined })), 'codex-desktop', 'older Codex app sessions without a connection stay on the desktop connection');
  assert.equal(route(session({ provider: 'claude', connection: 'remote-control' })), 'claude-app');
  for (
    const s of [
      session({ interface: 'cli', transport: 'managed', connection: undefined }),
      session({ provider: 'claude', interface: 'cli', connection: undefined }),
      session({ provider: 'gemini', interface: 'cli', connection: undefined }),
      session({ interface: 'cli', transport: 'mailbox', connection: undefined }),
      { provider: 'codex' }
    ]
  )
    assert.equal(route(s), 'cli', JSON.stringify(s));
  assert.deepEqual(providers.map(p => p.id), ['codex-managed', 'codex-desktop', 'claude-app', 'cli']);
  assert.deepEqual(appRoutes.map(({ route: { labelMsg, ...route } }) => route), [{ provider: 'codex', connection: 'app-server', label: 'Codex · Roundtable 관리 세션' }, { provider: 'codex', connection: 'desktop', label: 'Codex · 기존 앱 연결' }, { provider: 'claude', connection: 'remote-control', label: 'Claude' }]);
  assert.ok(providers.every(p => typeof p.matches === 'function' && typeof p.deliver === 'function'), 'every provider can deliver');
});

test('CliAdapters only looks providers up: each operation reaches the matching backend and unsupported ones keep their old refusals', async () => {
  const calls = [];
  const adapters = new CliAdapters({ runner: async () => ({ code: 1 }), authenticate: async s => { calls.push(['authenticate', s.provider]); return { env: {}, source: 'x' }; } });
  adapters.codexManaged = {
    create: async (s, o) => { calls.push(['managed.create', o?.mark]); return { nativeId: 'native-1', connection: 'app-server' }; },
    recoverCreation: async () => ({ nativeId: 'recovered' }),
    inspect: async () => ({ nativeId: 'n', state: 'idle' }),
    deliver: async (s, d, o) => { calls.push(['managed.deliver', o.timeoutMs]); return { status: 'succeeded' }; },
    recover: async () => ({ status: 'recovered' }),
    update: async (s, c) => { calls.push(['managed.update', c.role]); return { state: 'idle' }; },
    release: async () => {},
    close() { calls.push(['managed.close']); }
  };
  adapters.claudeApps = { create: async () => ({ nativeId: 'claude-1' }), deliver: async () => { calls.push(['claude.deliver']); return { status: 'succeeded' }; }, recoverReply: async () => ({ status: 'recovered' }), permissionState: async () => false, close() { calls.push(['claude.close']); } };
  const managed = session();
  assert.equal((await adapters.createApp(session({ nativeId: undefined }), { mark: 'opt' })).nativeId, 'native-1');assert.deepEqual(calls.at(-1), ['managed.create', 'opt']);
  assert.equal((await adapters.deliver(managed, { body: 'x' }, { timeoutMs: 5 })).status, 'succeeded');assert.deepEqual(calls.at(-1), ['managed.deliver', 5]);
  assert.equal((await adapters.recoverReply(managed, {})).status, 'recovered');assert.deepEqual(await adapters.recoverCreatedSession(managed), Object.assign(managed, { nativeId: 'recovered' }));
  assert.deepEqual(await adapters.inspectExisting(managed, { requireCwd: true }), { nativeId: 'n', state: 'idle', cwd: '/x', appHostId: 'local' });
  assert.equal((await adapters.updateSession(managed, { role: 'actor' })).state, 'idle');assert.deepEqual(calls.at(-1), ['managed.update', 'actor']);
  const claude = session({ provider: 'claude', connection: 'remote-control' });
  assert.equal((await adapters.createApp(session({ provider: 'claude', connection: 'remote-control', nativeId: undefined }))).nativeId, 'claude-1');assert.deepEqual(calls.at(-1), ['authenticate', 'claude'], 'the Claude provider authenticates before creating');
  await adapters.deliver(claude, { body: 'x' });assert.deepEqual(calls.at(-1), ['claude.deliver']);
  await assert.rejects(adapters.updateSession(claude, { role: 'actor' }), /안전하게 갱신하는 인터페이스가 없습니다/);
  await assert.rejects(adapters.updateSession(session({ interface: 'cli', connection: undefined }), {}), /안전하게 갱신하는 인터페이스가 없습니다/);
  await assert.rejects(adapters.recoverCreatedSession(claude), /생성 복구 경로가 아닙니다/);
  await assert.rejects(adapters.inspectExisting(session({ interface: 'cli' })), /기존 관리 앱 에이전트만/);
  await assert.rejects(adapters.recoverReply(session({ interface: 'cli' }), {}), /관리 앱 에이전트의 회신만/);
  await assert.rejects(adapters.createApp(session({ provider: 'gemini' })), /Codex와 Claude/);await assert.rejects(adapters.createApp(session({ authMode: 'api' })), /구독 로그인/);
  adapters.close();assert.deepEqual(calls.filter(c => c[0].endsWith('.close')).map(c => c[0]).sort(), ['claude.close', 'managed.close']);
});
