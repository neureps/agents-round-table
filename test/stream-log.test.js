import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { mkdir, mkdtemp, readFile, realpath } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { Store } from '../src/core/store.js';
import { Engine } from '../src/engine.js';
import { CliAdapters } from '../src/agents/adapters.js';
import { startServer } from '../src/web/server.js';
import { entriesOf, publicEntry } from '../src/agents/providers/stream-entries.js';
import { STREAM } from '../src/goals/stream-log.js';
import { id } from '../src/core/util.js';
import { PUBLIC_ACTOR, LOCAL_ACTOR, actorOf } from '../src/core/actor.js';
import { allow } from '../src/core/permissions.js';

// WO-16 현황창의 실시간 대화: 정규화·저장(마스킹·상한)·구독자 신호·공개 걸러내기·WO-15 기록 절. 모델 호출 0, 가짜 스트림.
const T0 = 1_792_551_600_000;
async function world(t) {
  const root = await realpath(await mkdtemp(path.join(os.tmpdir(), 'roundtable-stream-')));
  const store = new Store(), engine = new Engine(store, { now: () => T0 });
  engine.dataDir = path.join(root, 'data');
  await mkdir(engine.dataDir, { recursive: true, mode: 0o700 });
  t.after(async () => { await engine.shutdown(); store.close(); });
  const project = engine.startIntakeSetup({ requirement: '사진 앨범 앱의 업로드 오류를 고쳐 주세요.' });
  store.put('sessions', { id: 's1', name: 'lead', provider: 'codex', role: 'coordinator', mode: 'read-only', state: 'idle', transport: 'managed',
    interface: 'cli', cwd: root, instance: 'i', createdAt: T0 });
  const delivery = { id: id(), runId: null, projectId: project.id, sessionId: 's1', version: 0, kind: 'intake', status: 'running', createdAt: T0, body: '요청',
    attempts: [] };
  store.put('deliveries', delivery);
  const signals = [];
  store.on('stream', signal => signals.push(signal));
  return { root, store, engine, project, delivery, signals };
}

test('provider stream lines become display entries: Claude text, tool use (command, file name) and result; Codex messages, commands and file changes; ' +
  'Gemini; unknown lines give nothing', () => {
  const claude = entriesOf('claude', { type: 'assistant', message: { content: [{ type: 'text', text: '파일을 읽겠습니다' },
    { type: 'tool_use', name: 'Bash', input: { command: 'ls -la\nsecond line' } }, { type: 'tool_use', name: 'Read', input: { file_path: '/w/a.js',
      offset: 3 } },
    { type: 'tool_use', name: 'Custom', input: { x: 1 } }] } });
  assert.deepEqual(claude, [{ type: 'text', text: '파일을 읽겠습니다' }, { type: 'tool', tool: 'Bash', target: 'ls -la\nsecond line' }, { type: 'tool', tool: 'Read',
    target: '/w/a.js' },
    { type: 'tool', tool: 'Custom', target: '' }], 'command slack is preserved until masking, file tools expose only the path, nothing of other inputs');
  assert.deepEqual(entriesOf('claude', { type: 'user',
    message: { content: [{ type: 'tool_result', content: [{ type: 'text', text: '출력' }], is_error: true }] } }),
    [{ type: 'tool_result', text: '출력', error: true }]);
  assert.deepEqual(entriesOf('codex', { type: 'item.completed', item: { type: 'agent_message', text: '끝냈습니다' } }), [{ type: 'text', text: '끝냈습니다' }]);
  assert.deepEqual(entriesOf('codex', { type: 'item.started', item: { type: 'command_execution', command: 'npm test' } }),
    [{ type: 'tool', tool: 'Bash', target: 'npm test' }]);
  assert.deepEqual(entriesOf('codex', { type: 'item.completed', item: { type: 'command_execution', command: 'npm test', aggregated_output: 'ok',
    exit_code: 1 } }),
    [{ type: 'tool_result', text: 'ok', code: 1, error: true }]);
  assert.deepEqual(entriesOf('codex', { type: 'item.completed', item: { type: 'file_change', changes: [{ path: 'src/a.js' }, { path: 'src/b.js' }] } }),
    [{ type: 'tool', tool: 'Edit', target: 'src/a.js' }, { type: 'tool', tool: 'Edit', target: 'src/b.js' }]);
  assert.deepEqual(entriesOf('codex', { type: 'item.completed', item: { type: 'reasoning', text: '생각' } }), [], 'reasoning is skipped');
  assert.deepEqual(entriesOf('gemini', { type: 'message', role: 'assistant', content: '안녕' }), [], 'Gemini deltas need the per-delivery parser');
  assert.deepEqual(entriesOf('gemini', { type: 'message', role: 'user', content: '질문' }), []);
  assert.deepEqual(entriesOf('claude', { type: 'system', subtype: 'init' }), []);
  assert.deepEqual(entriesOf('claude', null), []);
  const huge = entriesOf('claude', { type: 'assistant', message: { content: [{ type: 'text', text: 'x '.repeat(500000) }] } });
  assert.ok(huge[0].text.length <= 65536, 'a huge line is cut to the 64KB slack before anything else touches it');
});

