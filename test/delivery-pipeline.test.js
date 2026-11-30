import test from 'node:test';
import assert from 'node:assert/strict';
import { DELIVERY_KINDS, readOnlyView, sessionForSend, sendReadOnly, oneShotKinds } from '../src/goals/delivery/pipeline.js';
import { ONE_SHOT_KINDS } from '../src/goals/one-shot.js';

// 구조 개선 1번(첫 단계): 읽기 전용 세션 모양과 발송 한 곳이 옛 코드와 같은 결과를 낸다.
test('the kind table lists the one-shot kinds restart-policy knows about, and every kind has a readOnly/perRun answer', () => {
  assert.deepEqual([...oneShotKinds()].sort(), [...ONE_SHOT_KINDS].sort());
  for (const [kind, v] of Object.entries(DELIVERY_KINDS)) assert.ok(typeof v.perRun === 'boolean' && (v.readOnly === null || typeof v.readOnly === 'boolean'), kind);
});

test('readOnlyView equals the old inline shape and does not change the session row; sessionForSend keeps the session as is when not read-only', () => {
  const session = { id: 's', provider: 'claude', mode: 'workspace-write', nativeId: 'n' };
  const view = readOnlyView(session);
  assert.deepEqual(view, { ...session, mode: 'read-only' });assert.equal(session.mode, 'workspace-write');assert.notEqual(view, session);
  assert.equal(sessionForSend(session, false), session);assert.deepEqual(sessionForSend(session, true), view);
});

test('sendReadOnly passes the read-only session view, the delivery and the options to engine.deliverAgent unchanged', async () => {
  const calls = [], engine = { deliverAgent: async (...args) => { calls.push(args);return { status: 'succeeded' }; } };
  const session = { id: 's', mode: 'workspace-write' }, delivery = { id: 'd' }, options = { timeoutMs: 5 };
  assert.deepEqual(await sendReadOnly(engine, session, delivery, options), { status: 'succeeded' });
  assert.deepEqual(calls[0][0], { id: 's', mode: 'read-only' });assert.equal(calls[0][1], delivery);assert.equal(calls[0][2], options);
});

import { readySession, reviveIfRestarted, reviveAll } from '../src/goals/delivery/pipeline.js';
test('session selection helpers: revive first, then return the fresh row; non-disconnected rows are returned as given; missing ids are skipped by reviveAll', () => {
  const log = [], rows = { a: { id: 'a', state: 'idle' } }, engine = { reviveRestarted: id => { log.push(id);if (id === 'b') { rows.b = { id: 'b', state: 'idle' };return true; }return false; }, session: id => { if (!rows[id]) throw new Error('없음');return rows[id]; } };
  assert.equal(readySession(engine, 'a'), rows.a);assert.deepEqual(log, ['a']);
  assert.throws(() => readySession(engine, 'zz'), /없음/);
  const given = { id: 'a', state: 'idle' };assert.equal(reviveIfRestarted(engine, given), given);
  assert.equal(reviveIfRestarted(engine, { id: 'b', state: 'disconnected' }), rows.b);
  log.length = 0;reviveAll(engine, ['a', undefined, 'c']);assert.deepEqual(log, ['a', undefined, 'c']);
});

import { resendAfterDenial, DENIED_RETRY_NOTE } from '../src/goals/delivery/pipeline.js';
test('resendAfterDenial: a refused read-only review/decision with denials is resent once with the read-only note and the same options; other outcomes pass through untouched', async () => {
  const sentCalls = [], streams = [];
  const engine = { recordStream: (key, entry) => streams.push([key, entry]), deliverAgent: async (session, delivery, options) => { sentCalls.push({ session, delivery, options });return { status: 'succeeded', result: 'ok' }; } };
  const base = { key: 'k', delivery: { kind: 'review' }, sent: { body: '요청' }, session: { id: 's', mode: 'workspace-write' }, readOnly: true, signal: null, boundaryFailure: null, options: { timeoutMs: 7, access: 'a' } };
  const refused = { status: 'refused', reason: '거절', denials: [{ tool: 'Bash' }] };
  const next = await resendAfterDenial(engine, { ...base, outcome: refused });
  assert.deepEqual(next, { status: 'succeeded', result: 'ok' });assert.equal(sentCalls.length, 1);
  assert.equal(sentCalls[0].delivery.body, `요청${DENIED_RETRY_NOTE}`);assert.equal(sentCalls[0].session.mode, 'read-only');assert.equal(sentCalls[0].options.timeoutMs, 7);assert.equal(sentCalls[0].options.access, 'a');
  assert.equal(streams[0][1].subtype, 'tool_denied_retry');
  for (const outcome of [{ status: 'succeeded' }, { status: 'refused', denials: [] }, { ...refused, providerFailed: true }]) assert.equal(await resendAfterDenial(engine, { ...base, outcome }), outcome);
  assert.equal(await resendAfterDenial(engine, { ...base, delivery: { kind: 'work' }, outcome: refused }), refused);
  assert.equal(await resendAfterDenial(engine, { ...base, boundaryFailure: new Error('x'), outcome: refused }), refused);
  assert.equal(sentCalls.length, 1);
  // 다시 보내도 거절이면 이유에 「한 번 다시 보냈습니다」가 붙고, 보내다 던지면 not_sent.
  engine.deliverAgent = async () => refused;assert.match((await resendAfterDenial(engine, { ...base, outcome: refused })).reason, /한 번 다시 보냈습니다/);
  engine.deliverAgent = async () => { throw new Error('연결 끊김'); };assert.deepEqual(await resendAfterDenial(engine, { ...base, outcome: refused }), { status: 'not_sent', reason: '연결 끊김' });
});

