import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { mkdtemp, realpath } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { CATALOGS, render, isMsg, setLocale } from '../public/i18n/index.js';
import { localizeResponse } from '../public/shared/localize.js';
import { Store } from '../src/core/store.js';
import { PeerObserver } from '../src/devices/observation.js';
import { JoinClient } from '../src/devices/join.js';
import { ResourceScheduler } from '../src/hardware/resources.js';
import { DecisionGrants } from '../src/relay/grants.js';
import { decisionPublication } from '../src/relay/publication.js';
import { PushService, PUSH_ERRORS } from '../src/push/service.js';
import { b64 } from '../src/push/webpush.js';
import { KIND_PHRASE } from '../src/goals/decisions.js';

const HANGUL = /[가-힣]/;
// 저장·전송을 거친 모양({k, a})으로도 한국어는 옆 문자열과 같고 영어에는 한글이 없다.
function same(text, msg, korean) {
  assert.ok(isMsg(msg), `no key beside: ${text}`);
  const sent = JSON.parse(JSON.stringify(msg));
  assert.equal(render(sent, 'ko'), text);
  assert.doesNotMatch(render(sent, 'en'), HANGUL, text);
  if (korean !== undefined) assert.equal(text, korean);
}
const thrown = fn => { try { fn(); } catch (error) { return error; } throw new Error('did not throw'); };

test('errors from devices, hardware and the relay keep their Korean text and carry a key', () => {
  const store = new Store(), observer = new PeerObserver(store), scheduler = new ResourceScheduler(store, { nodeId: 'host' });
  const grants = new DecisionGrants(store, { shared: () => true, joined: () => true });
  const cases = [
    [() => observer.revoke('none'), '상대 기기를 찾을 수 없습니다.'],
    [() => observer.rename(''), '기기 이름: 값이 비어 있거나 너무 깁니다.'],
    [() => scheduler.register({ kind: 'user' }, {}), '예약은 인증된 에이전트가 등록해야 합니다.'],
    [() => grants.create({}), '기기와 프로젝트, 합류 요청을 확인하세요.'],
  ];
  for (const [fn, korean] of cases) {
    const error = thrown(fn);
    assert.equal(error.message, korean);
    if (error.msg) same(error.message, error.msg);      // 이름표를 붙이는 text()의 문장은 core가 옮긴다
  }
  assert.ok(thrown(() => observer.revoke('none')).msg);
  store.close();
});

test('the observation status, share notices and relay summaries are shown in English', () => {
  const store = new Store(), observer = new PeerObserver(store);
  const status = observer.status();
  same(status.reason, status.reasonMsg, 'LAN 또는 Tailscale IPv4의 인증된 상대와 상태를 교환합니다.');
  same(status.listener.reason, status.listener.reasonMsg, '별도 TLS listener 미구성');
  const peer = { id: '11111111-1111-4111-8111-111111111111', enabled: true, sharedProjects: ['unknown'], droppedShares: { grouped: 2 } };
  const notice = observer.shareLimitOf(peer);
  same(notice.shareLimit, notice.shareLimitMsg,
    '폴더 선택 2개는 그 폴더의 목표가 프로젝트로 묶여 사라졌습니다. 프로젝트를 다시 고르세요. · 이전 버전의 폴더 선택 1개는 저장 프로젝트로 다시 고르세요.');
  // 상한 안내를 저장한 행: 문장과 키가 함께 남는다.
  for (let i = 0; i < 101; i++) store.put('projects', { id: `p${i}`, name: `p${i}` });
  store.put('peers', { ...peer, shareAll: true, droppedShares: undefined });
  observer.snapshotFor(store.get('peers', peer.id));
  const saved = store.get('peers', peer.id);
  same(saved.shareLimit, saved.shareLimitMsg, '공유 상한(프로젝트 100개)으로 최근 활동한 100개만 공유합니다.');
  assert.deepEqual(observer.shareLimitOf({ shareAll: true, shareLimit: '옛 안내' }), { shareLimit: '옛 안내' }, 'an old row has no key');

  const publication = decisionPublication({ sourceNodeId: peer.id, projectId: peer.id, runs: [], items: [{ id: 'i', here: true, projectId: peer.id, kind: 'blocked' }] });
  assert.deepEqual(Object.keys(publication.items[0]).filter(key => key.endsWith('Msg')), [], 'the peer payload is unchanged');
  store.close();
});