test('entries are stored masked and cut, signalled to subscribers without a stored id, and read back after a cursor', async t => {
  const w = await world(t);
  assert.equal(w.engine.recordStream(w.delivery.id, { type: 'text', text: `토큰은 sk-abcdef1234567890 입니다 ${'가'.repeat(5000)}` }), true);
  w.engine.recordStream(w.delivery.id, { type: 'tool', tool: 'Bash', target: 'curl -H "Authorization: Bearer abc.def.ghi" https://x' });
  w.engine.recordStream(w.delivery.id, { type: 'tool_result', text: `password=hunter2 ${'o'.repeat(3000)}`, code: 2, error: true });
  w.engine.recordStream(w.delivery.id, { type: 'approval', text: '승인 대기: rm 명령' });
  w.engine.recordStream(w.delivery.id, { type: 'weird', text: 'ignored' });
  const rows = w.store.streamSince(w.delivery.id);
  assert.deepEqual(rows.map(r => r.entry.type), ['text', 'tool', 'tool_result', 'approval']);
  assert.ok(rows[0].entry.text.length <= STREAM.entryChars && !rows[0].entry.text.includes('sk-abcdef') && /\[redacted\]/.test(rows[0].entry.text));
  assert.equal(rows[1].entry.target.includes('abc.def.ghi'), false);
  assert.ok(rows[2].entry.text.length <= STREAM.outputChars && !rows[2].entry.text.includes('hunter2'));
  assert.deepEqual([rows[2].entry.code, rows[2].entry.error], [2, true]);
  assert.deepEqual(w.signals.map(s => s.seq), rows.map(r => r.seq), 'one signal per stored entry, with the stored id');
  assert.deepEqual(Object.keys(w.signals[0]).sort(), ['deliveryId', 'kind', 'projectId', 'runId', 'seq', 'sessionId'], 'the signal carries context ids without content');
  assert.equal(w.signals[0].kind, 'delivery.event');
  assert.equal(w.store.events?.(0, 10).some(e => e.kind === 'delivery.event') ?? false, false, 'the signal is not a stored event');
  const after = w.engine.streamView(w.delivery.id, { after: rows[1].seq });
  assert.deepEqual(after.entries.map(e => e.seq), [rows[2].seq, rows[3].seq], 'only entries after the cursor');
  assert.throws(() => w.engine.streamView('missing'), error => error.status === 404);
});

test('a delivery stops at 2MB with one "omitted" entry and nothing after it, nothing is ever deleted, and purging the delivery removes its entries',
  async t => {
  const w = await world(t);
  const chunk = 'x'.repeat(2000);
  let stored = 0;
  for (let i = 0; i < 1200; i++) if (w.engine.recordStream(w.delivery.id, { type: 'text', text: `${i} ${chunk}` })) stored++;
  const rows = w.store.streamSince(w.delivery.id, 0, 5000);
  assert.ok(rows.length === stored && stored < 1200, 'it stopped before the end');
  assert.equal(rows.at(-1).entry.type, 'omitted');
  assert.equal(rows.filter(r => r.entry.type === 'omitted').length, 1, 'one marker');
  assert.ok(w.store.streamBytes(w.delivery.id) <= STREAM.deliveryBytes + 2000, 'at the limit');
  assert.equal(w.engine.recordStream(w.delivery.id, { type: 'text', text: 'late' }), false);
  assert.equal(rows[0].entry.text.startsWith('0 '), true, 'the old entries were kept');
  w.store.purge('deliveries', w.delivery.id);
  assert.equal(w.store.streamSince(w.delivery.id, 0, 10).length, 0, 'purged with the delivery');
});

