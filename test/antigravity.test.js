// Antigravity(agy) 공급자: 인자, 이벤트 읽기(실측 이벤트 fixtures), 사용량, 읽기 전용 거절, 능력 값, 모델 목록, 역할 제한, 방해금지 사후 감지.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import path from 'node:path';
import { CliAdapters, invocation } from '../src/agents/adapters.js';
import { createEntryParser } from '../src/agents/providers/stream-entries.js';
import { antigravityTool, READ_ONLY_UNSUPPORTED } from '../src/agents/providers/antigravity.js';
import { connectionCapabilities, canTakeReadOnlyRoles, cliCommand, isSupportedProvider } from '../src/agents/providers/index.js';
import { CATALOG, modelCatalog, modelDefaults } from '../src/agents/models.js';
import { normalizeUsage } from '../src/agents/usage.js';
import { quietEnforcementKind } from '../src/goals/quiet-session-kind.js';
import { hardStopCheck } from '../src/goals/hard-stop.js';
import { resolvePreset } from '../src/goals/presets.js';
import { setDisabledProviders } from '../public/shared/labels.js';
// 이 파일은 실험 기능 Antigravity를 켠 상태의 동작을 본다(기본은 꺼짐, test/provider-switch.test.js).
process.env.ROUNDTABLE_ENABLE_ANTIGRAVITY = '1';
setDisabledProviders([]);

const fixture = name => readFileSync(new URL(`./fixtures/agy/${name}.jsonl`, import.meta.url), 'utf8').trim().split('\n').map(line => JSON.parse(line));
const runnerOf = (events, { code = 0 } = {}) => { const calls = [];const run = async (command, args, options) => { calls.push({ command, args, input: options.input });for (const event of events) options.onLine(JSON.stringify(event));return { code, spawned: true, reason: null, stdout: '', stderr: '' }; };run.calls = calls;return run; };
const auth = async () => ({ env: {}, source: 'test' });
const worker = (extra = {}) => ({ provider: 'antigravity', mode: 'workspace-write', cwd: '/work', model: 'gemini-3.8-flash-low', ...extra });

test('Antigravity arguments: prompt on stdin as one NDJSON user message, model by flag, resume by --conversation, no effort, no skip-permissions', () => {
  const fresh = invocation(worker());
  assert.equal(fresh.command, 'agy');
  assert.deepEqual(fresh.args, ['-p=', '--input-format=stream-json', '--output-format=stream-json', '--model=gemini-3.8-flash-low']);
  assert.equal(fresh.wrapInput('안녕\n둘째 줄'), `${JSON.stringify({ event: 'user', message: { content: '안녕\n둘째 줄' } })}\n`);
  const resumed = invocation(worker({ nativeId: 'c19c21ea-1b71-49b5-9a56-6fbb7361e74b', effort: 'high' }));
  assert.ok(resumed.args.includes('--conversation=c19c21ea-1b71-49b5-9a56-6fbb7361e74b'));
  assert.ok(!resumed.args.some(arg => /effort|dangerously|continue|sandbox|^-c$/.test(arg)), 'no effort flag (the model id carries it), never --continue or --dangerously-skip-permissions');
  assert.equal(invocation(worker({ model: null })).args.some(arg => arg.startsWith('--model')), false);
  assert.throws(() => invocation(worker({ model: 'bad model;rm' })), /모델 이름/);
});

test('Antigravity read-only sessions and deliveries are refused (not sent): the provider cannot guarantee read-only', async () => {
  assert.throws(() => invocation(worker({ mode: 'read-only' })), error => error.status === 409 && error.message === READ_ONLY_UNSUPPORTED);
  const adapter = new CliAdapters({ authenticate: auth, runner: runnerOf([]) });
  const result = await adapter.deliver(worker({ mode: 'read-only' }), { body: 'x' });
  assert.equal(result.status, 'not_sent');assert.match(result.reason, /읽기 전용/);
  assert.equal(adapter.runner.calls?.length ?? 0, 0, 'the CLI was never started');
  // 세션을 만들 때: 실행(actor, workspace-write)만 된다
  const make = input => new CliAdapters({ authenticate: auth }).session({ provider: 'antigravity', cwd: '/work', ...input });
  assert.equal(make({ role: 'actor', mode: 'workspace-write' }).provider, 'antigravity');
  for (const input of [{ role: 'actor', mode: 'read-only' }, { role: 'coordinator', mode: 'read-only' }, { role: 'reviewer', mode: 'read-only' }, { role: 'actor', mode: 'workspace-write', authMode: 'api' }])
    assert.throws(() => make(input), error => error.status === 409 || /구독/.test(error.message), JSON.stringify(input));
});

