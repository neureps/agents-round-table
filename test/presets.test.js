import test from 'node:test';
import assert from 'node:assert/strict';
import { MAX_WORKERS, QUICK_PRESETS, codexAppWorker, cliWorker, openAgentIds, qualifiedWorkers, resolvePreset, reviewerProviderDefault,
  workerAllowed } from '../src/goals/presets.js';

// WO-7b: 협업 역할 프리셋의 순수 규칙.
const worker = (id, extra = {}) => ({ id, provider: 'codex', interface: 'app', transport: 'managed', nativeId: `native-${id}`, connection: 'desktop',
  cwd: '/work/app', state: 'idle', ...extra });

test('four presets exist and only one executor is allowed for now', () => {
  assert.deepEqual(QUICK_PRESETS, ['solo', 'pair', 'review', 'lead']);
  assert.equal(MAX_WORKERS, 1);
});

test('worker candidates: the folder\'s existing Codex app sessions and writable managed CLI sessions (Claude included), Codex apps first, none that a ' +
  'goal uses', () => {
  const cli = (id, extra = {}) => ({ id, provider: 'claude', interface: 'cli', transport: 'managed', mode: 'workspace-write', role: 'actor', cwd: '/work/app',
    state: 'idle',
    createdAt: 1, ...extra });
  const sessions = [worker('a'), worker('b', { cwd: '/elsewhere' }), worker('c', { provider: 'claude' }), worker('d', { transport: 'direct' }),
    worker('e', { nativeId: null }), worker('f', { connection: 'app-server' }), worker('g', { state: 'working' }), worker('h'),
    cli('i', { createdAt: 5 }), cli('j', { mode: 'read-only' }), cli('k', { role: 'reviewer' }), cli('l', { transport: 'direct' }), cli('m', { createdAt: 9 }),
    cli('n', { connection: 'app-server' }), cli('o', { state: 'working' }), cli('p', { cwd: '/elsewhere' })];
  const open = openAgentIds([{ status: 'working', sessionId: 'x', workerId: 'h', reviewerId: null }]);
  assert.deepEqual(qualifiedWorkers(sessions, '/work/app', open).map(s => s.id), ['a', 'm', 'i'], 'Codex app first, then CLI sessions newest first');
  assert.deepEqual(sessions.filter(codexAppWorker).map(s => s.id).sort(), ['a', 'b', 'g', 'h']);
  assert.deepEqual(sessions.filter(cliWorker).map(s => s.id), ['i', 'm', 'o', 'p']);
  assert.equal(workerAllowed(worker('z')) && workerAllowed(cli('z')), true);
  assert.equal(workerAllowed(cli('z', { mode: 'read-only' })), false);
  assert.deepEqual([...openAgentIds([{ status: 'completed', sessionId: 'done' },
    { status: 'working', sessionId: 's', workerId: null, reviewerId: 'r' }])].sort(), ['r', 's']);
});

test('the reviewer is the same provider by default (2026-11-21 user decision: same provider first, independent review when the user picks another provider); without the same provider: the most recent other, else the first usable', () => {
  assert.equal(reviewerProviderDefault('claude', ['claude', 'codex', 'gemini'], ['claude', 'gemini', 'codex']), 'claude');
  assert.equal(reviewerProviderDefault('claude', ['claude', 'codex', 'gemini'], []), 'claude');
  assert.equal(reviewerProviderDefault('claude', ['codex', 'gemini'], ['gemini', 'codex']), 'gemini');
  assert.equal(reviewerProviderDefault('claude', ['codex', 'gemini'], []), 'codex');
  assert.equal(reviewerProviderDefault('claude', ['claude'], ['claude']), 'claude');
  assert.equal(reviewerProviderDefault('claude', [], []), null);
});

test('solo takes no extra roles; review fills in the reviewer; lead also needs exactly one qualified executor', () => {
  const ctx = { workProvider: 'claude', usableProviders: ['claude', 'codex'], recentProviders: [], workers: [worker('a'), worker('b')] };
  assert.deepEqual(resolvePreset({}, ctx), { preset: 'solo', reviewerProvider: null, workerIds: [] });
  assert.equal(resolvePreset({ preset: 'solo', reviewerProvider: 'codex' }, ctx).status, 400);
  assert.equal(resolvePreset({ preset: 'solo', workerIds: ['a'] }, ctx).status, 400);
  assert.deepEqual(resolvePreset({ preset: 'review' }, ctx), { preset: 'review', reviewerProvider: 'claude', workerIds: [] });
  assert.deepEqual(resolvePreset({ preset: 'review', reviewerProvider: 'codex' }, ctx), { preset: 'review', reviewerProvider: 'codex', workerIds: [] }, 'another installed provider can still be chosen');
  assert.deepEqual(resolvePreset({ preset: 'review', reviewerProvider: 'claude' }, ctx).reviewerProvider, 'claude');
  assert.equal(resolvePreset({ preset: 'review', workerIds: ['a'] }, ctx).status, 400);
  assert.deepEqual(resolvePreset({ preset: 'lead' }, ctx), { preset: 'lead', reviewerProvider: 'claude', workerIds: ['a'] },
    'the first qualified worker by default');
  assert.deepEqual(resolvePreset({ preset: 'lead', workerIds: ['b'] }, ctx).workerIds, ['b']);
  assert.equal(resolvePreset({ preset: 'lead', workerIds: ['a', 'b'] }, ctx).status, 400, 'at most one executor');
  assert.equal(resolvePreset({ preset: 'lead', workerIds: 'a' }, ctx).status, 400);
  assert.equal(resolvePreset({ preset: 'lead', workerIds: ['zzz'] }, ctx).status, 409, 'not a candidate');
  assert.deepEqual(resolvePreset({ preset: 'lead' }, { ...ctx, workers: [] }).workerIds, [], 'no candidate: an empty list, the start makes a new executor');
  assert.equal(resolvePreset({ preset: 'lead' }, { ...ctx, workers: [] }).error, undefined);
  assert.match(resolvePreset({ preset: 'review' }, { ...ctx, usableProviders: [] }).error, /리뷰로 쓸 수 있는 에이전트가 없습니다/);
  assert.equal(resolvePreset({ preset: 'review', reviewerProvider: 'gemini' }, ctx).status, 409, 'an unusable reviewer provider');
  assert.equal(resolvePreset({ preset: 'bogus' }, ctx).status, 400);
});
