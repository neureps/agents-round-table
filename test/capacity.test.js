import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, realpath } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { Store } from '../src/core/store.js';
import { Engine } from '../src/engine.js';
import { parseClaudeCapacity, CAPACITY_UNAVAILABLE } from '../src/agents/capacity.js';
import { capacityLine, agoText } from '../public/shared/capacity.js';
import { renderRoundtableSeats } from '../public/views/render-ide-shell.js';
import { PUBLIC_ACTOR, LOCAL_ACTOR } from '../src/core/actor.js';
import { allow } from '../src/core/permissions.js';

// 용량 표시: 스트림에 이미 오는 값만(Claude rate_limit_event). 값이 없는 공급자는 「확인 불가」, 마지막 값과 받은 시각을 함께 보인다.
const EVENT = { type: 'rate_limit_event', rate_limit_info: { status: 'allowed', resetsAt: 1796014800, rateLimitType: 'seven_day', overageStatus: 'rejected', isUsingOverage: false,
  unifiedWindows: { seven_day: { utilization: 0.07, resetsAt: 1796014800, status: 'allowed' }, five_hour: { utilization: 0.4, resetsAt: 1795500000, status: 'allowed' } } } };

test('the Claude rate_limit_event (as the real stream sends it) becomes windows with used fraction, reset time in ms and status; a malformed event gives nothing', () => {
  const parsed = parseClaudeCapacity(EVENT);
  assert.deepEqual(parsed.windows.map(w => [w.type, w.label, w.used, w.resetsAt, w.status]), [['seven_day', '주간', 0.07, 1796014800000, 'allowed'], ['five_hour', '5시간', 0.4, 1795500000000, 'allowed']]);
  assert.equal(parseClaudeCapacity({ type: 'rate_limit_event' }), null);assert.equal(parseClaudeCapacity(null), null);
  assert.equal(parseClaudeCapacity({ rate_limit_info: { unifiedWindows: { seven_day: { utilization: 'x' } } } }), null);
  assert.equal(parseClaudeCapacity({ rate_limit_info: { unifiedWindows: { seven_day: { utilization: 63, resetsAt: 1 } } } }).windows[0].used, 0.63, 'a percent-looking value is read as a percent');
  assert.deepEqual(parseClaudeCapacity({ rate_limit_info: { rateLimitType: 'seven_day', status: 'allowed_warning', resetsAt: 5 } }).windows[0], { type: 'seven_day', label: '주간', used: null, resetsAt: 5000, status: 'allowed_warning' });
});

test('the engine records the last value per window with its time through the delivery event path; Codex and Antigravity always read as unavailable with a reason; everyone may see it (permission table)', async t => {
  let at = 5_000_000;
  const store = new Store(), engine = new Engine(store, { now: () => at });
  t.after(async () => { await engine.shutdown(); store.close(); });
  assert.equal(engine.capacityView().claude.available, false, 'nothing received yet');
  assert.match(engine.capacityView().claude.reason, /아직/);
  engine.recordCapacity('claude', parseClaudeCapacity(EVENT));
  at += 60_000;
  engine.recordCapacity('claude', parseClaudeCapacity({ rate_limit_info: { unifiedWindows: { seven_day: { utilization: 0.1, resetsAt: 1796014800, status: 'allowed' } } } }));
  const view = engine.capacityView();
  assert.equal(view.claude.available, true);
  assert.equal(view.claude.windows.find(w => w.type === 'seven_day').used, 0.1, 'the newer value replaced the older one');
  assert.equal(view.claude.windows.find(w => w.type === 'seven_day').at, 5_060_000);assert.ok(view.claude.windows.find(w => w.type === 'five_hour'), 'other windows are kept');
  assert.equal(view.codex.available, false);assert.equal(view.codex.reason, CAPACITY_UNAVAILABLE.codex);assert.equal(view.antigravity.available, false);
  engine.recordCapacity('codex', parseClaudeCapacity(EVENT));
  assert.equal(engine.capacityView().codex.available, false, 'only the Claude stream is a source; nothing is invented for others');
  assert.deepEqual(engine.capacityView({ actor: PUBLIC_ACTOR }), engine.capacityView({ actor: LOCAL_ACTOR }), 'capacity is shown the same way on the public address');
  assert.equal(allow(PUBLIC_ACTOR, 'capacityView'), true);
  // 전달 경로: deliverAgent가 받는 onEvent의 capacity 이벤트가 기록된다
  const folder = await realpath(await mkdtemp(path.join(os.tmpdir(), 'rt-capacity-')));
  const session = await engine.createSession({ provider: 'claude', cwd: folder, role: 'actor', mode: 'workspace-write' });
  engine.adapters.deliver = async (_s, _d, options) => { options.onEvent?.({ kind: 'capacity', capacity: parseClaudeCapacity({ rate_limit_info: { unifiedWindows: { seven_day: { utilization: 0.5, resetsAt: 1796014800, status: 'allowed' } } } }) });return { status: 'succeeded', nativeId: session.nativeId || 'x', result: 'ok' }; };
  await engine.deliverAgent(session, { id: 'd1', kind: 'user_chat', body: 'x', attempts: [] }, {}).catch(() => {});
  assert.equal(engine.capacityView().claude.windows.find(w => w.type === 'seven_day').used, 0.5, 'the value from the stream event was recorded');
});