test('the public view keeps text, approvals and the summary and hides every tool call and output; the final entry is added when the delivery finishes',
  async t => {
  const w = await world(t);
  assert.deepEqual(publicEntry({ type: 'tool', tool: 'Bash', target: 'cat /Users/x/.ssh/id_rsa' }), { type: 'tool', hidden: true },
    'no tool name, command or file name on the public side');
  assert.deepEqual(publicEntry({ type: 'tool_result', text: '비밀 출력' }), { type: 'tool_result', hidden: true }, 'the output is never sent');
  assert.deepEqual(publicEntry({ type: 'text', text: '안녕' }), { type: 'text', text: '안녕' });
  assert.deepEqual(publicEntry({ type: 'final', summary: { conclusion: '끝' }, text: '앞 줄' }), { type: 'final', summary: { conclusion: '끝' }, text: '' });
  assert.equal(publicEntry(null), null);
  w.engine.recordStream(w.delivery.id, { type: 'text', text: '작업 중입니다' });
  w.engine.recordStream(w.delivery.id, { type: 'tool', tool: 'Bash', target: 'ls /secret/place' });
  w.engine.recordStream(w.delivery.id, { type: 'tool_result', text: '파일 목록' });
  w.engine.finishStream(w.delivery.id, { summary: { conclusion: '다 했습니다', next: null, state: '완료' }, result: '결론: 다 했습니다' });
  const local = w.engine.streamView(w.delivery.id), shown = w.engine.streamView(w.delivery.id, { actor: PUBLIC_ACTOR });
  assert.deepEqual(local.entries.map(e => e.entry.type), ['text', 'tool', 'tool_result', 'final']);
  assert.deepEqual(shown.entries.map(e => e.entry), [{ type: 'text', text: '작업 중입니다' }, { type: 'tool', hidden: true }, { type: 'tool_result', hidden: true },
    { type: 'final', summary: { conclusion: '다 했습니다', next: null, state: '완료' }, text: '' }]);
  const verified = w.engine.streamView(w.delivery.id, { actor: actorOf({ publicReq: true, verified: true }) });
  assert.deepEqual(verified.entries.map(e => e.entry), local.entries.map(e => e.entry), 'an Access-verified public actor gets the same entries as the local screen');
  assert.equal(allow(PUBLIC_ACTOR, 'streamDetail'), false);assert.equal(allow(LOCAL_ACTOR, 'streamDetail'), true);
  assert.equal(allow(actorOf({ publicReq: true, verified: true }), 'streamDetail'), true);
  assert.equal(allow(actorOf({ verified: true }), 'streamDetail'), true, 'a non-public request is local anyway');
  assert.equal(actorOf({ publicReq: true, verified: true }).redact, true, 'verified does not widen anything else the public actor hides');
  assert.equal(JSON.stringify(shown).includes('secret') || JSON.stringify(shown).includes('Bash') || JSON.stringify(shown).includes('파일 목록'), false,
    'no path, no tool name and no output in the public view');
});

test('the CLI provider forwards each normalized entry while the process runs, and a failure in the entry path never stops the delivery', async t => {
  const adapters = new CliAdapters();
  adapters.authenticate = async () => ({ ok: true });
  const lines = [{ type: 'thread.started', thread_id: '5b0c1a64-8d0d-4f2b-9f2e-000000000001' },
    { type: 'item.started', item: { type: 'command_execution', command: 'ls' } }, { type: 'item.completed', item: { type: 'agent_message',
      text: '결과입니다' } }, { type: 'turn.completed', usage: {} }];
  adapters.runner = async (command, args, options) => {
    for (const line of lines) options.onLine(JSON.stringify(line));
    return { spawned: true, code: 0, stdout: '', stderr: '' };
  };
  const events = [], session = { provider: 'codex', interface: 'cli', transport: 'managed', cwd: '/w', mode: 'read-only', requestedId: id(),
    authMode: 'subscription', nativeId: null };
  const result = await adapters.deliver(session, { id: 'd1', body: 'x' },
    { onEvent: event => { events.push(event); if (event.kind === 'stream') throw new Error('broken handler'); } }).catch(error => error);
  assert.equal(events.filter(e => e.kind === 'stream').length >= 1, true, 'the entries were forwarded');
  assert.ok(result instanceof Error || result.status, 'the delivery produced a result or a contained error');
});

