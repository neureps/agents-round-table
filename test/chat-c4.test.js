import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, realpath, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { Store } from '../src/core/store.js';
import { Engine } from '../src/engine.js';
import { CliAdapters } from '../src/agents/adapters.js';
import { id } from '../src/core/util.js';
import { chatToolVerdict } from '../src/goals/chat/read-scope.js';
import { buildChatContext, CHAT_CONTEXT_MAX, TRIM_ORDER } from '../src/goals/chat/context.js';

// C4: 프로젝트마다 대화 전용 총괄 세션, 읽기 범위 판정, 기록 기반 문맥, 멈춘 프로젝트에서도 대화.
async function world(t, { projectPatch = {} } = {}) {
  const root = await realpath(await mkdtemp(path.join(os.tmpdir(), 'rt-chat-c4-'))), folder = path.join(root, 'work'), records = path.join(root, 'data');
  await mkdir(folder);await mkdir(records, { recursive: true, mode: 0o700 });
  let at = Date.UTC(2026, 10, 22, 1, 17, 55);
  const store = new Store(), adapters = new CliAdapters();
  const calls = [];
  adapters.deliver = async (session, delivery, options = {}) => {
    calls.push({ session, delivery, options });
    if (typeof world.script === 'function') return world.script({ session, delivery, options });
    return { status: 'succeeded', nativeId: session.nativeId || id(), result: '대화 답변' };
  };
  const engine = new Engine(store, { adapters, now: () => at++ });
  engine.dataDir = records;
  t.after(async () => { world.script = null;await engine.shutdown();store.close();await rm(root, { recursive: true, force: true }); });
  const project = engine.createProject({ name: '시험 프로젝트' });
  const lead = await engine.createSession({ provider: 'codex', cwd: folder, mode: 'read-only', role: 'coordinator', name: '총괄' });
  const worker = await engine.createSession({ provider: 'codex', cwd: folder, mode: 'workspace-write', role: 'actor', name: '실행' });
  const saved = store.get('projects', project.id);
  Object.assign(saved, { roles: { preset: 'lead', lead: { provider: 'codex' }, worker: { provider: 'codex' }, leadSessionId: lead.id, workerSessionId: worker.id },
    intake: { status: 'confirmed', revision: 1, folder, lead: { sessionId: lead.id, provider: 'codex' }, spec: { outcome: '검색 화면을 만든다' }, sources: {}, questions: [],
      firstGoals: [{ title: '첫 목표', description: '설명' }, { title: '둘째 목표', description: '설명' }], goalChoices: [{ id: id(), index: 0, status: 'proposed' }, { id: id(), index: 1, status: 'skipped' }] }, ...projectPatch });
  store.put('projects', saved);
  return { engine, store, project: saved, lead, worker, folder, records, calls, jump: ms => { at += ms; }, get: () => store.get('projects', project.id) };
}
const settle = async (engine, store) => { for (let i = 0; i < 300 && (engine.running.size || store.where('deliveries', 'status', 'queued').length); i++) await new Promise(r => setTimeout(r, 5)); };

test('C4 session: the first chat creates one read-only chat session per project (not the lead), later chats reuse it, a changed team makes a new one', async t => {
  const w = await world(t);
  const first = await w.engine.sendProjectChat(w.project.id, { requestId: id(), text: '지금 어떻게 돼 가나요?' });
  await settle(w.engine, w.store);
  const chat = w.store.get('sessions', first.sessionId);
  assert.notEqual(chat.id, w.lead.id);assert.equal(chat.chatFor, w.project.id);assert.equal(chat.mode, 'read-only');assert.equal(chat.role, 'coordinator');
  assert.equal(w.get().chatSession.sessionId, chat.id);
  const second = await w.engine.sendProjectChat(w.project.id, { requestId: id(), text: '한 가지 더' });
  await settle(w.engine, w.store);
  assert.equal(second.sessionId, chat.id, 'reused');
  const lead = w.store.get('sessions', w.lead.id);lead.model = 'gpt-6-sol';w.store.put('sessions', lead);      // the team's model changed
  const third = await w.engine.sendProjectChat(w.project.id, { requestId: id(), text: '모델을 바꾼 뒤' });
  await settle(w.engine, w.store);
  assert.notEqual(third.sessionId, chat.id, 'a new chat session after the team changed');assert.equal(w.store.get('sessions', third.sessionId).model, 'gpt-6-sol');
});