test('the display text: used fraction becomes percent left, reset time in the local zone, how long ago; unavailable is said plainly with the reason as hover text', () => {
  process.env.TZ = 'Asia/Seoul';      // 기대 값의 시간대(화면은 보는 사람의 시간대를 쓴다)
  const now = 1_795_452_000_000;
  const known = capacityLine({ available: true, at: now - 12 * 60_000, windows: [{ type: 'seven_day', label: '주간', used: 0.37, resetsAt: Date.UTC(2026, 10, 27, 0, 0), status: 'allowed', at: now - 12 * 60_000 }] }, now);
  assert.equal(known.text, '주간 63% 남음 · 재설정 11/27 09:00 · 12분 전 기준');assert.equal(known.known, true);
  assert.equal(capacityLine({ available: true, windows: [{ type: 'seven_day', label: '주간', used: 0.97, resetsAt: null, status: 'allowed_warning', at: now }] }, now).low, true);
  const none = capacityLine({ available: false, reason: 'Codex 스트림에는 남은 용량 값이 오지 않습니다' }, now);
  assert.equal(none.text, '남은 용량 확인 불가');assert.match(none.title, /Codex 스트림/);assert.equal(capacityLine(undefined, now).known, false);
  assert.equal(agoText(now - 30_000, now), '방금');assert.equal(agoText(now - 3 * 3600_000, now), '3시간 전');
});

test('role cards show the capacity line, the session state and what it is doing; a provider without a value reads 확인 불가; the time card disables +30 with a visible reason', () => {
  const now = Date.now();
  const state = { projects: [{ id: 'p1', roles: { leadSessionId: 'lead', workerSessionId: 'worker', reviewerSessionId: 'reviewer' } }], runs: [{ id: 'r1', projectId: 'p1', coordinatorId: 'lead', sessionId: 'worker', reviewerId: 'reviewer', version: 1, status: 'waiting_result', goal: '기준선 준비', limits: { durationMs: 3600000 } }],
    runInfo: { r1: { elapsedMs: 60000 } },
    sessions: [{ id: 'lead', provider: 'claude', state: 'idle', model: 'claude-opus-5-5' }, { id: 'worker', provider: 'codex', state: 'idle', model: 'gpt-6-luna' }, { id: 'reviewer', provider: 'antigravity', state: 'idle' }],
    deliveries: [{ id: 'd', sessionId: 'lead', status: 'running', kind: 'quiet_lead' }], capacityNow: now,
    capacity: { claude: { available: true, at: now - 300000, windows: [{ type: 'seven_day', label: '주간', used: 0.2, resetsAt: now + 86400000, status: 'allowed', at: now - 300000 }] }, codex: { available: false, reason: 'Codex 스트림에는 남은 용량 값이 오지 않습니다' }, antigravity: { available: false, reason: 'x' } } };
  const html = renderRoundtableSeats(state, 'p1', { unavailable: false });
  assert.match(html, /주간 80% 남음 · 재설정 \d+\/\d+ \d\d:\d\d · 5분 전 기준/);
  assert.equal((html.match(/남은 용량 확인 불가/g) || []).length, 2, 'codex and antigravity');
  assert.match(html, /작업 중 · 방해금지 대신 결정/);assert.match(html, /유휴/);
  assert.match(html, /맡은 일: 목표 작업 수행/, 'the role description is labelled so it is not read as the state');assert.doesNotMatch(html, /유휴 · /, 'an idle seat shows no work');assert.doesNotMatch(html, /현재 목표 작업 수행 중/);
  const stopped = renderRoundtableSeats({ ...state, runs: [{ ...state.runs[0], status: 'completed' }] }, 'p1', { unavailable: true });
  assert.doesNotMatch(stopped, /data-goal-timer/, 'no timer without an active goal');
  const noInfo = renderRoundtableSeats({ ...state, runInfo: {} }, 'p1', {});
  assert.match(noInfo, /data-add-goal-time[^>]*disabled aria-disabled="true"/);assert.match(noInfo, /data-goal-time-reason class="seat-timer-limit">목표 상태를 확인하세요/, 'the disabled button always comes with a reason');
  const enabled = renderRoundtableSeats(state, 'p1', {});
  assert.doesNotMatch(enabled, /data-add-goal-time[^>]*disabled/);assert.match(enabled, /data-goal-time-reason class="seat-timer-limit"><\/span>/);
});

test('the Claude CLI adapter forwards a rate_limit_event of the real stream as a capacity event and keeps running (no extra model call)', async () => {
  const { CliAdapters } = await import('../src/agents/adapters.js');
  const adapters = new CliAdapters(), requestedId = '5b0c1a64-8d0d-4f2b-9f2e-000000000009', events = [];
  adapters.authenticate = async () => ({ ok: true });
  let calls = 0;
  adapters.runner = async (_command, _args, options) => {
    calls++;
    options.onLine(JSON.stringify({ type: 'system', subtype: 'init', session_id: requestedId }));
    options.onLine(JSON.stringify({ type: 'assistant', message: { model: 'claude-haiku-5-5', content: [{ type: 'text', text: 'ok' }] }, session_id: requestedId }));
    options.onLine(JSON.stringify({ ...EVENT, session_id: requestedId }));
    options.onLine(JSON.stringify({ type: 'result', is_error: false, result: 'ok', session_id: requestedId, usage: { input_tokens: 1, output_tokens: 1 } }));
    return { spawned: true, code: 0, stdout: '', stderr: '' };
  };
  const folder = await realpath(await mkdtemp(path.join(os.tmpdir(), 'rt-capacity-cli-')));
  const result = await adapters.deliver({ provider: 'claude', interface: 'cli', transport: 'managed', cwd: folder, mode: 'workspace-write', requestedId, authMode: 'subscription' }, { id: 'd', kind: 'x', body: 'hi', attempts: [] }, { onEvent: e => events.push(e) });
  assert.equal(result.status, 'succeeded');assert.equal(calls, 1, 'one process, no extra call');
  const cap = events.find(e => e.kind === 'capacity');
  assert.deepEqual(cap.capacity.windows.map(w => [w.type, w.used]), [['seven_day', 0.07], ['five_hour', 0.4]]);
});