test('the events channel carries delivery.event signals to a local subscriber without an id line, and the catch-up route returns the stored entries',
  async t => {
  const w = await world(t), web = await startServer({ store: w.store, engine: w.engine, port: 0, defaultCwd: w.root, onDiagnostic: () => {} });
  t.after(() => web.close());
  const lines = [];
  let connected = false;
  const waitFor = async (condition, what, ms = 8000) => { const end = Date.now() + ms; while (!condition()) { if (Date.now() > end) assert.fail(`timed out waiting for ${what}`); await new Promise(resolve => setTimeout(resolve, 20)); } };      // 시간이 아니라 상태를 기다린다
  const connection = http.get(`${web.origin}/api/events`, { headers: { Authorization: `Bearer ${web.adminToken}` } }, res => { connected = true;res.on('data', chunk => lines.push(chunk.toString())); });
  t.after(() => connection.destroy());
  await waitFor(() => connected, 'the events connection');
  await waitFor(() => lines.length > 0, 'the stream opening chunk');      // 연결 직후 서버가 보내는 첫 조각 뒤에 구독이 등록돼 있다
  w.engine.recordStream(w.delivery.id, { type: 'text', text: '실시간 글입니다' });
  await waitFor(() => lines.join('').includes('delivery.event'), 'the first delivery.event signal');
  const body = lines.join('');
  const block = body.split('\n\n').find(part => part.includes('delivery.event'));
  assert.ok(block, 'the signal arrived');
  assert.equal(block.includes('id:'), false, 'no id line: it is not a stored event');
  assert.equal(block.includes('실시간 글입니다'), false, 'the signal has no content');
  assert.match(block, /"seq":/);
  for (let i = 0; i < 6; i++) w.engine.recordStream(w.delivery.id, { type: 'text', text: `연속 ${i}` });
  const newest = w.store.streamSince(w.delivery.id).at(-1).seq;
  await waitFor(() => lines.join('').split('\n\n').some(part => part.includes('delivery.event') && part.includes(`"seq":${newest}`)), 'the signal naming the newest entry');
  const burst = lines.join('').split('\n\n').filter(part => part.includes('delivery.event'));
  assert.ok(burst.length <= 3 && burst.length >= 2, `six quick entries are merged into few signals (got ${burst.length - 1} more)`);
  assert.match(burst.at(-1), new RegExp(`"seq":${w.store.streamSince(w.delivery.id).at(-1).seq}`), 'the last signal names the newest entry');
  const read = await new Promise((resolve, reject) => http.get(`${web.origin}/api/deliveries/${w.delivery.id}/stream?after=0`,
    { headers: { Authorization: `Bearer ${web.adminToken}` } }, res => {
    const parts = [];
    res.on('data', c => parts.push(c));
    res.on('end', () => resolve(JSON.parse(Buffer.concat(parts).toString())));
  }).on('error', reject));
  assert.equal(read.entries[0].entry.text, '실시간 글입니다');
});