import { reservesHardware, deliveryReadOnly, RESERVED_KINDS } from '../src/goals/delivery/pipeline.js';
test('1e step functions equal the old inline conditions for every kind', () => {
  const kinds = Object.keys(DELIVERY_KINDS);
  for (const reserved of [true, false]) for (const kind of kinds)
    assert.equal(reservesHardware(() => reserved, {}, kind), reserved && ['work', 'review', 'nudge'].includes(kind), `${reserved}/${kind}`);
  assert.deepEqual([...RESERVED_KINDS], ['work', 'review', 'nudge']);
  for (const quietForce of [true, false]) for (const kind of kinds) for (const role of ['reviewer', 'worker']) for (const match of [true, false]) {
    const delivery = { id: 'd', kind }, run = { noProgressReview: { decisionId: match ? 'd' : 'x' } }, session = { role };
    const old = quietForce || kind === 'resource_plan' || kind === 'review' || role === 'reviewer' || (kind === 'decision' && run.noProgressReview?.decisionId === delivery.id);
    assert.equal(deliveryReadOnly({ quietForce, delivery, session, run }), Boolean(old), `${quietForce}/${kind}/${role}/${match}`);
  }
  assert.equal(deliveryReadOnly({ quietForce: false, delivery: { id: 'd', kind: 'work' }, session: {}, run: {} }), false);
});

import { runlessDelivery } from '../src/goals/delivery/pipeline.js';
test('1f runlessDelivery equals the old hand-written runless row (same fields, values and key order), extras appended', () => {
  const engine = { now: () => '2026-11-25T00:00:00.000Z' }, session = { instance: 'inst-1' };
  const old = { id: 'd1', runId: null, projectId: 'p', version: 0, sessionId: 's', instance: 'inst-1', kind: 'autopilot_next', conversationOrigin: { projectId: 'p', role: 'lead', runId: null, runVersion: null },
    body: 'b', status: 'running', createdAt: engine.now(), attempts: [], result: null, inReplyTo: null, evaluated: true };
  const made = runlessDelivery(engine, { id: 'd1', projectId: 'p', sessionId: 's', session, kind: 'autopilot_next', origin: { projectId: 'p', role: 'lead', runId: null, runVersion: null }, body: 'b' });
  assert.deepEqual(made, old);
  assert.equal(JSON.stringify(made), JSON.stringify(old));
  const quiet = runlessDelivery(engine, { id: 'd2', projectId: 'p', sessionId: 's', session, kind: 'quiet_lead', origin: { projectId: 'p', role: 'lead', runId: null, runVersion: null }, body: 'b', extra: { quietGeneration: 3, quietItemId: 'i', quietItem: null, requestedModel: 'm' } });
  assert.deepEqual(Object.keys(quiet).slice(-4), ['quietGeneration', 'quietItemId', 'quietItem', 'requestedModel']);
  assert.equal(quiet.evaluated, true);
});

import { toolDenied } from '../src/goals/delivery/pipeline.js';
test('1g toolDenied: structured denials first, reason text for providers without denials, providerFailed never', async () => {
  assert.equal(toolDenied({ denials: [{ tool: 'Bash' }], reason: '다른 문구' }), true);
  assert.equal(toolDenied({ reason: '승인이 필요한 도구가 거절됐습니다. CLI의 권한 설정을 확인하세요.' }), true);
  assert.equal(toolDenied({ denials: [], reason: '다른 일' }), false);
  assert.equal(toolDenied({ denials: [{ tool: 'Bash' }], providerFailed: true }), false);
  assert.equal(toolDenied({ reason: '도구가 거절됐습니다', providerFailed: true }), false);
  assert.equal(toolDenied(null), false);
  // 합친 뒤 두 경로(목표 전달의 재전송·대신 결정 질문)가 같은 조건·같은 안내: 이유 문구뿐인 거절 리뷰도 다시 보낸다.
  const sent = [];
  const engine = { recordStream() {}, deliverAgent: async (s, d) => { sent.push(d.body);return { status: 'succeeded', result: 'ok' }; } };
  const out = await resendAfterDenial(engine, { key: 'k', delivery: { kind: 'review' }, outcome: { status: 'refused', reason: '승인이 필요한 도구가 거절됐습니다.' }, sent: { body: 'q' }, session: { id: 's' }, readOnly: true, signal: null, boundaryFailure: null, options: {} });
  assert.equal(out.status, 'succeeded');assert.equal(sent[0], `q${DENIED_RETRY_NOTE}`);
});

import { runlessBase } from '../src/goals/delivery/pipeline.js';
test('1g runlessBase equals the common fields the user_chat and bundle rows wrote by hand', () => {
  const engine = { now: () => 77 }, session = { instance: 'i' };
  assert.deepEqual(runlessBase(engine, { id: 'x', projectId: 'p', sessionId: 's', session, kind: 'user_chat', status: 'queued' }),
    { id: 'x', kind: 'user_chat', projectId: 'p', runId: null, version: 0, sessionId: 's', instance: 'i', status: 'queued', evaluated: true, createdAt: 77, attempts: [], result: null, inReplyTo: null });
  assert.equal(runlessBase(engine, { id: 'x', projectId: 'p', sessionId: 's', session, kind: 'bundle' }).status, 'running');
});