test('join rows keep the Korean reason with its key, and the English screen shows it', async () => {
  const dataDir = await realpath(await mkdtemp(path.join(os.tmpdir(), 'roundtable-i18n-')));
  const store = new Store(), authority = { nodeId: 'n', unreachableSince: () => null, remote: () => false };
  const client = new JoinClient({ store, authority, dataDir });
  await client.write(client.file, { phase: 'waiting', url: 'https://127.0.0.1:1', requestId: 'r', expiresAt: 0 });
  client.request = async () => ({ status: 'rejected' });
  const status = await client.poll();
  same(status.reason, status.reasonMsg, '주관 기기가 거절했습니다.');
  setLocale('en');
  try {
    const shown = localizeResponse(JSON.parse(JSON.stringify(status)));
    assert.equal(shown.reason, 'The host device rejected the request.');
  } finally { setLocale('ko'); }
  const error = await client.reconnectObservation().catch(value => value);
  same(error.message, error.msg, '합류한 참여 기기에서만 관측 연결을 다시 시도할 수 있습니다.');
  store.close();
});

test('an unconfirmed honor reservation keeps the key of the reason the host wrote', () => {
  const store = new Store(), actor = { kind: 'agent', nodeId: 'host', sessionId: 'a' };
  const scheduler = new ResourceScheduler(store, { nodeId: 'host' });
  const hardware = scheduler.register(actor, { localId: 'gpu', kind: 'gpu', name: 'fixture' });
  const reservation = scheduler.reserve(actor, { requestId: 'q', resourceId: hardware.id, taskId: 't', purpose: 'fixture', startAt: Date.now(), durationMs: 60000, mode: 'honor' });
  scheduler.start(actor, reservation.id, 'execution');
  const row = () => scheduler.snapshot().reservations[0].honor;
  scheduler.honorEvent(actor, reservation.id, 'started');
  scheduler.honorEvent(actor, reservation.id, 'finish_reported');
  scheduler.honorEvent(actor, reservation.id, 'unconfirmed');
  same(row().unconfirmedReason, row().unconfirmedReasonMsg, '확인하지 못했습니다.');
  scheduler.change(state => scheduler.toUnconfirmed(state.reservations[0], 'agent words'));
  assert.deepEqual([row().unconfirmedReason, row().unconfirmedReasonMsg], ['agent words', undefined]);
  const error = thrown(() => scheduler.honorEvent(actor, reservation.id, 'bad'));
  same(error.message, error.msg, '지원하지 않는 약속 기반 예약 통보입니다.');
  store.close();
});

test('notification phrases equal the decision kinds, and each subscription gets the language chosen when it subscribed', async () => {
  for (const [kind, korean] of Object.entries(KIND_PHRASE)) assert.equal(CATALOGS.ko[`srvdevices.push.kind.${kind}`], korean, kind);
  const dataDir = await realpath(await mkdtemp(path.join(os.tmpdir(), 'roundtable-i18n-push-')));
  const store = new Store(), sent = [];
  const push = await new PushService({ dataDir, store, engine: {}, subject: () => 'https://table.example.com', fetchImpl: async () => ({ status: 201 }) }).init();
  const keys = () => { const ecdh = crypto.createECDH('prime256v1'); ecdh.generateKeys(); return { p256dh: b64(ecdh.getPublicKey()), auth: b64(crypto.randomBytes(16)) }; };
  const endpoint = tail => `https://fcm.googleapis.com/fcm/send/${tail}`;
  await push.subscribe({ endpoint: endpoint('ko'), keys: keys(), currentLocale: 'ko' });
  await push.subscribe({ endpoint: endpoint('en'), keys: keys(), currentLocale: 'en' });
  assert.deepEqual(push.subscriptions.map(s => s.lang), [undefined, 'en']);
  const again = await new PushService({ dataDir, store, engine: {} }).init();
  assert.deepEqual(again.subscriptions.map(s => s.lang), [undefined, 'en'], 'the language is saved');
  // 보내는 본문: deliver가 받은 한국어 문장과 키를 구독 언어로 바꾼다.
  push.deliver = async payload => { sent.push(payload); return {}; };
  await push.test();
  same(sent[0].title, sent[0].titleMsg, '원탁의 AI');
  same(sent[0].body, sent[0].bodyMsg, '알림 테스트입니다. 이 기기에서 알림을 받을 수 있습니다.');
  await push.notify({ items: [{ id: 'a', here: true, notify: true, kind: 'blocked' }, { id: 'b', here: true, notify: true, kind: 'join' }] });
  same(sent[1].body, sent[1].bodyMsg, '막힌 목표가 있습니다 · 합류 요청이 있습니다 (대기 2건)');
  assert.equal(render(sent[1].bodyMsg, 'en'), 'A goal is blocked · There is a join request (waiting: 2)');
  await push.subscribe({ endpoint: endpoint('en'), keys: keys() });
  assert.equal(push.subscriptions[1].lang, undefined, 'subscribing again without English goes back to Korean');
  for (const [code, korean] of Object.entries(PUSH_ERRORS)) { push.error = code; same(korean, push.errorTextMsg()); }
  push.close(); again.close(); store.close();
});