test('Antigravity first turn: the conversation id comes from init, text pieces are joined per step, usage is this call\'s step usage', async () => {
  const adapter = new CliAdapters({ authenticate: auth, runner: runnerOf(fixture('first-turn')) });
  const entries = [], events = [];
  const result = await adapter.deliver(worker(), { body: 'x' }, { onEvent: event => { events.push(event);if (event.kind === 'stream') entries.push(event.entry); } });
  assert.equal(result.status, 'succeeded');assert.match(result.nativeId, /^[0-9a-f-]{36}$/);assert.equal(result.result, 'OK.\n');
  assert.deepEqual(events.find(e => e.kind === 'identity'), { kind: 'identity', nativeId: result.nativeId });
  assert.deepEqual(entries.filter(e => e.type === 'text').map(e => e.text), ['OK.']);
  assert.equal(result.usage.total_tokens, 9841);assert.equal(result.usageScope, 'delivery');
  assert.equal(result.actualModel.model, 'gemini-3.8-flash-low');
});

test('Antigravity resume: the id must stay the same; result.usage is conversation-cumulative so the delivery uses the step usage only', async () => {
  const events = fixture('resume'), id = events[0].conversation_id;
  const resultEvent = events.find(e => e.event === 'result').result;
  assert.ok(resultEvent.usage.total_tokens > 12000, 'the result usage covers both turns');
  const adapter = new CliAdapters({ authenticate: auth, runner: runnerOf(events) });
  const result = await adapter.deliver(worker({ nativeId: id }), { body: 'x' });
  assert.equal(result.status, 'succeeded');assert.equal(result.nativeId, id);assert.match(result.result, /ZEBRA-42/);
  assert.equal(result.usage.total_tokens, 2264, 'only this call: the agent_response step of the resumed turn');
  await assert.rejects(() => adapter.deliver(worker({ nativeId: 'aaaaaaaa-1b71-49b5-9a56-6fbb7361e74b' }), { body: 'x' }), /불일치/);
});

test('Antigravity denial: a headless auto-denied tool shows as denied_actions, the delivery is refused with the denied tool named', async () => {
  const adapter = new CliAdapters({ authenticate: auth, runner: runnerOf(fixture('denied-read')) });
  const result = await adapter.deliver(worker(), { body: 'x' });
  assert.equal(result.status, 'refused');assert.deepEqual(result.denials?.map(d => d.tool) ?? result.denials, ['read_file']);
});

test('Antigravity stream entries: tool names are mapped to the names the screens and the quiet judge know; errors keep their message', () => {
  const parser = createEntryParser('antigravity'), out = [];
  for (const event of fixture('deny-rules')) out.push(...parser.push(event));
  const tools = out.filter(e => e.type === 'tool'), results = out.filter(e => e.type === 'tool_result');
  assert.ok(tools.some(e => e.tool === 'Write') && tools.some(e => e.tool === 'Bash' && /touch cmd-f1\.txt/.test(e.target)), JSON.stringify(tools.map(e => e.tool)));
  assert.ok(results.some(e => e.error === true && /user-configured deny rule/.test(e.text)), 'a deny-rule refusal is a tool_result error');
  assert.ok(out.every(e => e.type !== 'tool' || /^[A-Za-z0-9_:-]{1,128}$/.test(e.toolId)), 'tool ids pair a tool with its result');
  assert.equal(parser.push({ event: 'result', result: { status: 'ERROR' } }).length, 0);
  assert.deepEqual(antigravityTool('run_command', { CommandLine: 'git clean -fd' }), { tool: 'Bash', target: 'git clean -fd' });
  assert.deepEqual(antigravityTool('read_file', { Path: '/x/a.txt' }), { tool: 'Read', target: '/x/a.txt' });
  assert.equal(antigravityTool('search_web', { query: 'q' }).tool, 'search_web');
});

test('Antigravity usage normalizes input, output, cache read and the explicit total', () => {
  const u = normalizeUsage({ input_tokens: 9830, output_tokens: 2, thinking_tokens: 0, cache_read_tokens: 12, total_tokens: 9832 }, { provider: 'antigravity', scope: 'delivery' });
  assert.deepEqual([u.status, u.input, u.output, u.cacheRead, u.total], ['measured', 9830, 2, 12, 9832]);
});

