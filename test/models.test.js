import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, realpath } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { Store } from '../src/core/store.js';
import { Engine } from '../src/engine.js';
import { CliAdapters } from '../src/agents/adapters.js';
import { invocation } from '../src/agents/providers/cli.js';
import { CATALOG, EFFORTS, modelCatalog, modelChoice, modelDefaults, purposeOf } from '../src/agents/models.js';
import { modelChoiceFor, modelLine, modelsRequest, renderQuickOptions } from '../public/views/render-quick.js';
import { setDisabledProviders } from '../public/shared/labels.js';
// 이 파일은 실험 기능 Antigravity를 켠 상태의 동작을 본다(기본은 꺼짐, test/provider-switch.test.js).
process.env.ROUNDTABLE_ENABLE_ANTIGRAVITY = '1';
setDisabledProviders([]);

// WO-10 10a: 세션별 모델·추론 강도 선택. 카탈로그·실행 인자·역할별 기본값·수정·빠른 시작이 같은 규칙을 쓴다.
const step = (id, status, detail) => ({ id, status, ...(detail ? { detail } : {}) });
const ready = ({ provider }) => ({ provider, canTest: true,
  checks: [step('installed', 'ready', '1.0'), step('cwd', 'ready'), step('login', 'ready'), step('auth', 'ready'), step('trust', 'ready')] });
async function engineWith(t) {
  const folder = await realpath(await mkdtemp(path.join(os.tmpdir(), 'roundtable-models-'))), adapters = new CliAdapters();
  adapters.diagnose = async input => ready(input);
  let delivered = 0;
  adapters.deliver = async () => { delivered++; return { status: 'succeeded' }; };
  const store = new Store(), engine = new Engine(store, { adapters });
  t.after(async () => { await engine.shutdown(); store.close(); });
  return { folder, store, engine, adapters, get delivered() { return delivered; } };
}

test('the catalog: Claude has Fable/Opus/Sonnet and role defaults, Codex has the user-confirmed list and defaults, Gemini has none until its IDs are ' +
  'confirmed (WO-10 Q1)', () => {
  assert.deepEqual(CATALOG.claude.models.map(m => m.id), ['claude-fable-5-2', 'claude-opus-5-5', 'claude-sonnet-5-5', 'claude-haiku-5-5']);
  assert.deepEqual(modelDefaults('claude', 'lead'), { model: 'claude-opus-5-5', effort: 'high' });
  assert.deepEqual(modelDefaults('claude', 'reviewer'), { model: 'claude-fable-5-2', effort: 'medium' });
  assert.deepEqual(modelDefaults('claude', 'actor'), { model: 'claude-sonnet-5-5', effort: 'medium' });
  assert.deepEqual(CATALOG.codex.models.map(m => m.id), ['gpt-6.1-sol', 'gpt-6.1-terra', 'gpt-6-astra', 'gpt-6-sol', 'gpt-6-luna', 'gpt-5.6-sol', 'gpt-5.6-terra', 'gpt-5.6-luna'],
    'the list the user read from the Codex /model screen');
  assert.deepEqual(CATALOG.codex.efforts, ['low', 'medium', 'high']);
  assert.deepEqual(modelDefaults('codex', 'lead'), { model: 'gpt-6-sol', effort: 'high' });
  assert.deepEqual(modelDefaults('codex', 'reviewer'), { model: 'gpt-6-astra', effort: 'high' });
  assert.deepEqual(modelDefaults('codex', 'actor'), { model: 'gpt-6-luna', effort: 'medium' });
  for (const purpose of ['lead', 'reviewer', 'actor']) assert.deepEqual(modelDefaults('gemini', purpose), { model: null, effort: null },
    `gemini ${purpose}: no guessed default`);
  assert.deepEqual(EFFORTS, ['low', 'medium', 'high', 'xhigh', 'max']);
  const listed = modelCatalog();
  assert.deepEqual(Object.keys(listed), ['claude', 'codex', 'antigravity', 'gemini']);
  assert.equal(listed.claude.defaults.lead.model, 'claude-opus-5-5');
  assert.equal(purposeOf('coordinator'), 'lead');
  assert.equal(purposeOf('actor', { lead: true }), 'lead');
  assert.equal(purposeOf('reviewer'), 'reviewer');
  assert.equal(purposeOf('custom'), 'actor');
});