test('C4 stopped project: the coordinator chat works while the project is paused or the autopilot is stopped; the worker chat does not', async t => {
  const w = await world(t);
  const p = w.get();p.paused = true;p.autopilot = { stopped: { at: 1, reason: '멈춤' }, mode: 'auto' };w.store.put('projects', p);
  const sent = await w.engine.sendProjectChat(w.project.id, { requestId: id(), text: '왜 멈췄나요?' });
  await settle(w.engine, w.store);
  assert.equal(w.store.get('deliveries', sent.deliveryId).status, 'succeeded');
  assert.match(w.calls.at(-1).delivery.body, /프로젝트 상태: 멈춤\(멈춤\)/);
  await assert.rejects(w.engine.sendProjectChat(w.project.id, { requestId: id(), targetRole: 'worker', text: '실행에게' }), { status: 409 });
});

test('C4 overlap (21:28): a running chat does not stop the decision fix on the lead session, and a fix in progress does not hold the chat', async t => {
  const w = await world(t);
  const sent = await w.engine.sendProjectChat(w.project.id, { requestId: id(), text: '먼저 대화' });
  await settle(w.engine, w.store);
  const chatSession = w.store.get('sessions', sent.sessionId);
  w.engine.running.set(chatSession.id, { controller: new AbortController(), promise: new Promise(() => {}), sessionId: chatSession.id, kind: 'user_chat', projectId: w.project.id });
  const run = { id: id(), projectId: w.project.id, status: 'awaiting_user', goal: '목표', version: 1, iteration: 1, startedAt: 1, createdAt: 1, criteria: [], sessionId: w.worker.id, workerId: w.worker.id,
    coordinatorId: w.lead.id, limits: {}, reason: '결정 대기' };
  w.store.put('runs', run);
  assert.equal(w.engine.runSessionIds(run).some(key => w.engine.running.has(key)), false, 'the chat session is not one of the goal\'s sessions: the fix check does not see it as busy');
  w.engine.running.delete(chatSession.id);
  w.engine.running.set(w.lead.id, { controller: new AbortController(), promise: new Promise(() => {}), sessionId: w.lead.id, kind: 'quiet_lead', projectId: w.project.id });
  const parallel = await w.engine.sendProjectChat(w.project.id, { requestId: id(), text: '결정 적용 중에도' });
  for (let i = 0; i < 100 && w.store.get('deliveries', parallel.deliveryId).status !== 'succeeded'; i++) await new Promise(r => setTimeout(r, 5));
  assert.equal(w.store.get('deliveries', parallel.deliveryId).status, 'succeeded', 'the chat ran while the lead session was busy');
  w.engine.running.delete(w.lead.id);
});