test('Antigravity capabilities: a managed CLI worker without pre-approval and without read-only roles; Claude and Codex keep both', () => {
  const agy = connectionCapabilities({ provider: 'antigravity', transport: 'managed', interface: 'cli', mode: 'workspace-write' });
  assert.deepEqual([agy.automaticDelivery, agy.modelControl, agy.preApproval, agy.readOnlyRoles, agy.intakeCoordinator, agy.terminal], [true, true, false, false, false, false]);
  for (const provider of ['claude', 'codex']) { const c = connectionCapabilities({ provider, transport: 'managed', interface: 'cli' });assert.deepEqual([c.preApproval, c.readOnlyRoles], [true, true], provider); }
  assert.ok(isSupportedProvider('antigravity'));assert.equal(cliCommand('antigravity'), 'agy');assert.equal(cliCommand('claude'), 'claude');
  assert.equal(canTakeReadOnlyRoles('antigravity'), false);assert.equal(canTakeReadOnlyRoles('gemini'), true);
  assert.equal(quietEnforcementKind({ provider: 'antigravity', transport: 'managed' }), 'post-only', 'quiet mode can only detect afterwards');
});

test('Antigravity quiet mode is post-only: a run_command from the stream is judged by the hard-stop judge (git clean, uncheckable deletes)', () => {
  const { tool, target } = antigravityTool('run_command', { CommandLine: 'git clean -fd' });
  assert.equal(hardStopCheck({ tool, input: { command: target }, cwd: '/work', policy: { home: '/home/u', untracked: () => false } })?.id, 'destroy');
});

test('the Antigravity model list is everything `agy models` gives (27 ids, no filtering by company or name), with the user-decided defaults', () => {
  const expected = readFileSync(new URL('./fixtures/agy/models.tsv', import.meta.url), 'utf8').trim().split('\n').map(line => line.split('\t'));
  assert.equal(expected.length, 27);
  assert.deepEqual(CATALOG.antigravity.models.map(m => [m.id, m.label]), expected, 'same ids, same labels, same order as agy models');
  const ids = modelCatalog().antigravity.models.map(m => m.id);
  for (const id of ['gemini-4-neon-high', 'gemini-4-carbon-medium', 'gemini-3.8-flash-low', 'gemini-pro-orchestrator', 'claude-opus-5-5-high', 'gpt-oss-120b-medium']) assert.ok(ids.includes(id), id);
  assert.deepEqual([modelDefaults('antigravity', 'lead').model, modelDefaults('antigravity', 'reviewer').model, modelDefaults('antigravity', 'actor').model],
    ['gemini-4-neon-medium', 'gemini-4-carbon-medium', 'gemini-4-hydrogen-medium']);
  assert.equal(CATALOG.antigravity.noEffort, true);
});

test('no code filters Antigravity models by a name like "gemini" (the provider choice may be hidden, its models never)', () => {
  const walk = dir => readdirSync(dir, { withFileTypes: true }).flatMap(e => e.isDirectory() ? walk(path.join(dir, e.name)) : e.name.endsWith('.js') ? [path.join(dir, e.name)] : []);
  const hits = [];
  for (const file of [...walk('src'), ...walk('public')]) {
    const text = readFileSync(file, 'utf8');
    for (const [index, line] of text.split('\n').entries()) if (/\.(filter|some|find)\([^)]*gemini/i.test(line) && /model/i.test(line)) hits.push(`${file}:${index + 1}`);
  }
  assert.deepEqual(hits, []);
});

test('review presets never pick Antigravity as the reviewer; solo and worker use of it is fine', () => {
  const picked = resolvePreset({ preset: 'review' }, { workProvider: 'antigravity', usableProviders: ['antigravity', 'claude'], recentProviders: [] });
  assert.equal(picked.reviewerProvider, 'claude');
  const none = resolvePreset({ preset: 'review' }, { workProvider: 'antigravity', usableProviders: ['antigravity'], recentProviders: [] });
  assert.equal(none.status, 409);
  assert.equal(resolvePreset({ preset: 'solo' }, { workProvider: 'antigravity', usableProviders: ['antigravity'] }).preset, 'solo');
});

test('Antigravity deny rules for the quiet worker: direct hard-stop commands only, passed as --settings permissions.deny; none outside quiet mode', async () => {
  const { ANTIGRAVITY_QUIET_DENY_RULES } = await import('../src/agents/providers/antigravity.js');
  assert.ok(Object.isFrozen(ANTIGRAVITY_QUIET_DENY_RULES));
  for (const rule of ['command(rm)', 'command(git clean)', 'command(curl)', 'command(git push)']) assert.ok(ANTIGRAVITY_QUIET_DENY_RULES.includes(rule), rule);
  assert.ok(ANTIGRAVITY_QUIET_DENY_RULES.every(rule => /^command\([a-z][a-z -]*\)$/.test(rule)), 'only the command(<leading words>) syntax that the probe verified');
  assert.equal(invocation(worker()).args.some(arg => arg.startsWith('--settings')), false);
  const quiet = invocation(worker(), null, null, { denyRules: ANTIGRAVITY_QUIET_DENY_RULES });
  const setting = quiet.args.find(arg => arg.startsWith('--settings='));
  assert.deepEqual(JSON.parse(setting.slice('--settings='.length)), { permissions: { deny: [...ANTIGRAVITY_QUIET_DENY_RULES] } });
  assert.equal(invocation({ provider: 'claude', mode: 'workspace-write', cwd: '/w', requestedId: '11111111-1111-4111-8111-111111111111' }, null, null, { denyRules: ['command(rm)'] }).args.some(arg => arg.includes('command(rm)')), false, 'other providers ignore it');
});