test('modelChoice accepts catalog values and a typed model, refuses malformed values and unknown Claude efforts', () => {
  assert.deepEqual(modelChoice('claude', {}), { model: null, effort: null });
  assert.deepEqual(modelChoice('claude', { model: 'opus', effort: 'high' }), { model: 'opus', effort: 'high' });
  assert.deepEqual(modelChoice('claude', { model: 'claude-opus-5-5' }), { model: 'claude-opus-5-5', effort: null }, 'a typed full id passes');
  assert.deepEqual(modelChoice('codex', { model: 'some-codex-id', effort: 'high' }), { model: 'some-codex-id', effort: 'high' },
    'Codex has no list yet: typed values pass');
  assert.deepEqual(modelChoice('claude', { model: '', effort: '' }), { model: null, effort: null }, 'empty means the provider default');
  for (const bad of ['opus; rm -rf', '--yolo', 'a b', 'x'.repeat(62), 42])
    assert.throws(() => modelChoice('claude', { model: bad }), /모델 이름/, String(bad));
  assert.throws(() => modelChoice('claude', { effort: 'extreme' }), /추론 강도는/);
  assert.throws(() => modelChoice('nope', {}), /공급자/);
  assert.throws(() => modelChoice('gemini', { effort: 'high' }), /추론 강도를 고를 수 없습니다/, 'Gemini has no effort argument');
  for (const bad of [null, 'opus', ['opus']]) assert.throws(() => modelChoice('claude', bad), /형식/, JSON.stringify(bad));
});

test('invocation adds the model and effort for each CLI and nothing when they are null', () => {
  const base = { cwd: '/w', mode: 'workspace-write', requestedId: '5b0c1a64-8d0d-4f2b-9f2e-000000000001', authMode: 'subscription' };
  const claude = invocation({ ...base, provider: 'claude', model: 'opus', effort: 'high' }).args;
  assert.ok(claude.includes('--model=opus') && claude.includes('--effort=high'), 'values are attached so they cannot become another option');
  const codex = invocation({ ...base, provider: 'codex', model: 'cx-1', effort: 'medium' }).args;
  assert.ok(codex.includes('--model=cx-1'));
  assert.ok(codex.includes('model_reasoning_effort="medium"'));
  const gemini = invocation({ ...base, provider: 'gemini', model: 'g-1' }).args;
  assert.ok(gemini.includes('--model=g-1'));
  for (const provider of ['claude', 'codex', 'antigravity', 'gemini']) {
    const args = invocation({ ...base, provider, model: null, effort: null }).args;
    assert.ok(!args.some(a => /^--model|^--effort|^-m$|^model_reasoning_effort/.test(a)),
      `${provider}: no model arguments without a choice`);
  }
});

test('a tampered stored model is checked again at run time: it is never sent and the delivery closes as not sent', async t => {
  const base = { cwd: '/w', mode: 'read-only', requestedId: '5b0c1a64-8d0d-4f2b-9f2e-000000000001', authMode: 'subscription' };
  for (const [provider, model, effort] of [['gemini', '--yolo', null], ['claude', '--dangerously-skip-permissions', null], ['codex', 'x', 'a"b']])
    assert.throws(() => invocation({ ...base, provider, model, effort }), /모델|추론 강도/, provider);
  const adapters = new CliAdapters();
  let spawned = 0;
  adapters.authenticate = async () => ({ ok: true });
  adapters.runner = async () => { spawned++; return { spawned: true, code: 0, stdout: '' }; };
  const tampered = { ...base, provider: 'gemini', interface: 'cli', model: '--yolo', effort: null, nativeId: null };
  const result = await adapters.deliver(tampered, { id: 'd1', body: 'x' });
  assert.equal(result.status, 'not_sent');
  assert.match(result.reason, /저장된 모델 설정이 올바르지 않아/);
  assert.equal(spawned, 0, 'no process was started');
});