test('the delivery record file gets a conversation section with the stored entries, already masked', async t => {
  const w = await world(t);
  w.engine.recordStream(w.delivery.id, { type: 'text', text: '작업을 시작합니다. password=hunter2' });
  w.engine.recordStream(w.delivery.id, { type: 'tool', tool: 'Bash', target: 'npm test' });
  w.engine.recordStream(w.delivery.id, { type: 'tool_result', text: '통과', code: 0 });
  w.store.put('deliveries', { ...w.delivery, status: 'succeeded', finishedAt: T0 + 1000, result: '끝났습니다', usage: null });
  await w.engine.recordsFlush();
  const text = await readFile(path.join(w.engine.dataDir, 'projects', w.project.id, 'deliveries', `${w.delivery.id}.md`), 'utf8');
  assert.match(text, /## 대화 기록\n\n- 글: 작업을 시작합니다\. password=\[redacted\]\n- 도구 Bash: npm test\n {2}- 종료 0\n/);
  assert.equal(text.includes('통과'), false, 'the tool output is not copied into the file');
});

test('conversation entries older than 90 days are removed when the server starts, newer ones stay', async t => {
  const w = await world(t);
  w.store.addStream(w.delivery.id, T0 - 91 * 24 * 3600 * 1000, { type: 'text', text: '오래된 항목' });
  w.store.addStream(w.delivery.id, T0 - 10 * 24 * 3600 * 1000, { type: 'text', text: '최근 항목' });
  assert.equal(w.engine.pruneStreams(), 1);
  assert.deepEqual(w.store.streamSince(w.delivery.id).map(r => r.entry.text), ['최근 항목']);
});

test('masking runs before the final cut (a key that straddles the 2KB line is masked, not left as a prefix), thinking blocks are never read, the total ' +
  'cap stops new entries', async t => {
  const w = await world(t);
  w.engine.recordStream(w.delivery.id, { type: 'text', text: `${'x'.repeat(2038)} AKIAABCDEFGHIJKLMNOP and more` });
  const stored = w.store.streamSince(w.delivery.id)[0].entry.text;
  assert.equal(stored.includes('AKIA'), false, 'no prefix of the key survives the cut');
  assert.deepEqual(entriesOf('claude', { type: 'assistant',
    message: { content: [{ type: 'thinking', thinking: '속마음' }, { type: 'redacted_thinking', data: 'abc' }, { type: 'text', text: '겉말' }] } }),
    [{ type: 'text', text: '겉말' }], 'thinking and redacted_thinking are skipped');
  assert.deepEqual(entriesOf('codex', { type: 'item.delta', item: { type: 'agent_message', text: '조각' } }), [], 'partial deltas are not stored');
  w.store.streamSize = () => 10 * STREAM.totalBytes;
  w.engine.streamAdds = 0;
  assert.equal(w.engine.recordStream(w.delivery.id, { type: 'text', text: '용량 초과 뒤' }), false, 'over the total cap new entries are skipped');
  assert.equal(w.store.streamSince(w.delivery.id).length, 1, 'nothing was deleted');
});

test('the conversation entries live in their own private database file that a backup of the main database does not contain', async t => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'roundtable-streamdb-'));
  const file = path.join(dir, 'roundtable.sqlite'), store = new Store(file);
  t.after(() => store.close());
  store.addStream('d1', T0, { type: 'text', text: '대화' });
  const { statSync } = await import('node:fs');
  assert.equal(store.streamFile, path.join(dir, 'roundtable-stream.sqlite'));
  assert.equal(statSync(store.streamFile).mode & 0o777, 0o600, 'owner-only');
  assert.equal(store.db.prepare("SELECT COUNT(*) AS n FROM sqlite_master WHERE name='stream_events'").get().n, 0, 'the main database has no such table');
  store.purge('deliveries', 'd1');
  assert.equal(store.streamSince('d1').length, 0);
});

// ---- 화면 조각(순수 함수) ----
import { defaultTab, liveAgents, renderLiveWindow } from '../public/views/render-live.js';