test('C4 read scope: reads inside the work folder, read folders and the project record folder pass; writes, commands, other folders and secret files are refused', () => {
  const home = '/home/u', cwd = '/work/proj', readRoots = ['/refs/docs', '/data/projects/p1'];
  const verdict = (tool, input) => chatToolVerdict({ tool, input, cwd, readRoots, home });
  for (const [tool, input] of [['Read', { file_path: '/work/proj/src/a.js' }], ['Grep', { path: '/work/proj' }], ['Glob', { path: '/refs/docs' }], ['Read', { file_path: '/data/projects/p1/decisions.md' }], ['read_file', { absolute_path: '/work/proj/README.md' }]])
    assert.equal(verdict(tool, input).allow, true, `${tool} ${JSON.stringify(input)}`);
  for (const [tool, input, why] of [['Write', { file_path: '/work/proj/a.js' }, /쓸 수 없습니다/], ['Edit', { file_path: '/work/proj/a.js' }, /쓸 수 없습니다/], ['Bash', { command: 'ls' }, /쓸 수 없습니다/], ['run_shell_command', { command: 'cat x' }, /쓸 수 없습니다/],
    ['Read', { file_path: '/etc/passwd' }, /허용된 폴더/], ['Read', { file_path: '/home/u/.ssh/id_rsa' }, /비밀 규칙|허용된 폴더/], ['Read', { file_path: '/home/u/.codex/auth.json' }, /비밀 규칙|허용된 폴더/],
    ['Read', { file_path: '/work/proj/../../etc/hosts' }, /허용된 폴더/], ['Grep', { path: '/data/projects/other' }, /허용된 폴더/]]) {
    const result = verdict(tool, input);
    assert.equal(result.allow, false, `${tool} ${JSON.stringify(input)}`);assert.match(result.why, why, `${tool} ${JSON.stringify(input)}`);
  }
  assert.equal(verdict('Read', { file_path: '/work/proj/.env' }).allow, false, 'a secret file inside the work folder is not opened either');
});

test('C4 denial: a chat whose coordinator asks for a write or a command is stopped, the request is refused and recorded, and nothing is sent as a reply', async t => {
  const w = await world(t);
  world.script = async ({ options }) => {
    options.onEvent?.({ kind: 'stream', entry: { type: 'tool', tool: 'Write', target: '/work/proj/x.txt' } });
    await new Promise(resolve => { if (options.signal.aborted) resolve();else options.signal.addEventListener('abort', resolve, { once: true }); });
    return { status: 'abandoned', reason: '중단' };
  };
  const sent = await w.engine.sendProjectChat(w.project.id, { requestId: id(), text: '파일을 만들어 줘' });
  await settle(w.engine, w.store);
  const d = w.store.get('deliveries', sent.deliveryId);
  assert.equal(d.status, 'not_sent');assert.match(d.reason, /대화를 중단했습니다/);assert.equal(d.result, null);
  const rows = w.store.streamSince(sent.deliveryId, 0, 50);
  assert.ok(rows.some(r => r.entry.subtype === 'chat_tool_denied' && /Write/.test(r.entry.text)), 'the denial is in the stream');
  assert.ok(w.store.events(0, 200).some(e => e.kind === 'chat.tool_denied' && e.data.tool === 'Write'), 'and in the event log');
  const shown = w.engine.projectChatView(w.project.id).deliveries.find(x => x.id === sent.deliveryId);
  assert.equal(shown.status, 'not_sent');assert.match(shown.reason, /대화를 중단했습니다/, 'the sender screen gets the reason of a message that was not sent');
  const { renderProjectChatFeed } = await import('../public/views/render-project-chat.js');
  const html = renderProjectChatFeed([shown]);
  assert.match(html, /전송되지 않음 · 이유: 대화를 중단했습니다/, 'and it is drawn under the message');
});