test('one-click creation fills the role default models (Claude, Codex) and Antigravity gets its decided actor default, with no model call', async t => {
  const f = await engineWith(t);
  const actor = await f.engine.quickAgent({ provider: 'claude' }, f.folder);
  assert.deepEqual([actor.model, actor.effort], ['claude-sonnet-5-5', 'medium']);
  const reviewer = await f.engine.quickAgent({ provider: 'claude', role: 'reviewer' }, f.folder);
  assert.deepEqual([reviewer.model, reviewer.effort, reviewer.mode], ['claude-fable-5-2', 'medium', 'read-only']);
  const lead = await f.engine.quickAgent({ provider: 'claude', role: 'actor', lead: true }, f.folder);
  assert.deepEqual([lead.model, lead.effort], ['claude-opus-5-5', 'high']);
  const chosen = await f.engine.quickAgent({ provider: 'claude', model: 'fable', effort: 'max' }, f.folder);
  assert.deepEqual([chosen.model, chosen.effort], ['fable', 'max'], 'an explicit choice wins over the default');
  const codex = await f.engine.quickAgent({ provider: 'codex' }, f.folder);
  assert.deepEqual([codex.model, codex.effort], ['gpt-6-luna', 'medium']);
  const agy = await f.engine.quickAgent({ provider: 'antigravity' }, f.folder);
  assert.deepEqual([agy.model, agy.effort], ['gemini-4-hydrogen-medium', null]);
  await assert.rejects(f.engine.quickAgent({ provider: 'antigravity', role: 'reviewer' }, f.folder), error => error.status === 409, 'Antigravity cannot be a reviewer yet');
  await assert.rejects(f.engine.quickAgent({ provider: 'gemini' }, f.folder), error => error.status === 400 || error.status === 409, 'Gemini is hidden: no new agents');
  await assert.rejects(f.engine.quickAgent({ provider: 'claude', effort: 'huge' }, f.folder), /추론 강도는/);
  assert.equal(f.delivered, 0);
});

test('app connections never store a model ("decided in the app") and cannot change it; CLI sessions change it for the next delivery', async t => {
  const f = await engineWith(t);
  f.adapters.createApp = async session => Object.assign(session, { nativeId: '5b0c1a64-8d0d-4f2b-9f2e-0000000000aa', state: 'idle' });
  const app = await f.engine.createSession({ provider: 'claude', interface: 'app', cwd: f.folder, name: 'app', role: 'actor', model: 'opus', effort: 'high' });
  assert.deepEqual([app.model, app.effort], [null, null]);
  assert.throws(() => f.engine.setSessionModel(app.id, { model: 'opus' }), /앱에서 정합니다/);
  const cli = await f.engine.quickAgent({ provider: 'claude' }, f.folder);
  const changed = f.engine.setSessionModel(cli.id, { model: 'opus', effort: 'xhigh' });
  assert.deepEqual([changed.model, changed.effort], ['opus', 'xhigh']);
  assert.deepEqual([f.store.get('sessions', cli.id).model, f.store.get('sessions', cli.id).effort], ['opus', 'xhigh'], 'stored');
  const effortOnly = f.engine.setSessionModel(cli.id, { effort: 'low' });
  assert.deepEqual([effortOnly.model, effortOnly.effort], ['opus', 'low'], 'an omitted field keeps its value');
  const cleared = f.engine.setSessionModel(cli.id, { model: null, effort: null });
  assert.deepEqual([cleared.model, cleared.effort], [null, null], 'back to the provider default');
  assert.throws(() => f.engine.setSessionModel(cli.id, { effort: 'nope' }), /추론 강도는/);
  assert.throws(() => f.engine.setSessionModel(cli.id, { name: 'x' }), /모델과 추론 강도만/);
  assert.throws(() => f.engine.setSessionModel(cli.id, null), /형식/);
  const working = f.store.get('sessions', cli.id);
  f.store.put('sessions', { ...working, state: 'working' });
  assert.throws(() => f.engine.setSessionModel(cli.id, { model: 'opus' }), /실행 중이거나/, 'not while it works');
  f.store.put('sessions', { ...working, state: 'idle' });
  f.store.put('runs', { id: 'open-run', status: 'waiting_result', sessionId: cli.id, reviewerId: null, workerId: null, criteria: [] });
  assert.throws(() => f.engine.setSessionModel(cli.id, { model: 'opus' }), /미종료 목표/, 'not while an open goal uses it');
  assert.equal(f.delivered, 0, 'changing the model calls no model');
});

test('a manually connected app chat (mailbox) never keeps a model even when one is sent', async t => {
  const f = await engineWith(t);
  const made = await f.engine.mailboxSession({ provider: 'claude', interface: 'app', cwd: f.folder, model: 'opus', effort: 'high' });
  assert.deepEqual([made.session.model, made.session.effort, made.session.interface], [null, null, 'app']);
  assert.deepEqual([f.store.get('sessions', made.session.id).model, f.store.get('sessions', made.session.id).effort], [null, null]);
  const cli = await f.engine.mailboxSession({ provider: 'claude', interface: 'cli', cwd: f.folder, model: 'opus' });
  assert.equal(cli.session.model, 'opus', 'a manual CLI connection keeps its chosen model');
});

