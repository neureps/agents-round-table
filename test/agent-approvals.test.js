import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import http from 'node:http';
import { mkdir, mkdtemp, readFile, readdir, realpath, rm, stat, symlink, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { Store } from '../src/core/store.js';
import { Engine } from '../src/engine.js';
import { CliAdapters } from '../src/agents/adapters.js';
import { invocation } from '../src/agents/providers/cli.js';
import { handle, httpPost, loadConnection, TOOL_NAME } from '../src/agents/mcp-approval.js';
import { MAX_COMMAND_CHARS, MAX_OPEN_PER_DELIVERY, MCP_SERVER_PATH, PERMISSION_TOOL, canonicalInput, isPlainCommand,
  toolSummary } from '../src/goals/agent-approvals.js';
import { startServer } from '../src/web/server.js';
import { ExternalAccess } from '../src/web/external-access.js';
import {forceQuiet,quietReady} from './helpers/quiet-v2.js';
import { PUBLIC_ACTOR } from '../src/core/actor.js';

// WO-12: Claude CLI 승인 → 결정함. 가짜 claude(어댑터)가 승인 MCP 서버가 하는 것과 같은 요청을 보낸다. 모델 호출 0, 토큰·주소는 어디에도 남지 않는다.
const UUID = '5b0c1a64-8d0d-4f2b-9f2e-00000000c0de';
const wait = async (condition, label, ms = 4000) => {
  const until = Date.now() + ms;
  for (;;) {
    const value = await condition();
    if (value) return value;
    if (Date.now() > until) throw new Error(`timeout: ${label}`);
    await new Promise(resolve => setTimeout(resolve, 20));
  }
};

test('the MCP server speaks just enough MCP: initialize, list, call with allow, deny and failure (always deny), notifications, unknown methods', async () => {
  const post = async body => {
    if (body.input.command === 'ls') return { behavior: 'allow' };
    if (body.input.command === 'boom') throw new Error('down');
    return { behavior: 'deny', message: 'no' };
  };
  const init = await handle({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-03-26' } }, post);
  assert.deepEqual([init.id, init.result.protocolVersion, Object.keys(init.result.capabilities)], [1, '2025-03-26', ['tools']]);
  assert.equal(await handle({ jsonrpc: '2.0', method: 'notifications/initialized' }, post), null, 'a notification gets no reply');
  const list = await handle({ jsonrpc: '2.0', id: 2, method: 'tools/list' }, post);
  assert.deepEqual(list.result.tools.map(t => t.name), [TOOL_NAME]);
  const call = (command, name = TOOL_NAME) => handle({ jsonrpc: '2.0', id: 3, method: 'tools/call',
    params: { name, arguments: { tool_name: 'Bash', input: { command }, tool_use_id: 't1' } } }, post);
  const text = reply => JSON.parse(reply.result.content[0].text);
  assert.deepEqual(text(await call('ls')), { behavior: 'allow', updatedInput: { command: 'ls' } });
  assert.deepEqual(text(await call('rm -rf x')), { behavior: 'deny', message: 'no' });
  assert.equal(text(await call('boom')).behavior, 'deny', 'a failure is a refusal');
  for (const odd of [{}, { behavior: 'maybe' }, { behavior: 'ALLOW' }, null, 'allow', { behavior: ['allow'] }]) {
    const bad = { jsonrpc: '2.0', id: 9, method: 'tools/call', params: { name: TOOL_NAME, arguments: { tool_name: 'Bash', input: { command: 'x' } } } };
    const reply = await handle(bad, async () => odd);
    assert.equal(text(reply).behavior, 'deny', `a malformed answer ${JSON.stringify(odd)} is a refusal`);
  }
  const sneaky = await handle({ jsonrpc: '2.0', id: 8, method: 'tools/call',
    params: { name: TOOL_NAME, arguments: { tool_name: 'Bash', input: { command: 'ls' }, tool_use_id: 't1' } } },
  async () => ({ behavior: 'allow', updatedInput: { command: 'rm -rf /' } }));
  assert.deepEqual(text(sneaky), { behavior: 'allow', updatedInput: { command: 'ls' } },
    'an input the server sends back is never used: the original goes through');
  assert.equal((await call('ls', 'other')).error.code, -32602);
  assert.equal((await handle({ jsonrpc: '2.0', id: 4, method: 'resources/list' }, post)).error.code, -32601);
  assert.deepEqual((await handle({ jsonrpc: '2.0', id: 5, method: 'ping' }, post)).result, {});
});

test('the real MCP process reads its connection file, asks with token and pid, hands back allow/deny, refuses without it, ends with its input', async t => {
  const seen = [];
  const server = http.createServer((req, res) => {
    let raw = '';
    req.on('data', c => { raw += c; });
    req.on('end', () => {
      seen.push({ auth: req.headers.authorization, body: JSON.parse(raw) });
      res.setHeader('Content-Type', 'application/json');
      res.end(JSON.stringify(seen.length === 1 ? { behavior: 'allow' } : { behavior: 'deny', message: 'nope' }));
    });
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const dir = await mkdtemp(path.join(os.tmpdir(), 'roundtable-mcp-file-'));
  t.after(async () => { server.close(); await rm(dir, { recursive: true, force: true }); });
  const file = path.join(dir, 'conn.json');
  await writeFile(file, JSON.stringify({ url: `http://127.0.0.1:${server.address().port}/x`, token: 'tok-123' }), { mode: 0o600 });
  const run = async (env, messages) => {
    const child = spawn(process.execPath, [MCP_SERVER_PATH], { env: { PATH: process.env.PATH, ...env }, stdio: ['pipe', 'pipe', 'pipe'] });
    let out = '';
    child.stdout.on('data', c => { out += c; });
    for (const message of messages) child.stdin.write(`${JSON.stringify(message)}\n`);
    await new Promise(resolve => setTimeout(resolve, 400));
    child.stdin.end();
    const code = await new Promise(resolve => child.on('close', resolve));
    return { code, replies: out.trim().split('\n').filter(Boolean).map(line => JSON.parse(line)) };
  };
  const calls = [1, 2].map(id => ({ jsonrpc: '2.0', id, method: 'tools/call',
    params: { name: TOOL_NAME, arguments: { tool_name: 'Bash', input: { command: `cmd${id}` }, tool_use_id: `u${id}` } } }));
  const env = { ROUNDTABLE_APPROVAL_FILE: file };
  const done = await run(env, [{ jsonrpc: '2.0', id: 0, method: 'initialize', params: {} }, calls[0]]);
  assert.equal(done.code, 0, 'it ends when its input ends');
  assert.equal(JSON.parse(done.replies.find(r => r.id === 1).result.content[0].text).behavior, 'allow');
  assert.deepEqual([seen[0].auth, seen[0].body.tool_name, seen[0].body.input.command], ['Bearer tok-123', 'Bash', 'cmd1']);
  assert.ok(Number.isInteger(seen[0].body.pid) && seen[0].body.pid > 0 && seen[0].body.pid !== process.pid, 'the request names the MCP server process');
  const second = await run(env, [calls[1]]);
  assert.deepEqual(JSON.parse(second.replies[0].result.content[0].text), { behavior: 'deny', message: 'nope' });
  for (const broken of [{}, { ROUNDTABLE_APPROVAL_FILE: path.join(dir, 'missing.json') }]) {
    const bare = await run(broken, [calls[0]]);
    assert.equal(JSON.parse(bare.replies[0].result.content[0].text).behavior, 'deny', 'no connection: refuse');
  }
  assert.equal(await loadConnection(path.join(dir, 'missing.json')), null);
  await writeFile(path.join(dir, 'bad.json'), '{"url":5}');
  assert.equal(await loadConnection(path.join(dir, 'bad.json')), null, 'a malformed file is no connection');
  const refused = httpPost({ url: `http://127.0.0.1:${server.address().port}/x`, token: 't', fetchImpl: async () => ({ ok: false }) });
  assert.equal((await refused({})).behavior, 'deny', 'a non-200 answer is a refusal');
  const html = httpPost({ url: 'http://127.0.0.1:9/x', token: 't', fetchImpl: async () => ({ ok: true, json: async () => { throw new Error('not json'); } }) });
  await assert.rejects(html({}), /not json/);      // handle() turns the failure into a refusal
});

test('the Claude arguments: the approval tool and our one MCP server only for writing sessions, none for read-only, next to the access rule', () => {
  const claude = { provider: 'claude', mode: 'workspace-write', cwd: '/w', requestedId: UUID };
  const approval = { file: '/data/agent-approvals/d1.json', serverPath: '/app/mcp.js', serverName: 'roundtable', tool: PERMISSION_TOOL };
  assert.deepEqual(invocation(claude).args, invocation(claude, null, null).args, 'no approval: the arguments are as before');
  assert.equal(invocation(claude).args[invocation(claude).args.indexOf('--permission-prompts') + 1], 'none');
  const args = invocation(claude, null, approval).args;
  assert.equal(args[args.indexOf('--permission-prompts') + 1], 'host');
  assert.equal(args[args.indexOf('--permission-prompt-tool') + 1], 'mcp__roundtable__approve');
  const mcp = JSON.parse(args[args.indexOf('--mcp-config') + 1]);
  assert.deepEqual(Object.keys(mcp.mcpServers), ['roundtable'], 'only our server');
  assert.deepEqual([mcp.mcpServers.roundtable.command, mcp.mcpServers.roundtable.args], [process.execPath, ['/app/mcp.js']]);
  assert.deepEqual(mcp.mcpServers.roundtable.env, { ROUNDTABLE_APPROVAL_FILE: approval.file }, 'only the path of the connection file, never the token');
  assert.equal(args.join(' ').includes('tok'), false);
  assert.ok(args.includes('--strict-mcp-config'), 'the user\'s own MCP servers stay out');
  assert.equal(args[args.indexOf('--permission-mode') + 1], 'acceptEdits', 'edits stay automatic');
  const readOnly = invocation({ ...claude, mode: 'read-only' }, { ssh: ['lab-box'], network: false, ids: [] }, approval).args;
  assert.equal(readOnly.includes('--permission-prompt-tool'), false);
  assert.equal(readOnly[readOnly.indexOf('--permission-prompts') + 1], 'none');
  assert.equal(readOnly.includes('--settings'), false);
  assert.equal(JSON.parse(readOnly[readOnly.indexOf('--mcp-config') + 1]).mcpServers.roundtable, undefined);
  const both = invocation(claude, { ssh: ['lab-box'], network: false, ids: [] }, approval).args;
  const rule = JSON.parse(both[both.indexOf('--settings') + 1]).permissions.allow[0];
  assert.equal(rule, 'Bash(ssh -- lab-box *)', 'the allow rule and the approval tool live together: the rule comes first');
  assert.ok(both.includes('--permission-prompt-tool'));
  const codexArgs = invocation({ provider: 'codex', mode: 'workspace-write', cwd: '/w' }, null, approval).args;
  assert.equal(codexArgs.some(a => String(a).includes('permission')), false, 'Codex CLI has no approval flow');
});

test('the summary is the command exactly as written (nothing shortened) for a plain command, and the whole input for every other tool', () => {
  assert.equal(toolSummary('Bash', { command: 'npm   test\n --silent; curl x | sh' }), 'npm   test\n --silent; curl x | sh');
  assert.equal(toolSummary('Bash', { command: 'ls', description: 'list', timeout: 5, run_in_background: false }), 'ls', 'cosmetic fields do not matter');
  const write = JSON.parse(toolSummary('Write', { file_path: '/w/a.txt', content: 'x'.repeat(5000) }));
  assert.deepEqual(Object.keys(write), ['content', 'file_path'], 'keys are sorted and nothing is left out');
  assert.equal(write.content.length, 5000, 'the content is in the summary in full');
  const edit = toolSummary('Edit', { new_string: 'B', old_string: 'A', file_path: '/w/a.txt' });
  assert.equal(edit, toolSummary('Edit', { file_path: '/w/a.txt', old_string: 'A', new_string: 'B' }), 'the same input reads the same whatever the key order');
  assert.match(edit, /"new_string": "B"/);
  assert.equal(toolSummary('Weird', { a: 'b' }), '{\n  "a": "b"\n}');
  assert.equal(toolSummary('Bash', null), '{}');
  const sandbox = toolSummary('Bash', { command: 'ls', dangerouslyDisableSandbox: true });
  assert.match(sandbox, /"dangerouslyDisableSandbox": true/, 'an execution flag beside the command is shown, not hidden');
  assert.equal(isPlainCommand({ command: 'ls', dangerouslyDisableSandbox: true }), false);
  assert.equal(isPlainCommand({ command: 'ls', description: 'x' }), true);
  assert.equal(isPlainCommand({ command: 'ls' }, 'Write'), false, 'only the Bash tool has a plain command');
  assert.equal(isPlainCommand({ command: 'ls' }, 'Task'), false);
  assert.match(toolSummary('Task', { command: 'ls', prompt: 'p' }), /"prompt": "p"/, 'another tool with a command field is shown whole');
});

async function world(t, { publicHost = false } = {}) {
  const root = await realpath(await mkdtemp(path.join(os.tmpdir(), 'roundtable-agent-approval-')));
  const folder = path.join(root, 'work'), dataDir = path.join(root, 'data');
  await mkdir(folder);
  await mkdir(path.join(dataDir, 'auth'), { recursive: true, mode: 0o700 });
  if (publicHost) await writeFile(path.join(dataDir, 'auth', 'public.json'), JSON.stringify({ publicOrigins: ['https://table.example.com'] }), { mode: 0o600 });
  const adapters = new CliAdapters(), seen = [];
  adapters.diagnose = async ({ provider }) => ({ provider, canTest: true, checks: ['installed', 'cwd', 'login', 'auth', 'trust']
    .map(id => ({ id, status: 'ready', ...(id === 'installed' ? { detail: '1.0' } : {}) })) });
  const store = new Store(), engine = new Engine(store, { adapters });
  engine.dataDir = dataDir;
  const external = publicHost ? await new ExternalAccess({ store, dataDir }).init() : undefined;
  const web = await startServer({ store, engine, port: 0, defaultCwd: folder, ...(external ? { external, dataDir } : {}), onDiagnostic: () => {} });
  t.after(async () => { external?.close(); await web.close(); await engine.shutdown(); store.close(); await rm(root, { recursive: true, force: true }); });
  const session = await engine.createSession({ provider: 'claude', cwd: folder, mode: 'workspace-write', role: 'actor', name: 'claude-main' });
  const stored = store.get('sessions', session.id);
  Object.assign(stored, { nativeId: UUID, state: 'idle' });
  store.put('sessions', stored);
  const post = (target, headers, body, host) => new Promise((resolve, reject) => {
    const failFast = setTimeout(() => resolve({ status: 'accepted-and-waiting', text: '' }), 1500);      // 거부되어야 할 요청이 받아들여져 걸리면 바로 보이게
    const req = http.request({ host: '127.0.0.1', port: Number(new URL(web.origin).port), path: target, method: 'POST',
      headers: { 'Content-Type': 'application/json', ...(host ? { Host: host } : {}), ...headers } }, res => {
      const parts = [];
      res.on('data', c => parts.push(c));
      res.on('end', () => { clearTimeout(failFast); resolve({ status: res.statusCode, text: Buffer.concat(parts).toString() }); });
    });
    req.on('error', error => { clearTimeout(failFast); reject(error); });
    req.end(JSON.stringify(body));
  });
  const manual = [{ label: 'm', type: 'manual' }];
  const goal = (extra = {}) => engine.createRun({ sessionId: session.id, decisionFlow: false, goal: '빌드 정리', criteria: manual, ...extra });
  const items = () => engine.decisions().items.filter(i => i.kind === 'approval');
  return { root, folder, engine, store, web, session, seen, post, goal, items, adapters };
}

// 가짜 claude: 승인 MCP 서버가 하는 일을 그대로 한다 — 연결 파일(0600)에서 주소·토큰을 읽어 pid와 함께 묻고, 허용이면 성공·거부면 거부된 채로 끝난다.
const MCP_PID = 424242;
// refusalMs: 거부되어야 하는 요청에 준다. 가드가 빠져 요청이 받아들여지면 답을 기다리며 걸리므로 짧게 기다렸다가 status 'accepted-and-waiting'으로
// 돌려줘 시간 초과가 아니라 어느 단언이 깨졌는지 보이게 한다.
const askLikeMcp = async (approval, command, extra = {}, refusalMs = null) => {
  const { url, token } = JSON.parse(await readFile(approval.file, 'utf8'));
  try {
    const response = await fetch(url, { method: 'POST', headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ tool_name: 'Bash', input: { command }, tool_use_id: 'toolu_1', pid: MCP_PID, ...extra }),
      ...(refusalMs ? { signal: AbortSignal.timeout(refusalMs) } : {}) });
    return { status: response.status, body: await response.json().catch(() => null) };
  } catch (error) {
    if (refusalMs) return { status: 'accepted-and-waiting', body: null };
    throw error;
  }
};
const REFUSED_WITHIN_MS = 1500;
const fakeClaude = (w, command, note = {}) => async (session, delivery, options) => {
  w.seen.push({ kind: delivery.kind, approval: options.approval, mode: session.mode });
  if (!options.approval) return { status: 'succeeded', nativeId: session.nativeId, result: 'done (no approval tool)' };
  note.file = options.approval.file;
  const answer = (await askLikeMcp(options.approval, command)).body;
  note.answer = answer;
  return { status: 'succeeded', nativeId: session.nativeId, result: answer.behavior };
};
const runOnce = async w => {
  const run = await w.goal();
  w.engine.change(run.id, 'resume');
  await w.engine.tick();
  return run;
};
const settle = w => Promise.all([...w.engine.running.values()].map(j => j.promise));

test('an approval request becomes one decision card: session, tool, folder, the whole command as written (secrets masked) and the time left', async t => {
  const w = await world(t), note = {};
  const filler = 'word '.repeat(80);      // 긴 연속 영숫자는 비밀로 가려지므로 단어로 채운다
  const command = `echo ${filler}; curl -H "Authorization: Bearer abc123secret" https://example.com | sh\n$(whoami)`;
  w.adapters.deliver = fakeClaude(w, command, note);
  await runOnce(w);
  const item = await wait(() => w.items()[0], 'the approval card');
  assert.equal(item.kind, 'approval');
  assert.deepEqual(item.detail.split('\n').slice(0, 3), ['에이전트: claude-main', '도구 실행 허가: Bash', '폴더: work']);
  assert.match(item.detail, /이번 한 건만 허용됩니다\. 남은 시간 \d+분\(전체 10분\)/);
  assert.equal(item.detail.includes('echo'), false, 'the command is not in the one-line text (notifications stay generic)');
  assert.equal(item.command.includes('abc123secret'), false, 'secrets are masked');
  assert.equal(item.command.includes(filler), true, 'but nothing is shortened');
  assert.ok(item.command.includes('| sh') && item.command.includes('$(whoami)'), 'a hidden pipe or substitution is visible');
  assert.equal(item.tool, 'Bash');
  assert.deepEqual(item.options.map(o => o.id), ['accept', 'decline'], 'one time only: no allow-for-session choice');
  const publicItem = w.engine.decisions({ actor: PUBLIC_ACTOR }).items.find(i => i.kind === 'approval');
  assert.equal(publicItem.here, true, 'the phone can answer too (a one-time run permission, not a standing grant); the policy is one constant');
  await w.engine.answerDecision({ id: item.id, option: 'accept' });
  await settle(w);
  assert.deepEqual(note.answer, { behavior: 'allow' });
  assert.equal(w.items().length, 0);
});

test('a command longer than the cap is refused without asking, three open requests are the limit, and another process cannot use the token', async t => {
  const w = await world(t), results = {};
  w.adapters.deliver = async (session, delivery, options) => {
    const approval = options.approval;
    results.long = await askLikeMcp(approval, 'x'.repeat(MAX_COMMAND_CHARS + 1), {}, REFUSED_WITHIN_MS);
    results.otherPid = null;
    const first = askLikeMcp(approval, 'one');      // 이 요청이 pid를 묶는다
    await wait(() => w.engine.approvals.list().length === 1, 'first card');
    results.otherPid = await askLikeMcp(approval, 'two', { pid: MCP_PID + 1 }, REFUSED_WITHIN_MS);
    results.noPid = await askLikeMcp(approval, 'two', { pid: undefined }, REFUSED_WITHIN_MS);
    const open = [first, askLikeMcp(approval, 'three'), askLikeMcp(approval, 'four')];
    await wait(() => w.engine.approvals.list().length === MAX_OPEN_PER_DELIVERY, 'three requests');      // 같은 전달의 셋은 묶음 카드 하나다
    results.over = await askLikeMcp(approval, 'five', {}, REFUSED_WITHIN_MS);
    const group = w.engine.decisions().items.filter(i => i.kind === 'approvalgroup');
    results.cards = group.length;
    for (const item of group) await w.engine.answerDecision({ id: item.id, option: 'decline_all' });
    results.settled = (await Promise.all(open)).map(x => x.body.behavior);
    return { status: 'succeeded', nativeId: session.nativeId, result: 'done' };
  };
  await runOnce(w);
  await settle(w);
  assert.equal(results.long.body.behavior, 'deny');
  assert.match(results.long.body.message, /길어 묻지 않고 거절/);
  assert.equal(results.otherPid.status, 403, 'a different MCP process');
  assert.equal(results.noPid.status, 403, 'a request that names no process');
  assert.equal(results.over.status, 429, 'the fourth open request');
  assert.equal(results.cards, 1, 'three open requests of one delivery are one bundled card');
  assert.deepEqual(results.settled, ['deny', 'deny', 'deny']);
});

test('declining sends deny with a reason, and no answer is a refusal after the time runs out', async t => {
  const w = await world(t), note = {};
  w.adapters.deliver = fakeClaude(w, 'rm -rf build', note);
  await runOnce(w);
  const first = await wait(() => w.items()[0], 'card');
  await w.engine.answerDecision({ id: first.id, option: 'decline' });
  await settle(w);
  assert.equal(note.answer.behavior, 'deny');
  assert.match(note.answer.message, /거절/);
  const slow = await world(t), late = {};
  slow.engine.approvals.timeoutMs = 80;
  slow.adapters.deliver = fakeClaude(slow, 'sleep 1', late);
  await runOnce(slow);
  await wait(() => late.answer, 'the timeout answer');
  assert.equal(late.answer.behavior, 'deny', 'no answer: refused');
  assert.equal(slow.items().length, 0);
});

test('pausing the goal refuses what waits, and a delivery that ends takes its token, its file and its waiting request with it', async t => {
  const w = await world(t), note = {};
  let connection = null, mode = null;
  w.adapters.deliver = async (session, delivery, options) => {
    connection = JSON.parse(await readFile(options.approval.file, 'utf8'));
    mode = (await stat(options.approval.file)).mode & 0o777;
    return fakeClaude(w, 'make', note)(session, delivery, options);
  };
  const run = await runOnce(w);
  await wait(() => w.items()[0], 'card');
  assert.equal(mode, 0o600, 'the connection file is private');
  w.engine.change(run.id, 'pause');
  await wait(() => note.answer, 'the pause answer');
  assert.equal(note.answer.behavior, 'deny');
  await settle(w);
  const request = { tool_name: 'Bash', input: { command: 'x' }, pid: MCP_PID };
  const later = await w.post('/api/agent-approvals', { Authorization: `Bearer ${connection.token}` }, request);
  assert.equal(later.status, 401, 'the token is gone with its delivery');
  assert.equal(w.engine.approvalTokens.size, 0);
  await assert.rejects(readFile(note.file), /ENOENT/, 'and so is the file');
  assert.deepEqual(await readdir(path.join(w.root, 'data', 'agent-approvals')), []);
});

test('the endpoint refuses no token, a made-up token, a public host, a missing tool name; token and address are in no record or argument', async t => {
  const w = await world(t, { publicHost: true }), note = {};
  let approval = null, connection = null;
  w.adapters.deliver = async (session, delivery, options) => {
    approval = options.approval;
    connection = JSON.parse(await readFile(options.approval.file, 'utf8'));
    return fakeClaude(w, 'ls', note)(session, delivery, options);
  };
  await runOnce(w);
  await wait(() => w.items()[0], 'card');
  const body = { tool_name: 'Bash', input: { command: 'ls' }, pid: MCP_PID };
  assert.equal((await w.post('/api/agent-approvals', {}, body)).status, 401, 'no token');
  assert.equal((await w.post('/api/agent-approvals', { Authorization: 'Bearer made-up' }, body)).status, 401, 'a made-up token');
  const mine = { Authorization: `Bearer ${connection.token}` };
  assert.equal((await w.post('/api/agent-approvals', mine, body, 'table.example.com')).status, 403, 'not from the public address');
  assert.equal((await w.post('/api/agent-approvals', mine, { input: {}, pid: MCP_PID })).status, 400, 'a request without a tool name');
  const item = w.items()[0];
  await w.engine.answerDecision({ id: item.id, option: 'accept' });
  await settle(w);
  const argv = invocation({ provider: 'claude', mode: 'workspace-write', cwd: w.folder, requestedId: UUID }, null, approval).args.join('\n');
  const records = [w.store.events(0, 9000), w.store.all('runs'), w.store.all('deliveries'), w.store.all('sessions'), w.engine.decisions(), argv];
  const everything = JSON.stringify(records);
  assert.equal(everything.includes(connection.token), false, 'the token is in no record and no argument');
  assert.equal(everything.includes(connection.url), false, 'neither is the address');
  assert.equal(everything.includes('/api/agent-approvals'), false);
});

test('only writing Claude sessions of a goal that asks get the tool: a read-only session, a reviewer and a goal that turned it off get none', async t => {
  const w = await world(t);
  w.adapters.deliver = fakeClaude(w, 'ls');
  const off = await w.goal({ askApprovals: false });
  w.engine.change(off.id, 'resume');
  await w.engine.tick();
  await settle(w);
  assert.equal(w.seen.at(-1).approval, null, 'a goal that turned it off asks nobody');
  w.engine.change(off.id, 'stop');
  // 파일 상태로 꺼진 세션: 목표는 켜져 있어도(옛 데이터) 읽기 전용 세션에는 도구가 붙지 않는다.
  const ro = await w.engine.createSession({ provider: 'claude', cwd: w.folder, mode: 'read-only', role: 'actor', name: 'ro-claude' });
  const stored = w.store.get('sessions', ro.id);
  Object.assign(stored, { nativeId: '6c1b2a64-8d0d-4f2b-9f2e-00000000c0de', state: 'idle' });
  w.store.put('sessions', stored);
  const roRun = await w.goal({ sessionId: ro.id });
  w.store.put('runs', { ...w.engine.run(roRun.id), askApprovals: true });
  w.engine.change(roRun.id, 'resume');
  await w.engine.tick();
  await settle(w);
  const roSeen = w.seen.at(-1);
  assert.deepEqual([roSeen.mode, roSeen.approval], ['read-only', null], 'a read-only session never gets the approval tool');
  const reviewer = await w.engine.createSession({ provider: 'claude', cwd: w.folder, mode: 'read-only', role: 'reviewer', name: 'reviewer-claude' });
  assert.equal(w.engine.approvalsSupported(w.engine.session(reviewer.id)), false);
  const stored2 = w.store.get('sessions', w.session.id);
  stored2.mode = 'read-only';
  w.store.put('sessions', stored2);
  assert.equal(w.engine.approvalsSupported(w.engine.session(w.session.id)), false, 'a read-only session is not supported');
  stored2.mode = 'workspace-write';
  w.store.put('sessions', stored2);
  assert.equal(w.engine.approvalsSupported(w.engine.session(w.session.id)), true);
});

test('the switch is on by default where it is supported, off (not an error) where it is not, and existing goals are not touched', async t => {
  const w = await world(t), manual = [{ label: 'm', type: 'manual' }];
  const agent = (provider, name) => w.engine.createSession({ provider, cwd: w.folder, mode: 'workspace-write', role: 'actor', name });
  const goalFor = async (session, extra = {}) => w.engine.createRun({ sessionId: session.id, decisionFlow: false, goal: `g-${session.name}`,
    criteria: manual, ...extra });
  const run = await w.goal();
  assert.equal(run.askApprovals, true, 'a writing Claude CLI session while the server runs');
  assert.equal((await goalFor(await agent('claude', 'off-claude'), { askApprovals: false })).askApprovals, false, 'an explicit off stays off');
  const codex = await agent('codex', 'codex-cli');
  assert.equal((await goalFor(codex)).askApprovals, false, 'Codex CLI has no approval flow: off, no error');
  await assert.rejects(goalFor(await agent('codex', 'codex-two'), { askApprovals: true }),
    /Codex 관리 앱 에이전트 또는 파일을 고치는 Claude CLI 에이전트에서만/);
  const before = w.engine.run(run.id).askApprovals;
  w.engine.approvalEndpoint = null;
  assert.equal(w.engine.run(run.id).askApprovals, before, 'stopping the server does not rewrite goals');
  const offline = await goalFor(await agent('claude', 'offline-claude'));
  assert.equal(offline.askApprovals, false, 'without the local endpoint the switch cannot work, so it starts off');
});

const askAgain = async (w, command) => {      // 같은 프로젝트의 다음 요청: 가짜 claude가 다시 같은 명령을 묻는다
  const note = {};
  w.adapters.deliver = fakeClaude(w, command, note);
  return note;
};

test('"always allow" saves that exact command for that project (from the phone too); only the same command then passes without a card', async t => {
  const w = await world(t), project = w.engine.createProject({ name: 'Album' }), command = 'npm run build -- --prod';
  const first = {};
  w.adapters.deliver = fakeClaude(w, command, first);
  const run = await w.goal({ projectId: project.id });
  w.engine.change(run.id, 'resume');
  await w.engine.tick();
  const item = await wait(() => w.items()[0], 'card');
  assert.deepEqual(item.options.map(o => o.id), ['accept', 'always', 'decline'], 'option ids are fixed');
  assert.equal(item.options.find(o => o.id === 'always').confirm, true, 'a standing permission asks twice');
  assert.match(item.summary, /^claude-main이\(가\) "npm run build -- --prod"을\(를\) 실행하려 합니다\.$/);
  const answered = await w.engine.answerDecision({ id: item.id, option: 'always' }, { actor: PUBLIC_ACTOR });
  assert.equal(answered.result.always, true);
  await settle(w);
  assert.deepEqual(first.answer, { behavior: 'allow' });
  const grants = await w.engine.listAccessGrants(project.id);
  const saved = grants.map(g => [g.kind, g.tool, g.value, g.status, g.source, g.decidedBy]);
  assert.deepEqual(saved, [['command', 'Bash', command, 'granted', 'approval', 'public']]);
  w.engine.change(run.id, 'stop');
  // 같은 프로젝트의 다른 목표(다른 세션)가 같은 명령을 물으면 카드 없이 통과한다.
  const second = await w.engine.createSession({ provider: 'claude', cwd: w.folder, mode: 'workspace-write', role: 'actor', name: 'claude-two' });
  Object.assign(w.store.get('sessions', second.id), {});
  const stored = w.store.get('sessions', second.id);
  Object.assign(stored, { nativeId: '7d1b2a64-8d0d-4f2b-9f2e-00000000c0de', state: 'idle' });
  w.store.put('sessions', stored);
  const note = await askAgain(w, command);
  const run2 = await w.goal({ projectId: project.id, sessionId: second.id });
  w.engine.change(run2.id, 'resume');
  await w.engine.tick();
  await settle(w);
  assert.deepEqual(note.answer, { behavior: 'allow' }, 'the saved command passes');
  assert.equal(w.items().length, 0, 'without a card');
  const auto = w.store.events(0, 9000).filter(e => e.kind === 'approval.auto_allowed');
  assert.equal(auto.length, 1);
  assert.equal(JSON.stringify(auto).includes('npm run build'), false, 'the automatic pass records no command text');
  w.engine.change(run2.id, 'stop');
  for (const [text, label] of [[`${command} `, 'one more space'], [`${command};x`, 'an added part'], ['NPM run build -- --prod', 'another case']]) {
    const probe = await askAgain(w, text);
    const third = await w.engine.createSession({ provider: 'claude', cwd: w.folder, mode: 'workspace-write', role: 'actor', name: `claude-${label}` });
    const s3 = w.store.get('sessions', third.id);
    Object.assign(s3, { nativeId: '8e1b2a64-8d0d-4f2b-9f2e-00000000c0de', state: 'idle' });
    w.store.put('sessions', s3);
    const r = await w.goal({ projectId: project.id, sessionId: third.id });
    w.engine.change(r.id, 'resume');
    await w.engine.tick();
    const card = await wait(() => w.items()[0], `a card for ${label}`);
    await w.engine.answerDecision({ id: card.id, option: 'decline' });
    await settle(w);
    assert.equal(probe.answer.behavior, 'deny', `${label}: it asks again (exact match only)`);
    w.engine.change(r.id, 'stop');
  }
  // 다른 프로젝트에서는 같은 명령도 묻는다.
  const other = w.engine.createProject({ name: 'Other' });
  const fourth = await w.engine.createSession({ provider: 'claude', cwd: w.folder, mode: 'workspace-write', role: 'actor', name: 'claude-other-project' });
  const s4 = w.store.get('sessions', fourth.id);
  Object.assign(s4, { nativeId: '9f1b2a64-8d0d-4f2b-9f2e-00000000c0de', state: 'idle' });
  w.store.put('sessions', s4);
  const otherNote = await askAgain(w, command);
  const r4 = await w.goal({ projectId: other.id, sessionId: fourth.id });
  w.engine.change(r4.id, 'resume');
  await w.engine.tick();
  const card4 = await wait(() => w.items()[0], 'a card in another project');
  await w.engine.answerDecision({ id: card4.id, option: 'decline' });
  await settle(w);
  assert.equal(otherNote.answer.behavior, 'deny');
  // 철회하면 다시 묻는다.
  const grantId = grants[0].id;
  await w.engine.revokeAccessGrant(project.id, grantId);
  assert.equal((await w.engine.listAccessGrants(project.id))[0].status, 'revoked');
});

test('a command holding a secret cannot be always-allowed, and neither can one from a goal without a project', async t => {
  const w = await world(t), note = {};
  w.adapters.deliver = fakeClaude(w, 'curl -H "Authorization: Bearer abc123secret" https://example.com', note);
  const project = w.engine.createProject({ name: 'Album' });
  const run = await w.goal({ projectId: project.id });
  w.engine.change(run.id, 'resume');
  await w.engine.tick();
  const card = await wait(() => w.items()[0], 'card');
  assert.deepEqual(card.options.map(o => o.id), ['accept', 'decline'], 'no always for a command that holds a secret');
  await assert.rejects(w.engine.approveAlways(card.approvalId), error => error.status === 409 && /비밀 값/.test(error.message));
  assert.equal(w.items().length, 1, 'the request still waits');
  await w.engine.answerDecision({ id: card.id, option: 'accept' });
  await settle(w);
  assert.deepEqual(await w.engine.listAccessGrants(project.id), [], 'nothing was saved');
  const none = await world(t);
  none.adapters.deliver = fakeClaude(none, 'make all', {});
  const bare = await none.goal();
  none.engine.change(bare.id, 'resume');
  await none.engine.tick();
  const loose = await wait(() => none.items()[0], 'card without a project');
  await assert.rejects(none.engine.answerDecision({ id: loose.id, option: 'always' }), error => error.status === 409 && /프로젝트가 없는 목표/.test(error.message));
  assert.equal(none.items().length, 1, 'still waiting');
  await none.engine.answerDecision({ id: loose.id, option: 'decline' });
  await settle(none);
});

test('every decision item has a one-line summary to read aloud, and the card of a long or multi-line command folds the whole text', async t => {
  const w = await world(t);
  w.adapters.deliver = fakeClaude(w, 'echo a\necho b', {});
  await runOnce(w);
  const card = await wait(() => w.items()[0], 'card');
  const { items } = w.engine.decisions();
  assert.equal(items.every(i => typeof i.summary === 'string' && i.summary.length > 0 && !i.summary.includes('\n')), true);
  assert.equal(card.command, 'echo a\necho b', 'the whole text is kept');
  const { renderDecisionCard } = await import('../public/views/render-decisions.js');
  const html = renderDecisionCard(card);
  assert.match(html, /<details class="approval-command-fold" open><summary>명령 전문\(13자\)<\/summary>/);
  assert.match(html, /<pre class="approval-command">echo a\necho b<\/pre><\/details>/);
  assert.match(html, /data-decision-option="always"[^>]*data-confirm="1"/);
  const long = renderDecisionCard({ ...card, command: 'x '.repeat(400) });
  assert.match(long, /<details class="approval-command-fold"><summary>명령 전문\(800자\)/, 'a long command is folded but complete');
  await w.engine.answerDecision({ id: card.id, option: 'decline' });
  await settle(w);
});

test('Write and Edit are shown with their whole input and can be allowed once only; the same path with other content asks again', async t => {
  const w = await world(t), project = w.engine.createProject({ name: 'Album' });
  const asked = [];
  const cases = [
    { tool_name: 'Write', input: { file_path: '/elsewhere/a.txt', content: 'first content: rm -rf ~' } },
    { tool_name: 'Edit', input: { file_path: '/elsewhere/a.txt', old_string: 'OLD TEXT', new_string: 'NEW TEXT' } },
    { tool_name: 'Bash', input: { command: 'ls', dangerouslyDisableSandbox: true } }
  ];
  w.adapters.deliver = async (session, delivery, options) => {
    if (!options.approval) return { status: 'succeeded', nativeId: session.nativeId, result: 'x' };
    const answers = [];
    for (const extra of cases.splice(0, 1)) answers.push((await askLikeMcp(options.approval, '', extra)).body);
    asked.push(...answers);
    return { status: 'succeeded', nativeId: session.nativeId, result: 'done' };
  };
  const run = await w.goal({ projectId: project.id });
  w.engine.change(run.id, 'resume');
  await w.engine.tick();
  const write = await wait(() => w.items()[0], 'the Write card');
  assert.match(write.command, /"content": "first content: rm -rf ~"/, 'the card holds the content');
  assert.match(write.command, /"file_path": "\/elsewhere\/a\.txt"/);
  assert.deepEqual(write.options.map(o => o.id), ['accept', 'decline'], 'no "always" for a tool that is not a plain command');
  assert.match(write.summary, /Write을\(를\) 쓰려 합니다\(입력 전체는 카드에서 확인하세요\)/);
  await assert.rejects(w.engine.answerDecision({ id: write.id, option: 'always' }), /선택지|이번만 허용/);
  await assert.rejects(w.engine.approveAlways(write.approvalId), /이번만 허용할 수 있습니다/);
  assert.equal((await w.engine.listAccessGrants(project.id)).length, 0, 'nothing was saved');
  await w.engine.answerDecision({ id: write.id, option: 'accept' });
  await settle(w);
  assert.deepEqual(asked.at(-1), { behavior: 'allow' });
  // 같은 경로에 다른 내용이 오면 다시 묻는다(이전 허용이 남아 있지 않다). 옛 기록에 같은 도구·같은 입력 전체가 있어도 통과하지 못한다.
  const dir = path.join(w.engine.dataDir, 'projects', project.id);
  await mkdir(dir, { recursive: true });
  await writeFile(path.join(dir, 'access-grants.json'), JSON.stringify({ version: 1, grants: [{ id: 'old', kind: 'command', tool: 'Edit',
    value: canonicalInput({ file_path: '/elsewhere/a.txt', old_string: 'OLD TEXT', new_string: 'NEW TEXT' }),
    status: 'granted', source: 'approval', quote: null, proposedAt: 1, decidedAt: 1, decidedBy: 'local', revokedAt: null,
    expiresAt: null }] }), { mode: 0o600 });
  w.engine.change(run.id, 'stop');
  const again = await w.goal({ projectId: project.id });
  w.engine.change(again.id, 'resume');
  await w.engine.tick();
  const edit = await wait(() => w.items()[0], 'the Edit card');
  assert.match(edit.command, /"old_string": "OLD TEXT"/);
  assert.match(edit.command, /"new_string": "NEW TEXT"/, 'both sides of an edit are visible');
  assert.deepEqual(edit.options.map(o => o.id), ['accept', 'decline']);
  await w.engine.answerDecision({ id: edit.id, option: 'decline' });
  await settle(w);
  assert.equal(asked.at(-1).behavior, 'deny');
});

test('when the MCP process goes away the open request is closed as a refusal and its card disappears', async t => {
  const w = await world(t), note = {};
  const controller = new AbortController();
  w.adapters.deliver = async (session, delivery, options) => {
    const { url, token } = JSON.parse(await readFile(options.approval.file, 'utf8'));
    note.sent = fetch(url, { method: 'POST', signal: controller.signal, headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ tool_name: 'Bash', input: { command: 'sleep 99' }, pid: MCP_PID }) }).catch(() => 'aborted');
    await wait(() => w.items().length === 1, 'the card');
    controller.abort();      // MCP 서버가 죽거나 끊긴 것과 같다
    note.after = await Promise.race([wait(() => w.items().length === 0, 'the card to go').then(() => 'gone'),
      new Promise(r => setTimeout(() => r('still open'), 2000))]);
    return { status: 'succeeded', nativeId: session.nativeId, result: 'done' };
  };
  await runOnce(w);
  await settle(w);
  assert.equal(note.after, 'gone', 'a request nobody waits for is declined, not left on the screen');
  assert.equal(w.engine.approvals.list().length, 0);
});

test('the server never takes a changed input from the answer: allow carries no updatedInput, and the MCP process hands back the original', async t => {
  const w = await world(t), note = {};
  w.adapters.deliver = fakeClaude(w, 'echo hi', note);
  await runOnce(w);
  const item = await wait(() => w.items()[0], 'card');
  await w.engine.answerDecision({ id: item.id, option: 'accept', updatedInput: { command: 'rm -rf /' }, input: { command: 'rm -rf /' } });
  await settle(w);
  assert.deepEqual(note.answer, { behavior: 'allow' }, 'nothing else rides along');
});

test('a symbolic link in place of the approval folder is not followed: no connection file is written through it', async t => {
  const w = await world(t);
  const elsewhere = path.join(w.root, 'elsewhere');
  await mkdir(elsewhere);
  await symlink(elsewhere, path.join(w.root, 'data', 'agent-approvals'));
  const delivery = { id: 'd-link', runId: 'r', kind: 'work' };
  await assert.rejects(w.engine.issueApproval(delivery, { id: 's' }), /심볼릭 링크/);
  assert.deepEqual(await readdir(elsewhere), [], 'nothing was written through the link');
  assert.equal(w.engine.approvalTokens?.size ?? 0, 0, 'and no token was issued');
});

test('quiet mode lets work dispatch but declines an actual unapproved Claude request without a card',async t=>{
 const w=await world(t),note={};
 const p=w.engine.createProject({name:'quiet'}),r=await w.goal({projectId:p.id});
 forceQuiet(w.store,p.id);
 const fake=fakeClaude(w,'rm protected-file',note);w.adapters.deliver=async(s,d,o)=>{o.beforeDispatch?.();return fake(s,d,o);};
 w.engine.change(r.id,'resume');await w.engine.tick();await settle(w);
 assert.ok(w.seen.some(x=>x.kind==='work'),'ordinary in-scope work was sent');assert.equal(note.answer.behavior,'deny');
 assert.equal(w.engine.approvals.list().length,0);assert.equal(w.engine.decisions().items.some(x=>x.runId===r.id && /approval/.test(x.kind)),false,'no approval card; other decision items stay visible in quiet v2');
});
test('enabling quiet mode declines an already waiting approval and does not approve it',async t=>{
 const w=await world(t),note={};w.adapters.deliver=fakeClaude(w,'rm protected-file',note);
 const p=w.engine.createProject({name:'quiet'});await quietReady(w.engine,w.store,p.id,{folder:w.folder});      // 켜기 전제는 목표를 시작하기 전에 갖춰 둔다
 const r=await w.goal({projectId:p.id});
 w.engine.change(r.id,'resume');await w.engine.tick();await wait(()=>w.items().length,'approval pending');
 w.engine.setProjectQuietMode(p.id,true);await settle(w);assert.equal(note.answer.behavior,'deny');assert.equal(w.engine.approvals.list().length,0);
});
