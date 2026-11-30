import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { spawnSync } from 'node:child_process';
import { X509Certificate } from 'node:crypto';
import os from 'node:os';
import path from 'node:path';
import { Store } from '../src/core/store.js';
import { ResourceScheduler } from '../src/hardware/resources.js';
import { startResourceServer, resourceRequest } from '../src/hardware/resource-network.js';
import { hash, secret } from '../src/core/util.js';

// F6(리뷰 2026-10-19): 약속 기반(honor) 예약은 일반 finish로 끝낼 수 없다. repro-honor-finish.mjs를 기대값을 뒤집어 옮겼다.
// 하드웨어는 가짜이고 프로세스는 없다. 모든 파일은 임시 폴더에 둔다.
const NOW = 1000000, HONOR_MESSAGE = /약속 기반 예약은 종료 보고 후 확인 절차로 끝납니다/;
const A = { kind: 'agent', nodeId: 'host', sessionId: 'actor-A' }, B = { kind: 'agent', nodeId: 'host', sessionId: 'actor-B' };
function setup(t) {
  const store = new Store(), scheduler = new ResourceScheduler(store, { now: () => NOW, nodeId: 'host' });
  t.after(() => store.close());
  const hardware = scheduler.register(A, { localId: 'fake-gpu', kind: 'gpu', name: 'fixture hardware; no process' });
  const reserve = (actor, requestId, mode) => scheduler.reserve(actor, { requestId, resourceId: hardware.id, taskId: `task-${requestId}`, purpose: 'fixture',
    startAt: NOW, durationMs: 60000, ...(mode ? { mode } : {}) });
  const by = id => scheduler.snapshot().reservations.find(r => r.id === id);
  return { store, scheduler, hardware, reserve, by };
}
function honorPair(t) {
  const w = setup(t), first = w.reserve(A, 'first', 'honor'), second = w.reserve(B, 'second', 'honor');
  w.scheduler.start(A, first.id, 'fixture-execution');
  w.scheduler.honorEvent(A, first.id, 'started');
  return { ...w, first, second };
}

test('F6: a generic finish of an honor reservation is refused (409) and nothing is released or promoted', t => {
  const w = honorPair(t);
  assert.throws(() => w.scheduler.finish(A, w.first.id, { executionId: 'fixture-execution', outcome: 'completed', evidence: 'finished' }),
    error => error.status === 409 && HONOR_MESSAGE.test(error.message));
  assert.throws(() => w.scheduler.finish(A, w.first.id, { executionId: 'fixture-execution', outcome: 'failed', evidence: 'failed' }), HONOR_MESSAGE);
  const first = w.by(w.first.id), next = w.by(w.second.id);
  assert.equal(first.status, 'running');
  assert.equal(first.honor.state, 'in_use');
  assert.equal(next.status, 'queued', 'the next reservation was not promoted');
});

test('F6: the same refusal comes through the real TLS reservation server', async t => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'rt-honor-finish-'));
  const keyPath = path.join(dir, 'key.pem'), certPath = path.join(dir, 'cert.pem');
  const args = ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-keyout', keyPath, '-out', certPath, '-days', '1', '-subj', '/CN=honor-finish'];
  const made = spawnSync('openssl', args, { stdio: 'pipe' });
  assert.equal(made.status, 0);
  const cert = await readFile(certPath), key = await readFile(keyPath);
  const store = new Store(), scheduler = new ResourceScheduler(store, { nodeId: 'mac' }), token = secret(), otherToken = secret();
  const web = await startResourceServer({ scheduler, cert, key, hubId: 'hub', credentials: [
    { tokenHash: hash(token), actor: { kind: 'agent', nodeId: 'mac', sessionId: 'mac-session' } },
    { tokenHash: hash(otherToken), actor: { kind: 'agent', nodeId: 'wsl', sessionId: 'wsl-session' } }] });
  t.after(async () => { await web.close(); store.close(); await rm(dir, { recursive: true, force: true }); });
  const connection = { url: `https://127.0.0.1:${web.port}`, fingerprint: hash(new X509Certificate(cert).raw) };
  const mac = input => resourceRequest({ ...connection, token }, input), wsl = input => resourceRequest({ ...connection, token: otherToken }, input);
  const gpu = await mac({ action: 'register', resource: { localId: 'fake-gpu', kind: 'gpu', name: 'fixture hardware; no process' } });
  const reservation = (id, mode) => ({ requestId: id, resourceId: gpu.id, taskId: id, purpose: 'fixture', startAt: 0, durationMs: 60000, mode });
  const first = await mac({ action: 'reserve', reservation: reservation('first', 'honor') });
  const second = await wsl({ action: 'reserve', reservation: reservation('second', 'honor') });
  await mac({ action: 'start', reservationId: first.id, executionId: 'run-1' });
  await mac({ action: 'honor', reservationId: first.id, event: 'started' });
  await assert.rejects(mac({ action: 'finish', reservationId: first.id, completion: { executionId: 'run-1', evidence: 'finished' } }), HONOR_MESSAGE);
  const snapshot = await mac({ action: 'snapshot' });
  assert.equal(snapshot.reservations.find(r => r.id === first.id).status, 'running');
  assert.equal(snapshot.reservations.find(r => r.id === second.id).status, 'queued');
});