test('the quick-start screen shows one summary line, sends only choices that differ from the defaults, and says when a provider has no list', () => {
  const options = { folders: ['/w'], minutes: [60], completions: ['confirm'], presets: ['solo', 'review', 'lead'], models: modelCatalog() };
  const providers = [{ provider: 'claude', label: 'Claude Code', usable: true }, { provider: 'codex', label: 'Codex', usable: true },
    { provider: 'gemini', label: 'Gemini CLI', usable: true }];
  const selection = { folder: '/w', provider: 'claude', completion: 'confirm', minutes: 60, preset: 'review', reviewer: 'claude' };
  assert.deepEqual(modelChoiceFor(options, 'claude', 'lead', selection).model, 'claude-opus-5-5');
  assert.equal(modelLine(modelChoiceFor(options, 'claude', 'lead', selection), 'claude'), 'Opus 5.5 · 높음');
  assert.equal(modelLine(modelChoiceFor(options, 'claude', 'actor', selection), 'claude'), 'Sonnet 5.5 · 보통');
  assert.equal(modelLine(modelChoiceFor(options, 'codex', 'lead', selection), 'codex'), 'GPT 6 Sol · 높음');
  assert.equal(modelLine(modelChoiceFor(options, 'gemini', 'lead', selection), 'gemini'), 'gemini 기본 모델');
  const html = renderQuickOptions(options, providers, selection);
  assert.match(html, /모델 · 추론 강도: 실행 Sonnet 5\.5 · 보통 \/ 리뷰 Fable 5\.2 · 보통/,
    'the executing agent shows the executor default (what the server creates)');
  assert.match(html, /data-qs-model-input="main"[^>]*value="claude-sonnet-5-5"/);
  assert.match(renderQuickOptions(options, providers, { ...selection, preset: 'lead' }), /모델 · 추론 강도: 총괄 Opus 5\.5 · 높음/,
    'the lead preset shows the lead default');
  assert.equal(modelsRequest(options, selection, 'claude'), undefined, 'nothing to send while everything is the default');
  const picked = { ...selection, models: { main: { model: 'opus' } } };
  assert.deepEqual(modelsRequest(options, picked, 'claude'), { main: { model: 'opus', effort: 'medium' } });
  assert.equal(modelsRequest(options, { ...selection, models: { main: { model: 'claude-sonnet-5-5' } } }, 'claude'), undefined, 'choosing the default sends nothing');
  const geminiLead = renderQuickOptions(options, providers, { ...selection, provider: 'gemini', preset: 'solo' });
  assert.match(geminiLead, /data-qs-model-input="main"/);
  assert.ok(!/data-qs-main-model/.test(geminiLead));
});

test('Codex preserves selected effort beyond the old static list; other providers and malformed input retain their guards', () => {
  const base = { cwd: '/w', mode: 'read-only', requestedId: '5b0c1a64-8d0d-4f2b-9f2e-000000000001', authMode: 'subscription' };
  const old = invocation({ ...base, provider: 'codex', model: 'gpt-6-sol', effort: 'xhigh' });
  assert.ok(old.args.includes('--model=gpt-6-sol'));
  assert.ok(old.args.includes('model_reasoning_effort="xhigh"'));
  assert.equal(old.notes, undefined);
  assert.equal(invocation({ ...base, provider: 'codex', model: 'gpt-6-sol', effort: 'high' }).notes, undefined, 'a listed effort has no note');
  assert.equal(invocation({ ...base, provider: 'claude', model: 'opus', effort: 'minimal' }).args.some(a => /--effort/.test(a)), false);
  assert.throws(() => invocation({ ...base, provider: 'codex', model: 'gpt-6-sol', effort: 'a"b' }), /추론 강도/);
});

test('verified managed Codex folder option is passed to both new and resumed CLI calls without changing sandbox', () => {
  const session = { provider: 'codex', cwd: '/w', mode: 'read-only', model: 'gpt-6.1-sol', effort: 'high' };
  for (const s of [session, { ...session, nativeId: '00000000-0000-4000-8000-000000000001' }]) {
    const ordinary = invocation(s), managed = invocation(s, null, null, { skipGitRepoCheck: true });
    assert.equal(ordinary.args.includes('--skip-git-repo-check'), false);
    assert.equal(managed.args.includes('--skip-git-repo-check'), true);
    assert.ok(managed.args.includes('sandbox_mode="read-only"'));
  }
});