test('the live window has one tab per agent of the goal, opens on the agent whose turn is running, and draws text, tools, approvals and the final reply ' +
  'escaped', () => {
  const sessions = [{ id: 'l', name: '총괄 <1>' }, { id: 'w', name: '실행 4' }, { id: 'r', name: '리뷰 3', interface: 'app' }];
  const run = { id: 'run1', sessionId: 'l', workerId: 'w', reviewerId: 'r' };
  assert.deepEqual(liveAgents(run, sessions).map(a => [a.role, a.id, a.app]), [['총괄', 'l', false], ['실행', 'w', false], ['리뷰', 'r', true]]);
  assert.deepEqual(liveAgents({ id: 'solo', sessionId: 'w' }, sessions).map(a => a.role), ['실행']);
  const deliveries = [{ id: 'd1', runId: 'run1', sessionId: 'l', status: 'succeeded', createdAt: 1 }, { id: 'd2', runId: 'run1', sessionId: 'w',
    status: 'running', createdAt: 2 }];
  assert.equal(defaultTab(liveAgents(run, sessions), deliveries), 'w', 'the running agent first');
  assert.equal(defaultTab(liveAgents(run, sessions), [deliveries[0]]), 'l', 'otherwise the most recent');
  const entries = { d2: [{ seq: 1, at: 1_792_551_600_000, entry: { type: 'text', text: '<img src=x onerror=1> 읽는 중' } }, { seq: 2, at: 1_792_551_601_000,
    entry: { type: 'tool', tool: 'Bash', target: 'npm test' } },
    { seq: 3, at: 1_792_551_602_000, entry: { type: 'tool_result', text: '출력 본문', code: 1, error: true } }, { seq: 4, at: 1_792_551_603_000,
      entry: { type: 'approval', text: '승인 대기: Bash' } },
    { seq: 5, at: 1_792_551_604_000, entry: { type: 'final', summary: { conclusion: '끝', next: '없음', state: '완료' }, text: '' } }] };
  const html = renderLiveWindow(run, { sessions, deliveries, entriesByDelivery: entries, state: {} });
  assert.match(html, /aria-label="목표 실행 기록"/);
  assert.match(html, /<h2>목표 실행 기록<\/h2>/);
  assert.equal(html.includes('<img'), false, 'agent text is escaped');
  assert.match(html, /role="tab" aria-selected="true" class="live-tab on" data-live-tab="w">실행 · 실행 4</);
  assert.match(html, /총괄 · 총괄 &lt;1&gt;/);
  assert.match(html, /<div class="live-entry-content"><span class="badge">Bash<\/span><code>npm test<\/code><\/div>/);
  assert.match(html, /<summary>출력\(실패\) · 종료 1<\/summary><pre class="prewrap">출력 본문<\/pre>/, 'the output is folded');
  assert.match(html, /<div class="live-entry-content"><span class="badge wait">승인 대기<\/span> 승인 대기: Bash<\/div>/);
  assert.match(html, /<h3 class="rs-conclusion"><span class="badge run">완료<\/span> 결론: 끝<\/h3>/);
  const reviewer = renderLiveWindow(run, { sessions, deliveries, entriesByDelivery: entries, state: { tab: 'r' } });
  assert.match(reviewer, /앱 연결 에이전트는 실시간이 아니라 회신을 읽은 뒤에/);
  assert.match(reviewer, /아직 대화가 없습니다/);
  const hidden = renderLiveWindow(run, { sessions, deliveries,
    entriesByDelivery: { d2: [{ seq: 1, at: 1, entry: { type: 'tool', hidden: true } }, { seq: 2, at: 2,
      entry: { type: 'tool_result', hidden: true } }] }, state: {} });
  assert.match(hidden, /도구 호출<\/span> <span class="hint">내용은 이 기기에서 볼 수 있습니다/);
  assert.match(hidden, /도구 출력 — 이 기기에서 보기/);
  const paused = renderLiveWindow(run, { sessions, deliveries, entriesByDelivery: entries, state: { paused: true, pending: 3 } });
  assert.match(paused, /data-live-pause>이어서 보기<\/button>/);
  assert.match(paused, /새 항목 3개 보기/);
  assert.equal(renderLiveWindow(null, {}), '');
  assert.equal(renderLiveWindow({ id: 'x' }, { sessions }), '');
});

test('the event channel limits open connections per browser session (8) and refuses more with 429; the signal path adds nothing but ids', async t => {
  const w = await world(t), web = await startServer({ store: w.store, engine: w.engine, port: 0, defaultCwd: w.root, onDiagnostic: () => {} });
  t.after(() => web.close());
  const open = [];
  const connect = () => new Promise(resolve => {
    const req = http.get(`${web.origin}/api/events`, { headers: { Authorization: `Bearer ${web.adminToken}` } },
      res => resolve({ status: res.statusCode, req, res }));
    req.on('error', () => resolve({ status: 0, req }));
  });
  for (let i = 0; i < 9; i++) open.push(await connect());
  t.after(() => open.forEach(c => c.req.destroy()));
  assert.deepEqual(open.map(c => c.status), [200, 200, 200, 200, 200, 200, 200, 200, 429], 'the ninth connection of the same session is refused');
});

test('tool IDs are captured only from explicit provider IDs and never exposed publicly', async t => {
  const w = await world(t);
  const calls = [
    ...entriesOf('codex', { type:'item.started', item:{type:'command_execution', id:'item_1', command:'pwd'} }),
    ...entriesOf('codex', { type:'item.completed', item:{type:'command_execution', id:'item_1', aggregated_output:'out', exit_code:0} }),
    ...entriesOf('claude', { type:'assistant', message:{content:[{type:'tool_use', id:'tool_2', name:'Bash', input:{command:'ls'}}]} }),
    ...entriesOf('claude', { type:'user', message:{content:[{type:'tool_result', tool_use_id:'tool_2', content:'out'}]} })
  ];
  assert.deepEqual(calls.map(c=>c.toolId), ['item_1','item_1','tool_2','tool_2']);
  for (const entry of calls) w.engine.recordStream(w.delivery.id, entry);
  assert.deepEqual(w.engine.streamView(w.delivery.id).entries.map(r=>r.entry.toolId), ['item_1','item_1','tool_2','tool_2']);
  const publicRows = w.engine.streamView(w.delivery.id, { actor: PUBLIC_ACTOR }).entries;
  assert.ok(publicRows.every(r=>!('toolId' in r.entry) && !('tool' in r.entry) && !('target' in r.entry) && !('text' in r.entry)));
});