test('F6: an honor reservation ends only through the report-ask-confirm route, and only then does the next one move up', t => {
  const w = honorPair(t);
  w.scheduler.honorEvent(A, w.first.id, 'finish_reported');
  assert.equal(w.by(w.second.id).status, 'queued', 'a finish report alone does not release the hardware');
  assert.equal(w.by(w.first.id).status, 'running');
  assert.throws(() => w.scheduler.honorEvent(A, w.first.id, 'confirmed', { askId: 'never-asked-1' }), error => error.status === 409,
    'a confirmation needs the question it answers');
  w.scheduler.honorEvent(A, w.first.id, 'confirm_asked', { askId: 'ask-12345678' });
  assert.equal(w.by(w.second.id).status, 'queued', 'asking is not releasing either');
  w.scheduler.honorEvent(A, w.first.id, 'confirmed', { askId: 'ask-12345678' });
  assert.equal(w.by(w.first.id).status, 'completed');
  assert.equal(w.by(w.first.id).honor.state, 'finished');
  assert.equal(w.by(w.second.id).status, 'reserved', 'the confirmed return granted the next reservation');
  assert.equal(w.by(w.second.id).handoff.by, 'agent');
});

test('F6: the user\'s release confirmation is the other route; a repeated finish afterwards is a no-op, another outcome conflicts', t => {
  const w = honorPair(t);
  w.scheduler.honorEvent(A, w.first.id, 'finish_reported');
  w.scheduler.honorEvent(A, w.first.id, 'unconfirmed', { reason: 'no answer' });
  assert.equal(w.by(w.second.id).status, 'queued', 'an unconfirmed return holds the queue');
  w.scheduler.userRelease(w.first.id);
  assert.equal(w.by(w.first.id).status, 'completed');
  assert.equal(w.by(w.first.id).honor.releasedBy, 'user');
  assert.equal(w.by(w.second.id).status, 'reserved');
  const finished = { executionId: 'fixture-execution', outcome: 'completed', evidence: 'finished' };
  assert.equal(w.scheduler.finish(A, w.first.id, finished).status, 'completed', 'a late duplicate finish after the proper end is a no-op');
  assert.throws(() => w.scheduler.finish(A, w.first.id, { ...finished, outcome: 'failed' }), error => error.status === 409);
});

test('F6: a plain (non-honor) reservation still finishes, hands over and repeats idempotently', t => {
  const w = setup(t), first = w.reserve(A, 'plain-a'), second = w.reserve(B, 'plain-b');
  w.scheduler.start(A, first.id, 'run-a');
  const done = w.scheduler.finish(A, first.id, { executionId: 'run-a', outcome: 'completed', evidence: 'ended' });
  assert.equal(done.status, 'completed');
  assert.equal(w.by(second.id).status, 'reserved', 'the next reservation moved up');
  const again = w.scheduler.finish(A, first.id, { executionId: 'run-a', outcome: 'completed', evidence: 'ended' });
  assert.equal(again.status, 'completed', 'a repeated call is a no-op');
  assert.throws(() => w.scheduler.finish(A, first.id, { executionId: 'run-a', outcome: 'failed', evidence: 'ended' }), error => error.status === 409);
});

test('F6: a failure before the use started (no start notice, state granted) is cleanup, not a return: allowed as failed, never as completed', t => {
  const w = setup(t), first = w.reserve(A, 'unsent-a', 'honor'), second = w.reserve(B, 'unsent-b', 'honor');
  w.scheduler.start(A, first.id, 'unsent-run');
  assert.equal(w.by(first.id).honor.state, 'granted');
  assert.throws(() => w.scheduler.finish(A, first.id, { executionId: 'unsent-run', outcome: 'completed', evidence: 'finished' }), HONOR_MESSAGE);
  const failed = w.scheduler.finish(A, first.id, { executionId: 'unsent-run', outcome: 'failed', evidence: 'the request was never sent' });
  assert.equal(failed.status, 'failed');
  assert.equal(w.by(second.id).status, 'reserved', 'the waiting reservation moves up at once');
  const next = honorPair(t);
  assert.throws(() => next.scheduler.finish(A, next.first.id, { executionId: 'fixture-execution', outcome: 'failed', evidence: 'gave up' }), HONOR_MESSAGE,
    'once the start was announced even a failure is not an unconfirmed return');
});