test('C4 context: built from records (spec, goal, open decisions, plan, ledger, quiet and decision records in KST, recent chats) and cut down in the stated order under the cap', async t => {
  const w = await world(t);
  const quiet = (n, text) => w.store.put('meta', { id: `quiet-decision:${n}`, kind: 'quiet-decision', projectId: w.project.id, at: Date.UTC(2026, 10, 22, 1, 17, 55) - n * 1000, decisionKind: 'scope_choice', followUp: n % 2 ? 'resume' : 'none', summary: text });
  for (let i = 0; i < 40; i++) quiet(i, `방해금지 기록 ${i} ${'가'.repeat(150)}`);
  for (let i = 0; i < 40; i++) w.store.put('meta', { id: `decision-record:${i}`, kind: 'decision-record', projectId: w.project.id, at: Date.UTC(2026, 10, 22, 1, 0, 0) - i * 1000, decisionKind: 'plan', action: 'approved', actor: { role: 'coordinator', channel: 'quiet' } });
  for (let i = 0; i < 8; i++) w.store.put('deliveries', { id: `chat-${i}`, kind: 'user_chat', projectId: w.project.id, sessionId: w.lead.id, status: 'succeeded', createdAt: i + 1, userText: `질문 ${i} ${'나'.repeat(150)}`, result: `답 ${i} ${'다'.repeat(280)}`, runId: null, version: 0 });
  const full = buildChatContext(w.engine, { project: w.get(), run: null, message: '지금 상황은?', recordsDir: '/data/projects/p', max: 1000000 });
  assert.match(full.text, /요구사항 사양: 검색 화면을 만든다/);assert.match(full.text, /\[사용자 메시지\]\n지금 상황은\?/);
  assert.match(full.text, /- 2026-11-22 10:17:\d\d KST · 범위 해석/, 'quiet records are in KST');
  assert.match(full.text, /- 2026-11-22 10:00:00 KST · 계획 승인 · approved · coordinator\/quiet/, 'decision records are in KST');
  assert.match(full.text, /\[0\] 첫 목표 · proposed/);assert.match(full.text, /\[1\] 둘째 목표 · skipped/);
  assert.match(full.text, /프로젝트 기록 폴더\(\/data\/projects\/p/);
  assert.deepEqual(full.trimmed, []);
  const small = buildChatContext(w.engine, { project: w.get(), run: null, message: '지금 상황은?', max: 6000 });
  assert.ok(small.length <= 6000 && small.text.includes('지금 상황은?'));
  assert.ok(small.trimmed.length > 0 && small.trimmed.every(key => TRIM_ORDER.includes(key)));
  assert.deepEqual(small.trimmed, TRIM_ORDER.filter(key => small.trimmed.includes(key)), 'trimmed in the stated order');
  assert.match(small.text, /요구사항 사양/, 'the spec is never cut');
  assert.equal(CHAT_CONTEXT_MAX, 24000);
});

// 프로젝트를 지우면 대화 전용 세션도 함께 지운다(D10과 같은 원칙). 에이전트 목록에서는 「대화 전용 총괄」로 보인다.
test('C4 delete: deleting the project also deletes its chat session (the lead stays unless it was made for the project), and the agent list names it as chat-only', async t => {
  const w = await world(t);
  const sent = await w.engine.sendProjectChat(w.project.id, { requestId: id(), text: '삭제 전 대화' });
  await settle(w.engine, w.store);
  assert.ok(w.store.get('sessions', sent.sessionId));
  const { agentDisplayName } = await import('../public/shared/agent-names.js');
  const state = { projects: [w.get()], sessions: w.store.all('sessions') };
  const chat = state.sessions.find(s => s.id === sent.sessionId);
  assert.match(agentDisplayName(chat, state), /대화 전용 총괄/);
  assert.doesNotMatch(agentDisplayName(chat, state), / 2$/, 'no numbering clash with the lead');
  await w.engine.deleteProject(w.project.id);
  assert.ok(!w.store.get('sessions', sent.sessionId), 'the chat session is gone');
  assert.ok(w.store.get('sessions', w.lead.id), 'the lead was not made for the project: it stays under the current rule');
});

// 읽기 폴더를 공급자 세션에 실제로 연다(C4): Claude 대화 전용 세션에만 --add-dir를 붙이고, 목표 작업 세션의 인자는 바뀌지 않는다.
test('C4 read dirs: only a Claude chat session gets --add-dir (existing folders only); goal sessions and other providers keep the same arguments', async t => {
  const { invocation } = await import('../src/agents/providers/cli.js');
  const base = { provider: 'claude', mode: 'read-only', cwd: '/work', requestedId: '11111111-1111-4111-8111-111111111111', model: null, effort: null };
  const plain = invocation(base).args;
  assert.deepEqual(invocation(base, null, null, { readDirs: [] }).args, plain, 'no read dirs: exactly the same arguments');
  const withDirs = invocation(base, null, null, { readDirs: ['/refs/docs', '/data/projects/p1'] }).args;
  const at = withDirs.indexOf('--add-dir');
  assert.ok(at > 0);assert.deepEqual(withDirs.slice(at + 1, at + 3), ['/refs/docs', '/data/projects/p1']);
  assert.ok(withDirs.indexOf('--tools') < at, 'the read-only tool list is untouched');
  assert.deepEqual(withDirs.filter((arg, i) => i < at || i > at + 2), plain, 'only --add-dir and its folders were added');
  // engine level: who receives readDirs
  const w = await world(t);
  const seen = [];
  world.script = async ({ session, options }) => { seen.push({ id: session.id, chatFor: session.chatFor, readDirs: options.readDirs }); return { status: 'succeeded', result: 'ok', nativeId: id() }; };
  const claudeLead = w.store.get('sessions', w.lead.id);Object.assign(claudeLead, { provider: 'claude' });w.store.put('sessions', claudeLead);
  const sent = await w.engine.sendProjectChat(w.project.id, { requestId: id(), text: '읽기 폴더' });
  await settle(w.engine, w.store);
  const chatCall = seen.find(s => s.chatFor === w.project.id);
  assert.ok(chatCall && Array.isArray(chatCall.readDirs), 'the chat session got readDirs');
  assert.ok(chatCall.readDirs.every(dir => path.isAbsolute(dir)));
  // a goal-session delivery with readDirs passed by mistake loses them
  await w.engine.deliverAgent(w.store.get('sessions', w.lead.id), { id: id(), kind: 'work', body: 'x', projectId: w.project.id }, { readDirs: ['/etc'] });
  assert.equal(seen.at(-1).readDirs, undefined, 'a non-chat session never receives readDirs');
  assert.ok(sent.deliveryId);
});

test('C4 read scope: the project record folder inside the app data folder is readable by the chat coordinator (regression: it was refused as a credential path); the rest of the app data folder, other projects and secret names stay closed', () => {
  const home = '/home/u', data = `${home}/Library/Application Support/AgentRoundtable`, cwd = '/work/proj', readRoots = [`${data}/projects/p1`];
  const verdict = (tool, input) => chatToolVerdict({ tool, input, cwd, readRoots, home });
  for (const [tool, input] of [['Read', { file_path: `${data}/projects/p1/decisions.md` }], ['Glob', { path: `${data}/projects/p1` }], ['Grep', { path: `${data}/projects/p1/records` }]])
    assert.equal(verdict(tool, input).allow, true, `${tool} ${JSON.stringify(input)}`);
  for (const [tool, input] of [['Read', { file_path: `${data}/connection.json` }], ['Read', { file_path: `${data}/auth/user.json` }], ['Read', { file_path: `${data}/projects/p2/decisions.md` }], ['Glob', { path: `${data}/projects` }],
    ['Read', { file_path: `${data}/projects/p1/.env` }], ['Read', { file_path: `${data}/projects/p1/../../connection.json` }], ['Read', { file_path: `${data}/external-access/tunnel.json` }]])
    assert.equal(verdict(tool, input).allow, false, `${tool} ${JSON.stringify(input)}`);
  assert.equal(chatToolVerdict({ tool: 'Read', input: { file_path: `${data}/projects/p1/decisions.md` }, cwd, readRoots: [], home }).allow, false, 'without the record root nothing in the data folder opens');
  assert.equal(chatToolVerdict({ tool: 'Read', input: { file_path: `${data}/projects/p1/decisions.md` }, cwd, readRoots: [`${data}/projects`], home }).allow, false, 'the projects folder as a whole is not a record root');
});
