import test from 'node:test';
import { CLAUDE_ACTOR_TOOLS } from '../src/core/tool-names.js';
import assert from 'node:assert/strict';
import { mkdtemp, realpath, mkdir, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { Store } from '../src/core/store.js';
import { Engine } from '../src/engine.js';
import { CliAdapters } from '../src/agents/adapters.js';
import { DETECT_TTL_MS, PROVIDERS, autoName, defaultAgentMode, describeAgent, findExecutable } from '../src/agents/detect.js';
import { MODE_SUPPORT, invocation, modeSupport } from '../src/agents/providers/cli.js';
import { ROLE_RULE } from '../public/views/render-agents.js';
import { authReadiness } from '../src/agents/auth.js';
import { renderDetect } from '../public/views/render-agents.js';

const step = (id, status, detail = '') => ({ id, label: id, status, detail });
const diagnosis = (...checks) => ({
  checks: [step('installed', 'ready', '1.2.3\nextra'), step('cwd', 'ready', '/work'), ...checks, step('roundtrip', 'unknown')]
});
const describe = (provider, checks, executable = '/usr/local/bin/x') => describeAgent(provider, { diagnosis: diagnosis(...checks), executable });

test('a logged-in CLI is usable and shows its real executable path and first version line', () => {
  const row = describe('codex', [step('login', 'ready'), step('auth', 'ready'), step('trust', 'ready')]);
  assert.deepEqual([row.state, row.usable, row.line, row.action], ['ready', true, '로그인됨, 바로 사용 가능.', { kind: 'use' }]);
  assert.deepEqual([row.command, row.path, row.version], ['codex', '/usr/local/bin/x', '1.2.3']);
  assert.ok(row.checks.every(c => c.id !== 'roundtrip'), 'the not-yet-checked round trip is not listed as a check');
});

test('a missing CLI says so and offers the install command and the official page', () => {
  const row = describeAgent('claude', { diagnosis: { checks: [step('installed', 'blocked'), step('cwd', 'ready')] }, executable: null });
  assert.deepEqual([row.state, row.usable, row.path, row.version, row.line], ['not-installed', false, null, null, '설치 안 됨. 아래 명령으로 설치한 뒤 터미널에서 로그인하세요: claude auth login']);
  assert.deepEqual(row.action, { kind: 'install', command: PROVIDERS.claude.install, url: PROVIDERS.claude.docs });
});

test('login needed tells which terminal command to run; a login by API key is told apart from no login', () => {
  const none = describe('codex', [step('login', 'blocked'), step('auth', 'blocked')]);
  assert.equal(none.state, 'login-needed');
  assert.equal(none.line, '로그인 필요. 터미널에서 codex login을(를) 실행하세요.');
  assert.deepEqual(none.action, { kind: 'login', command: 'codex login' });
  const api = describe('claude', [step('login', 'ready'), step('auth', 'blocked'), step('trust', 'ready')]);
  assert.equal(api.state, 'auth-mismatch', 'logged in, but not by subscription');
  assert.match(api.line, /구독 로그인이 아닙니다.*claude auth login/);
  assert.equal(api.usable, false, 'a different billing route is never used silently');
});

test('Gemini: unselected login, untrusted folder, and a ready state that admits the login is not verified yet', () => {
  const noAuth = describe('gemini', [step('auth', 'blocked'), step('login', 'unknown')]);
  assert.equal(noAuth.state, 'login-needed');
  assert.match(noAuth.line, /gemini를 실행해 \/auth/);
  const trust = describe('gemini', [step('auth', 'ready'), step('login', 'unknown'), step('trust', 'blocked')]);
  assert.deepEqual([trust.state, trust.action.kind], ['trust-needed', 'trust']);
  const ready = describe('gemini', [step('auth', 'ready'), step('login', 'unknown'), step('trust', 'ready')]);
  assert.equal(ready.usable, true);
  assert.match(ready.line, /로그인은 첫 목표를 시작할 때 확인합니다/);
});

test('an unreadable CLI settings file is shown as unverified with the reason, and is not usable', () => {
  const row = describe('gemini', [step('settings', 'blocked', 'CLI 설정 파일을 확인할 수 없습니다.')]);
  assert.deepEqual([row.state, row.usable], ['unverified', false]);
  assert.match(row.line, /CLI 설정 파일을 확인할 수 없습니다\./);
});

test('findExecutable scans PATH in order, honours PATHEXT on Windows, and returns null when nothing runs', async () => {
  const have = new Set([path.join('/b', 'codex'), path.join('/c', 'codex')]);
  const test = async file => { if (!have.has(file)) throw new Error('no'); };
  assert.equal(await findExecutable('codex', { env: { PATH: '/a:/b:/c' }, platform: 'linux', test }), path.join('/b', 'codex'));
  assert.equal(await findExecutable('gemini', { env: { PATH: '/a:/b' }, platform: 'linux', test }), null);
  assert.equal(await findExecutable('codex', { env: {}, platform: 'linux', test }), null, 'no PATH at all');
  const exe = new Set([path.join('C:\\tools', 'codex.CMD')]);
  const winTest = async file => { if (!exe.has(file)) throw new Error('no'); };
  const found = await findExecutable('codex', { env: { PATH: 'C:\\tools;D:\\x', PATHEXT: '.EXE;.CMD' }, platform: 'win32', test: winTest });
  assert.equal(found, path.join('C:\\tools', 'codex.CMD'));
});

test('automatic names are provider plus folder and add a number only on a clash', () => {
  assert.equal(autoName('codex', 'agent-roundtable', []), 'Codex · agent-roundtable');
  assert.equal(autoName('codex', 'agent-roundtable', ['Codex · agent-roundtable']), 'Codex · agent-roundtable 2');
  assert.equal(autoName('codex', 'agent-roundtable', ['Codex · agent-roundtable', 'Codex · agent-roundtable 2']), 'Codex · agent-roundtable 3');
  assert.equal(autoName('claude', 'x', ['Codex · x']), 'Claude Code · x');
});

// 감지는 준비 검사(diagnose)를 그대로 쓴다. 테스트는 CLI를 실제로 부르지 않고 diagnose를 대체한다.
function engineWith(diagnose, clock = { now: 1000 }) {
  const adapters = new CliAdapters();
  let calls = 0;
  adapters.diagnose = async input => { calls++; return diagnose(input); };
  const store = new Store(), engine = new Engine(store, { adapters, now: () => clock.now });
  return { engine, store, adapters, clock, get calls() { return calls; } };
}
const ready = ({ provider }) => ({
  provider, canTest: true,
  checks: [step('installed', 'ready', '1.0'), step('cwd', 'ready'), step('login', 'ready'), step('auth', 'ready'), step('trust', 'ready')]
});

test('detection asks the three selectable providers once, caches for 30 seconds per folder, and refresh bypasses the cache', async t => {
  const f = engineWith(ready);
  t.after(async () => { await f.engine.shutdown(); f.store.close(); });
  const first = await f.engine.detectAgents({ cwd: '/work' });
  assert.deepEqual(first.map(a => a.provider), ['codex', 'claude', 'antigravity']);
  assert.equal(f.calls, 3);
  f.clock.now += DETECT_TTL_MS - 1;
  assert.equal(await f.engine.detectAgents({ cwd: '/work' }), first, 'same object from the cache');
  assert.equal(f.calls, 3);
  await f.engine.detectAgents({ cwd: '/other' });
  assert.equal(f.calls, 6, 'another folder is detected again');
  await f.engine.detectAgents({ cwd: '/other', refresh: true });
  assert.equal(f.calls, 9, 'refresh asks again');
  f.clock.now += DETECT_TTL_MS;
  await f.engine.detectAgents({ cwd: '/other' });
  assert.equal(f.calls, 12, 'an expired cache asks again');
});

test('one-click creation uses the recent folder, role actor, workspace-write, subscription, an automatic unique name, and no model call', async t => {
  const folder = await realpath(await mkdtemp(path.join(os.tmpdir(), 'roundtable-quick-')));
  const f = engineWith(ready);
  t.after(async () => { await f.engine.shutdown(); f.store.close(); });
  let delivered = 0;
  f.adapters.deliver = async () => { delivered++; return { status: 'succeeded' }; };
  const first = await f.engine.quickAgent({ provider: 'codex' }, folder);
  const made = [first.provider, first.role, first.mode, first.authMode, first.cwd, first.interface];
  assert.deepEqual(made, ['codex', 'actor', 'workspace-write', 'subscription', folder, 'cli']);
  assert.equal(first.name, `Codex · ${path.basename(folder)}`);
  assert.equal(first.nativeId, null, 'no real turn yet, the connection is checked at the first goal');
  const second = await f.engine.quickAgent({ provider: 'codex', role: 'reviewer' }, '/not/used');
  assert.equal(second.cwd, folder, 'the folder of the newest agent is reused instead of the fallback');
  assert.equal(second.name, `Codex · ${path.basename(folder)} 2`);
  assert.equal(second.role, 'reviewer');
  assert.equal(delivered, 0);
  assert.equal(f.store.all('sessions').length, 2);
});

test('one-click creation refuses unavailable providers with the same sentence the list shows, and rejects bad input', async t => {
  const folder = await realpath(await mkdtemp(path.join(os.tmpdir(), 'roundtable-quick-')));
  const f = engineWith(input => (input.provider === 'claude'
    ? { checks: [step('installed', 'blocked'), step('cwd', 'ready')] } : ready(input)));
  t.after(async () => { await f.engine.shutdown(); f.store.close(); });
  await assert.rejects(f.engine.quickAgent({ provider: 'claude' }, folder), error => error.status === 409 && /설치 안 됨/.test(error.message));
  await assert.rejects(f.engine.quickAgent({ provider: 'unknown' }, folder), /공급자/);
  await assert.rejects(f.engine.quickAgent({ provider: 'codex', role: 'boss' }, folder), /역할/);
  assert.equal(f.store.all('sessions').length, 0, 'nothing was created');
});

test('recentFolder takes the newest of goals and agents together, then the fallback', async t => {
  const f = engineWith(ready);
  // 실제 폴더를 쓴다: 지워졌거나 작업 폴더로 못 쓰는 곳은 건너뛴다(2026-11-30 첫 실행 결함).
  const root = await realpath(await mkdtemp(path.join(os.tmpdir(), 'roundtable-recent-'))), made = {};
  for (const name of ['agent', 'goal', 'old-goal', 'newer-agent']) await mkdir(made[name] = path.join(root, name));
  t.after(async () => { await f.engine.shutdown(); f.store.close(); await rm(root, { recursive: true, force: true }); });
  assert.equal(f.engine.recentFolder('/fallback'), '/fallback');
  f.store.put('sessions', { id: 's1', cwd: made.agent, createdAt: 5 });
  assert.equal(f.engine.recentFolder('/fallback'), made.agent);
  f.store.put('runs', { id: 'r1', cwd: made.goal, createdAt: 9 });
  f.store.put('runs', { id: 'r0', cwd: made['old-goal'], createdAt: 1 });
  assert.equal(f.engine.recentFolder('/fallback'), made.goal);
  f.store.put('sessions', { id: 's2', cwd: made['newer-agent'], createdAt: 12 });
  assert.equal(f.engine.recentFolder('/fallback'), made['newer-agent'], 'an agent newer than the newest goal wins');
});

test('concurrent detections share one run, and one-click creation reuses the cache instead of detecting again', async t => {
  const folder = await realpath(await mkdtemp(path.join(os.tmpdir(), 'roundtable-share-')));
  const f = engineWith(ready);
  t.after(async () => { await f.engine.shutdown(); f.store.close(); });
  const [a, b] = await Promise.all([f.engine.detectAgents({ cwd: folder }), f.engine.detectAgents({ cwd: folder })]);
  assert.equal(a, b, 'the second caller got the same result');
  assert.equal(f.calls, 3, 'three providers were asked once, not twice');
  await f.engine.quickAgent({ provider: 'codex' }, folder);
  assert.equal(f.calls, 3, 'creating an agent within 30 seconds does not detect again');
  f.clock.now += DETECT_TTL_MS;
  await f.engine.quickAgent({ provider: 'claude' }, folder);
  assert.equal(f.calls, 6, 'an expired detection is refreshed once');
});

test('two simultaneous one-click creations get different names', async t => {
  const folder = await realpath(await mkdtemp(path.join(os.tmpdir(), 'roundtable-names-')));
  const f = engineWith(ready);
  t.after(async () => { await f.engine.shutdown(); f.store.close(); });
  const [first, second] = await Promise.all([f.engine.quickAgent({ provider: 'codex' }, folder), f.engine.quickAgent({ provider: 'codex' }, folder)]);
  const base = `Codex · ${path.basename(folder)}`;
  assert.deepEqual([first.name, second.name].sort(), [base, `${base} 2`]);
});

test('the Gemini replacement notice is its own line and does not contradict the status line', () => {
  const row = describe('gemini', [step('auth', 'ready'), step('login', 'unknown'), step('trust', 'ready')]);
  assert.match(row.notice, /개인 Google 계정 로그인은 2026-06-18부로 종료됐습니다\. API 키·엔터프라이즈는 계속 지원됩니다\./);
  assert.doesNotMatch(row.line, /2026-06-18|Antigravity|agy/, 'the status line says nothing about the retirement');
  assert.equal(describe('codex', [step('login', 'ready'), step('auth', 'ready')]).notice, null);
});

test('Gemini with the retired personal Google login is a warning without a use button, and one-click creation refuses it', async t => {
  const personal = describe('gemini', [{ ...step('auth', 'ready'), authType: 'oauth-personal' }, step('login', 'unknown'), step('trust', 'ready')]);
  assert.deepEqual([personal.state, personal.usable], ['retired-login', false]);
  assert.equal(personal.line, '개인 Google 계정 로그인은 2026-06-18부로 종료됐습니다. API 키로 로그인하세요.');
  assert.doesNotMatch(renderDetect([personal]), /data-quick=/, 'no use button is shown');
  const other = describe('gemini', [{ ...step('auth', 'ready'), authType: 'gemini-api-key' }, step('login', 'unknown'), step('trust', 'ready')]);
  assert.equal(other.usable, true, 'only the personal login is retired');
  const folder = await realpath(await mkdtemp(path.join(os.tmpdir(), 'roundtable-retired-')));
  const retired = { checks: [step('installed', 'ready', '0.63'), step('cwd', 'ready'), { ...step('auth', 'ready'), authType: 'oauth-personal' },
    step('login', 'unknown'), step('trust', 'ready')] };
  const f = engineWith(input => (input.provider === 'gemini' ? retired : ready(input)));
  t.after(async () => { await f.engine.shutdown(); f.store.close(); });
  await assert.rejects(f.engine.quickAgent({ provider: 'gemini' }, folder), error => error.status === 400 || error.status === 409, 'Gemini cannot be created any more (hidden provider)');
  assert.equal(f.store.all('sessions').length, 0);
});

test('the Gemini readiness check reports which auth type is selected', async () => {
  const runner = async () => ({ code: 0, stdout: '1.0', stderr: '' });
  const readSettings = async () => ({ security: { auth: { selectedType: 'oauth-personal' } } });
  const result = await authReadiness({ provider: 'gemini', cwd: '/work', authMode: 'subscription' }, runner, { readSettings });
  assert.equal(result.checks.find(c => c.id === 'auth').authType, 'oauth-personal');
  const none = await authReadiness({ provider: 'gemini', cwd: '/work', authMode: 'subscription' }, runner, { readSettings: async () => null });
  assert.equal(none.checks.find(c => c.id === 'auth').authType, null);
});

test('role defaults: the work agent may edit files in its folder, the reviewer and the coordinator are read-only', async t => {
  assert.deepEqual(['actor', 'reviewer', 'coordinator', undefined].map(defaultAgentMode), ['workspace-write', 'read-only', 'read-only', 'read-only']);
  const folder = await realpath(await mkdtemp(path.join(os.tmpdir(), 'roundtable-roles-')));
  const f = engineWith(ready);
  t.after(async () => { await f.engine.shutdown(); f.store.close(); });
  const modes = [];
  for (const role of ['actor', 'reviewer']) modes.push((await f.engine.quickAgent({ provider: 'codex', role }, folder)).mode);
  assert.deepEqual(modes, ['workspace-write', 'read-only']);
  assert.match(ROLE_RULE.actor, /이 프로젝트 폴더 안에서만 파일을 고칠 수 있습니다/);
  assert.equal(ROLE_RULE.reviewer, '리뷰는 읽기 전용입니다.');
  const html = renderDetect([describe('codex', [step('login', 'ready'), step('auth', 'ready'), step('trust', 'ready')])], 'actor');
  assert.ok(html.includes(ROLE_RULE.actor) && html.includes(ROLE_RULE.reviewer), 'the agent list says both rules in one line');
});

test('the provider flags per mode are the existing ones: codex sandbox, claude tool limit, gemini approval mode', () => {
  const session = (provider, mode, nativeId = null) => ({ provider, mode, cwd: '/work', nativeId, requestedId: 'rid', authMode: 'subscription' });
  const args = (provider, mode, nativeId) => invocation(session(provider, mode, nativeId)).args;
  const codexNew = args('codex', 'workspace-write'), codexReadOnly = args('codex', 'read-only');
  assert.deepEqual([codexNew[codexNew.indexOf('-s') + 1], codexNew.includes('sandbox_mode="workspace-write"')], ['workspace-write', true]);
  assert.deepEqual([codexReadOnly[codexReadOnly.indexOf('-s') + 1], codexReadOnly.includes('sandbox_mode="read-only"')], ['read-only', true]);
  const resumed = args('codex', 'workspace-write', '0b7e3b46-0000-4000-8000-000000000001');
  assert.equal(resumed.includes('sandbox_mode="workspace-write"'), true, 'a resumed turn keeps the mode');
  const claudeWrite = args('claude', 'workspace-write'), claudeRead0 = args('claude', 'read-only');
  assert.equal(claudeWrite[claudeWrite.indexOf('--tools') + 1], CLAUDE_ACTOR_TOOLS.join(','), 'claude: an execution session gets the explicit list that includes Glob and Grep (the default tools of Claude Code 2.1 have neither)');
  for (const name of ['Bash', 'Read', 'Write', 'Edit', 'Glob', 'Grep']) assert.ok(CLAUDE_ACTOR_TOOLS.includes(name), name);
  for (const name of ['SendMessage', 'RemoteTrigger', 'ScheduleWakeup', 'PushNotification']) assert.equal(CLAUDE_ACTOR_TOOLS.includes(name), false, `${name} is not opened to a managed session`);
  for (const list of [claudeWrite, claudeRead0]) {
    const at = list.indexOf('--strict-mcp-config');
    assert.deepEqual([at > -1, list[list.indexOf('--mcp-config') + 1]], [true, '{"mcpServers":{}}'], 'no user-level MCP server comes up in either mode');
  }
  assert.equal(claudeWrite[claudeWrite.indexOf('--permission-mode') + 1], 'acceptEdits', 'headless edits need acceptEdits; manual would deny every edit');
  assert.equal(claudeRead0[claudeRead0.indexOf('--permission-mode') + 1], 'manual');
  for (const list of [claudeWrite, claudeRead0]) assert.equal(list[list.indexOf('--permission-prompts') + 1], 'none',
    'anything else that needs approval is denied');
  const claudeRead = args('claude', 'read-only');
  assert.deepEqual(claudeRead.slice(claudeRead.indexOf('--tools'), claudeRead.indexOf('--tools') + 2), ['--tools', 'Read,Glob,Grep']);
  assert.equal(args('gemini', 'workspace-write')[args('gemini', 'workspace-write').indexOf('--approval-mode') + 1], 'auto_edit',
    'default would wait for approval in headless mode');
  assert.equal(args('gemini', 'workspace-write').includes('yolo'), false);
  assert.equal(args('gemini', 'read-only')[args('gemini', 'read-only').indexOf('--approval-mode') + 1], 'plan');
});

test('a quick start never reuses a read-only work agent, but reuses one that may edit files', async t => {
  const folder = await realpath(await mkdtemp(path.join(os.tmpdir(), 'roundtable-reuse-')));
  const f = engineWith(ready);
  t.after(async () => { await f.engine.shutdown(); f.store.close(); });
  const readOnly = f.engine.store.get('sessions', (await f.engine.createSession({ provider: 'codex', cwd: folder, mode: 'read-only', role: 'actor' })).id);
  const fresh = await f.engine.quickAgentFor('codex', folder, folder);
  assert.equal(fresh.created, true);
  assert.notEqual(fresh.session.id, readOnly.id);
  assert.equal(fresh.session.mode, 'workspace-write');
  const again = await f.engine.quickAgentFor('codex', folder, folder);
  assert.deepEqual([again.created, again.session.id], [false, fresh.session.id], 'the editing agent is reused');
});

test('turning file editing on and off: only while idle, only for managed agents, with an event, never changing the folder', async t => {
  const folder = await realpath(await mkdtemp(path.join(os.tmpdir(), 'roundtable-mode-')));
  const f = engineWith(ready);
  t.after(async () => { await f.engine.shutdown(); f.store.close(); });
  const agent = await f.engine.createSession({ provider: 'claude', cwd: folder, mode: 'read-only', role: 'actor' });
  const on = f.engine.setSessionMode(agent.id, 'workspace-write');
  assert.deepEqual([on.mode, on.cwd, f.engine.session(agent.id).mode], ['workspace-write', folder, 'workspace-write']);
  assert.equal(f.store.events().some(e => e.kind === 'session.mode' && e.data.mode === 'workspace-write' && e.data.sessionId === agent.id), true);
  assert.equal(f.engine.setSessionMode(agent.id, 'workspace-write').mode, 'workspace-write', 'the same value is a no-op');
  assert.throws(() => f.engine.setSessionMode(agent.id, 'root'), /허용 범위를 선택하세요/);
  const run = await f.engine.createRun({ sessionId: agent.id, decisionFlow: false, goal: 'busy', criteria: [{ label: 'h', type: 'manual' }] });
  assert.throws(() => f.engine.setSessionMode(agent.id, 'read-only'), error => error.status === 409 && /미종료 목표/.test(error.message));
  assert.equal(f.engine.session(agent.id).mode, 'workspace-write', 'refused while a goal uses it');
  f.engine.change(run.id, 'stop');
  assert.equal(f.engine.setSessionMode(agent.id, 'read-only').mode, 'read-only');
  f.store.put('deliveries', { id: 'pending', runId: run.id, sessionId: agent.id, version: 1, status: 'queued', kind: 'work' });
  assert.throws(() => f.engine.setSessionMode(agent.id, 'workspace-write'), error => error.status === 409, 'refused with a waiting delivery');
  f.store.put('deliveries', { id: 'pending', runId: run.id, sessionId: agent.id, version: 1, status: 'cancelled', kind: 'work' });
  f.engine.editingSessions.add(agent.id);
  assert.throws(() => f.engine.setSessionMode(agent.id, 'workspace-write'), /수정 중/);
  f.engine.editingSessions.delete(agent.id);
  const mailbox = { ...f.engine.session(agent.id), transport: 'mailbox' };
  f.store.put('sessions', mailbox);
  assert.throws(() => f.engine.setSessionMode(agent.id, 'workspace-write'), error => error.status === 409 && /직접 확인 연결/.test(error.message));
});

test('the readiness check reads only the CLI help to see that the mode flags exist (no model call) and reports a missing flag without blocking', async () => {
  const help = provider => MODE_SUPPORT[provider].needs.join(' ');
  for (const provider of Object.keys(MODE_SUPPORT)) {
    const calls = [];
    const ok = await modeSupport(provider, async (command, args) => { calls.push([command, ...args]); return { code: 0, stdout: help(provider), stderr: '' };
      });
    assert.deepEqual([ok.id, ok.status, calls.length], ['modes', 'ready', 1], provider);
    assert.deepEqual(calls[0].slice(1), MODE_SUPPORT[provider].args, 'only a help command is run');
    const gap = await modeSupport(provider, async () => ({ code: 0, stdout: 'nothing useful', stderr: '' }));
    assert.deepEqual([gap.status, MODE_SUPPORT[provider].needs.every(token => gap.detail.includes(token))], ['unknown', true], 'every missing value is named');
    assert.equal((await modeSupport(provider, async () => ({ code: 1, stdout: '', stderr: 'boom' }))).status, 'unknown');
    assert.equal((await modeSupport(provider, async () => { throw new Error('spawn'); })).status, 'unknown');
  }
  assert.ok(MODE_SUPPORT.claude.needs.includes('acceptEdits') && MODE_SUPPORT.gemini.needs.includes('auto_edit'),
    'the values the invocation uses are the ones checked');
});

test('a reviewer cannot be switched to file editing, becoming a reviewer drops it to read-only, and busy agents refuse the switch', async t => {
  const folder = await realpath(await mkdtemp(path.join(os.tmpdir(), 'roundtable-mode2-')));
  const f = engineWith(ready);
  t.after(async () => { await f.engine.shutdown(); f.store.close(); });
  const reviewer = await f.engine.createSession({ provider: 'claude', cwd: folder, mode: 'read-only', role: 'reviewer' });
  assert.throws(() => f.engine.setSessionMode(reviewer.id, 'workspace-write'), error => error.status === 400
    && error.message === '리뷰는 읽기 전용입니다. 파일을 고치려면 실행 에이전트를 쓰세요.');
  assert.equal(f.engine.session(reviewer.id).mode, 'read-only');
  assert.equal(f.engine.setSessionMode(reviewer.id, 'read-only').mode, 'read-only', 'turning it off stays possible');
  const actor = await f.engine.createSession({ provider: 'codex', cwd: folder, mode: 'workspace-write', role: 'actor' });
  const original = f.engine.session(actor.id);
  f.adapters.updateSession = async () => ({ state: 'idle' });
  Object.assign(original, { interface: 'app', connection: 'app-server', nativeId: '0b7e3b46-0000-4000-8000-000000000009' });
  f.store.put('sessions', original);
  const edited = await f.engine.updateSession(actor.id, { role: 'reviewer' });
  assert.deepEqual([edited.role, edited.mode], ['reviewer', 'read-only'], 'switching the role drops the permission');
  assert.equal(edited.nameSource, undefined, 'a role change alone does not mark the name as the user\'s');
  const named = await f.engine.updateSession(actor.id, { name: '내가 지은 이름' });
  assert.deepEqual([named.name, named.nameSource], ['내가 지은 이름', 'user'], 'a name the user typed is marked so the automatic name leaves it alone');
  const same = await f.engine.updateSession(actor.id, { name: '내가 지은 이름', instructions: '설명' });
  assert.equal(same.nameSource, 'user');
  const worker = await f.engine.createSession({ provider: 'claude', cwd: folder, mode: 'read-only', role: 'actor' });
  for (const state of ['working', 'unknown', 'approval_required']) {
    f.store.put('sessions', { ...f.engine.session(worker.id), state });
    assert.throws(() => f.engine.setSessionMode(worker.id, 'workspace-write'),
      error => error.status === 409 && /작업 중이거나 확인 대기 중/.test(error.message), state);
  }
  f.store.put('sessions', { ...f.engine.session(worker.id), state: 'idle' });
  f.engine.running.set(worker.id, { controller: new AbortController(), promise: Promise.resolve() });
  assert.throws(() => f.engine.setSessionMode(worker.id, 'workspace-write'), error => error.status === 409,
    'a running delivery without a goal (e.g. a connection test) also blocks');
  f.engine.running.delete(worker.id);
  assert.equal(f.engine.setSessionMode(worker.id, 'workspace-write').mode, 'workspace-write');
});