test('the screens: Antigravity cannot be picked for lead or reviewer (with the short reason), is fine for the worker, and the new-agent list warns about post-only quiet mode', async () => {
  const { renderSetupRoles } = await import('../public/views/render-setup-roles.js');
  const { renderDetect } = await import('../public/views/render-agents.js');
  const { renderLeadSelection } = await import('../public/views/render-intake-lead.js');
  const providers = ['codex', 'claude', 'antigravity'].map(provider => ({ provider, usable: true, label: provider, line: '' }));
  const catalog = modelCatalog();
  const html = renderSetupRoles({ workMode: 'lead', worker: { provider: 'antigravity' }, reviewer: { provider: 'codex' } }, { providers, catalog, leadProvider: 'claude' });
  const rowOf = who => html.split('data-setup-role-row=').find(part => part.startsWith(`"${who}"`)) ?? '';
  assert.match(rowOf('reviewer'), /<option value="antigravity" disabled>Antigravity \(실험 기능\) — 읽기 전용 역할은 아직 지원하지 않음/);
  assert.doesNotMatch(rowOf('worker'), /value="antigravity"[^>]*disabled/);
  assert.match(renderLeadSelection('new', [], catalog, {}, providers), /<option value="antigravity" disabled>Antigravity \(실험 기능\) — 읽기 전용 역할은 아직 지원하지 않음/);
  const agents = [{ provider: 'antigravity', label: 'Antigravity', command: 'agy', state: 'ready', usable: true, line: '로그인됨', action: { kind: 'use' } }];
  assert.match(renderDetect(agents, 'actor'), /data-quick="antigravity"/);
  assert.match(renderDetect(agents, 'actor'), /실행된 뒤에 찾아냅니다/);
  const locked = renderDetect(agents, 'reviewer');
  assert.match(locked, /disabled data-quick-locked="antigravity"/);assert.match(locked, /읽기 전용 역할은 아직 지원하지 않음/);
});

test('Gemini is hidden as a provider choice (decision 2026-11-23) but stays readable: no new Gemini agents, no CLI probe, pickers omit it unless it is the current value, the code path and existing sessions keep working', async () => {
  const { HIDDEN_PROVIDERS, isSelectableProvider } = await import('../src/agents/providers/index.js');
  const { selectableProviderNames, PROVIDER_NAMES } = await import('../public/shared/labels.js');
  const { renderLeadSelection } = await import('../public/views/render-intake-lead.js');
  assert.deepEqual([...HIDDEN_PROVIDERS], ['gemini']);assert.equal(isSelectableProvider('gemini'), false);assert.equal(isSelectableProvider('antigravity'), true);
  assert.throws(() => new CliAdapters({ authenticate: auth }).session({ provider: 'gemini', cwd: '/work', mode: 'read-only' }), error => error.status === 409 && /Gemini CLI 연결은 새로 만들 수 없습니다/.test(error.message));
  const asked = [];
  const adapter = new CliAdapters({ runner: async (command, args) => { asked.push(command);return { code: 0, stdout: '1.0', stderr: '' }; } });
  await adapter.probe();
  assert.deepEqual(asked.filter((c, i) => asked.indexOf(c) === i).sort(), ['agy', 'claude', 'codex'], 'the gemini CLI is never looked for');
  assert.deepEqual(selectableProviderNames(PROVIDER_NAMES).map(([id]) => id), ['claude', 'codex', 'antigravity']);
  assert.ok(selectableProviderNames(PROVIDER_NAMES, 'gemini').some(([id]) => id === 'gemini'), 'a role that is already Gemini still shows it');
  assert.doesNotMatch(renderLeadSelection('new', [], modelCatalog(), {}, null), /value="gemini"/);
  // 이미 있는 Gemini 세션(옛 백업을 복원한 데이터 포함): 인자·능력·검사 경로는 그대로다
  const old = { provider: 'gemini', transport: 'managed', interface: 'cli', mode: 'read-only', cwd: '/w', requestedId: '11111111-1111-4111-8111-111111111111' };
  assert.equal(invocation(old).command, 'gemini');assert.equal(connectionCapabilities(old).automaticDelivery, true);assert.equal(connectionCapabilities(old).readOnlyRoles, true);
});
