import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, writeFile, readFile, utimes } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { watchOnce, alertText } from '../scripts/server-watch.mjs';

// 서버가 죽은 것을 처음 발견했을 때 한 번만 알리고, 원문 로그는 싣지 않는다.
test('a dead server is announced once with time, reason, cause kind and the restart line; coming back resets it; a live server stays silent', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'rt-watch-')), sent = [];
  const notify = async text => { sent.push(text); };
  await writeFile(path.join(dir, 'server.log'), '비밀 토큰 abc\nError: database is not open\n    at /secret/file.js:1\n');
  await writeFile(path.join(dir, 'last-run.json'), JSON.stringify({ pid: 9, release: 'release-abc1234-x', startedAt: 1, stoppedAt: null, reason: null }));
  const down = () => Promise.resolve(false), up = () => Promise.resolve(true);
  let r = await watchOnce({ dataDir: dir, probe: up, notify });assert.equal(r.notified, false);assert.equal(sent.length, 0);
  r = await watchOnce({ dataDir: dir, probe: down, notify, now: Date.UTC(2026, 10, 24, 8, 0) });
  assert.equal(r.notified, true);assert.equal(sent.length, 1);
  assert.match(sent[0].body, /비정상 종료 추정/);assert.match(sent[0].body, /Error: database is not open/);assert.match(sent[0].body, /scripts\/roundtable-up\.sh/);
  assert.doesNotMatch(JSON.stringify(sent[0]), /비밀 토큰|\/secret\/file/);
  r = await watchOnce({ dataDir: dir, probe: down, notify, now: Date.UTC(2026, 10, 24, 8, 1) });assert.equal(sent.length, 1, 'not repeated while it stays down (within 10 minutes)');
  await watchOnce({ dataDir: dir, probe: up, notify });assert.equal(JSON.parse(await readFile(path.join(dir, 'watch-state.json'), 'utf8')).down, false);
  await watchOnce({ dataDir: dir, probe: down, notify });assert.equal(sent.length, 2, 'a new outage is announced again');
});
test('alert text for a clean stop says when and why it stopped', () => {
  const t = alertText({ lastRun: { stoppedAt: Date.UTC(2026, 10, 24, 6, 30), reason: 'signal SIGTERM', release: 'r' }, cause: null, release: 'r' });
  assert.match(t.body, /2026-11-24 15:30 KST/);assert.match(t.body, /signal SIGTERM/);
});

test('no alert while a deploy holds the lock (under 5 minutes), an alert if the lock is stale; a server that stays down for 10 minutes is announced once more', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'rt-watch-')), sent = [], notify = async text => { sent.push(text); };
  const down = () => Promise.resolve(false), t0 = Date.UTC(2026, 10, 25, 8, 0);
  await writeFile(path.join(dir, 'last-run.json'), JSON.stringify({ pid: 9, release: 'r', startedAt: 1, stoppedAt: t0 - 5000, reason: 'signal SIGTERM' }));
  const lock = path.join(dir, 'deploy.lock');await writeFile(lock, '1 1');await utimes(lock, new Date(t0 - 60_000), new Date(t0 - 60_000));
  let r = await watchOnce({ dataDir: dir, probe: down, notify, now: t0 });
  assert.equal(r.notified, false);assert.equal(r.deploying, true);assert.equal(sent.length, 0, 'a fresh deploy lock: silent');
  r = await watchOnce({ dataDir: dir, probe: down, notify, now: t0 + 10 * 60_000 });
  assert.equal(r.notified, true);assert.equal(sent.length, 1, 'a stale lock (deploy stuck) is announced');
  r = await watchOnce({ dataDir: dir, probe: down, notify, now: t0 + 11 * 60_000 });assert.equal(sent.length, 1, 'not again within 10 minutes of the first alert');
  r = await watchOnce({ dataDir: dir, probe: down, notify, now: t0 + 21 * 60_000 });
  assert.equal(r.renotified, true);assert.equal(sent.length, 2);assert.match(sent[1].body, /1\d분째 내려가 있습니다/);
  r = await watchOnce({ dataDir: dir, probe: down, notify, now: t0 + 40 * 60_000 });assert.equal(sent.length, 2, 'only one reminder');
});
