import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, realpath } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { renderRoundtableSeats } from '../public/views/render-ide-shell.js';
import { approvalNotice } from '../public/views/render-approval.js';
import { Store } from '../src/core/store.js';
import { Engine } from '../src/engine.js';
import { quietReady } from './helpers/quiet-v2.js';

const state = sessions => ({ projects: [{ id: 'p1', roles: { leadSessionId: 'lead', workerSessionId: 'worker', reviewerSessionId: 'reviewer' } }], runs: [], sessions, deliveries: [] });

test('role cards: the whole card is a button to that agent detail (aria-label per role), the reconnect button stays separate, a missing agent shows a disabled card with the reason', () => {
  const html = renderRoundtableSeats(state([{ id: 'lead', provider: 'codex', state: 'idle' }, { id: 'reviewer', provider: 'codex', state: 'disconnected', transport: 'managed' }]), 'p1');
  assert.match(html, /data-seat-open data-session-detail="lead" aria-label="총괄 에이전트 상세 보기"/);
  assert.match(html, /data-session-detail="reviewer" aria-label="리뷰 에이전트 상세 보기"/);
  assert.match(html, /disabled aria-label="실행 에이전트 없음 · 목표를 시작하면 만들어집니다"/);assert.match(html, /목표를 시작하면 만들어집니다<\/div>/);
  const review = html.match(/seat-reviewer[^]*?(?=<div class="roundtable-seat-card|<\/div><\/div>$)/)[0];
  assert.match(review, /data-seat-reconnect/);assert.ok(review.indexOf('seat-open') < review.indexOf('data-seat-reconnect'), 'the overlay is a sibling, not a wrapper: no nested buttons');
  assert.equal((html.match(/data-seat-open/g) || []).length, 2, 'only agents that exist are openable');
});

test('approval_required: the card says 승인 필요, the detail shows the reason and 「상태 풀기」, disabled while a delivery is open or quiet is on', () => {
  const s = { id: 'a', state: 'approval_required' };
  const html = approvalNotice(s, [{ sessionId: 'a', status: 'refused', reason: '승인이 필요한 도구가 거절됐습니다', finishedAt: 5 }], []);
  assert.match(html, /승인이 필요한 도구가 거절됐습니다/);assert.match(html, /data-clear-approval="a">상태 풀기/);
  assert.match(approvalNotice(s, [{ sessionId: 'a', status: 'running' }], []), /data-clear-approval="a" disabled/);
  assert.match(approvalNotice(s, [], [{ quietMode: { enabled: true }, roles: { reviewerSessionId: 'a' } }]), /disabled[^]*2분 안에 자동/);
  assert.equal(approvalNotice({ id: 'a', state: 'idle' }, [], []), '');
  assert.match(renderRoundtableSeats(state([{ id: 'reviewer', provider: 'codex', state: 'approval_required' }]), 'p1'), /승인 필요/);
});

test('clearApprovalState: idle only when no delivery is in flight and quiet is off; otherwise refused (409)', async t => {
  const folder = await realpath(await mkdtemp(path.join(os.tmpdir(), 'rt-seat-')));
  const store = new Store(), engine = new Engine(store, { now: () => Date.now() });
  t.after(async () => { await engine.shutdown(); store.close(); });
  const project = engine.createProject({ name: '풀기' }), seats = await quietReady(engine, store, project.id, { folder });
  const set = (state) => { const s = store.get('sessions', seats.reviewer.id);s.state = state;store.put('sessions', s); };
  assert.throws(() => engine.clearApprovalState(seats.reviewer.id), error => error.status === 409, 'not approval_required');
  set('approval_required');store.put('deliveries', { id: 'd1', sessionId: seats.reviewer.id, status: 'running', kind: 'review', createdAt: 1, attempts: [] });
  assert.throws(() => engine.clearApprovalState(seats.reviewer.id), error => error.status === 409 && /진행 중/.test(error.message));
  store.put('deliveries', { ...store.get('deliveries', 'd1'), status: 'refused' });
  engine.setProjectQuietMode(project.id, true);
  assert.throws(() => engine.clearApprovalState(seats.reviewer.id), error => error.status === 409 && /방해금지/.test(error.message));
  engine.setProjectQuietMode(project.id, false);
  assert.equal(engine.clearApprovalState(seats.reviewer.id).state, 'idle');assert.equal(store.get('sessions', seats.reviewer.id).state, 'idle');
});
