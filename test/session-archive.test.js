import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm, mkdir, readFile, writeFile } from 'node:fs/promises';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import os from 'node:os';
import path from 'node:path';
import { gzipSync } from 'node:zlib';
import { Store } from '../src/core/store.js';
import { Engine } from '../src/engine.js';
import { CliAdapters } from '../src/agents/adapters.js';
import { startServer } from '../src/web/server.js';
import { id } from '../src/core/util.js';
import { collectRows, writeBundle, verifyBundle, deleteArchived, restoreBundle, resolveArchiveDir, listBundles } from '../src/goals/session-archive.js';
import { sessionRetentionCandidates, DAY_MS } from '../src/goals/session-retention.js';
import { renderRunCards, recentFinished } from '../public/views/render-home-view.js';
import { liveAgents } from '../public/views/render-live.js';
import { agentChips, goalStatus } from '../public/views/render-status.js';
import { nextPrompt } from '../src/goals/autopilot/common.js';

const NOW = Date.UTC(2026, 11, 28, 12);
async function seeded(t) {
  const root = await mkdtemp(path.join(os.tmpdir(), 'rt-sessarch-')), store = new Store(path.join(root, 'roundtable.sqlite'));
  t.after(async () => { store.close();await rm(root, { recursive: true, force: true }); });
  const session = (name, extra = {}) => { const s = { id: id(), name, provider: 'claude', role: 'actor', state: 'idle', instance: id(), cwd: '/tmp', mode: 'read-only', createdAt: NOW - 90 * DAY_MS, lastSeen: NOW - 40 * DAY_MS, ...extra };store.put('sessions', s);return s; };
  const old = session('옛 세션'), fresh = session('새 세션', { lastSeen: NOW - DAY_MS, createdAt: NOW - DAY_MS });
  const delivery = (s, extra = {}) => { const d = { id: id(), sessionId: s.id, projectId: 'p', runId: null, kind: 'user_chat', status: 'succeeded', version: 0, createdAt: NOW - 45 * DAY_MS, finishedAt: NOW - 45 * DAY_MS, attempts: [], ...extra };store.put('deliveries', d);store.addStream(d.id, d.createdAt, { type: 'text', text: '대화' });return d; };
  const d1 = delivery(old), d2 = delivery(old), d3 = delivery(fresh, { createdAt: NOW - DAY_MS, finishedAt: NOW - DAY_MS });
  store.event('session.created', { sessionId: old.id }, NOW - 90 * DAY_MS);store.event('delivery.finished', { deliveryId: d1.id }, NOW - 45 * DAY_MS);store.event('session.created', { sessionId: fresh.id }, NOW - DAY_MS);store.event('other', { x: 1 }, NOW);
  return { root, store, old, fresh, d1, d2, d3 };
}

test('archive bundle: written to a temp name, re-read and compared, then final; rows to be removed are exactly the old session, its deliveries, its events and its stream rows', async t => {
  const w = await seeded(t), rows = collectRows(w.store, [w.old.id]);
  assert.deepEqual([rows.sessions.length, rows.deliveries.length, rows.events.length, rows.stream_events.length], [1, 2, 2, 2]);
  const target = path.join(w.root, 'archive');
  const { dir, manifest } = writeBundle(target, rows, { at: NOW, days: 30 });
  assert.deepEqual(readdirSync(target).filter(n => n.startsWith('.')), [], 'no partial folder is left behind');
  assert.equal(listBundles(target).length, 1);assert.match(readFileSync(path.join(dir, 'README.txt'), 'utf8'), /--restore/);
  assert.deepEqual(Object.values(manifest.files).map(f => f.rows), [1, 2, 2, 2]);
  assert.equal(verifyBundle(dir).manifest.sessionIds[0], w.old.id);
  // 한 글자라도 바뀌면 대조가 막는다
  const tampered = path.join(dir, 'deliveries.jsonl.gz');await writeFile(tampered, gzipSync(Buffer.from('{}\n')));
  assert.throws(() => verifyBundle(dir), /해시·크기가 매니페스트와 다릅니다/);
});

test('delete only after verification, integrity stays ok, other sessions are untouched, and restore brings every row back once (idempotent)', async t => {
  const w = await seeded(t), rows = collectRows(w.store, [w.old.id]), target = path.join(w.root, 'archive');
  const { dir } = writeBundle(target, rows, { at: NOW, days: 30 });verifyBundle(dir, { expectRows: rows });
  const removed = deleteArchived(w.store, rows);
  assert.deepEqual(removed, { sessions: 1, deliveries: 2, events: 2 });
  assert.equal(w.store.get('sessions', w.old.id), null);assert.ok(w.store.get('sessions', w.fresh.id), 'the recent session stays');assert.ok(w.store.get('deliveries', w.d3.id));
  assert.equal(w.store.streamSince(w.d1.id).length, 0, 'the stream rows went with their delivery');
  assert.equal(w.store.db.prepare('PRAGMA integrity_check').get().integrity_check, 'ok');
  assert.equal(w.store.events(0, 100).filter(e => e.data.sessionId === w.fresh.id).length, 1, 'events of the recent session stay');
  const back = restoreBundle(w.store, dir);
  assert.deepEqual(back.restored, { sessions: 1, deliveries: 2, events: 2, stream_events: 2 });assert.ok(w.store.get('sessions', w.old.id));assert.equal(w.store.streamSince(w.d1.id).length, 1);
  assert.equal(w.store.events(0, 100).filter(e => e.data.sessionId === w.old.id).length, 1);
  const again = restoreBundle(w.store, dir);assert.deepEqual(again.restored, { sessions: 0, deliveries: 0, events: 0, stream_events: 0 }, 'a second restore adds nothing');
  assert.equal(again.skipped.sessions, 1);
});

test('archive location: the configured one (env), else <data>/archive/sessions; a configured location that does not exist is "not available" and never replaced by the default', () => {
  assert.deepEqual(resolveArchiveDir({ env: {}, dataDir: '/data' }), { dir: '/data/archive/sessions', configured: false, available: true });
  const missing = resolveArchiveDir({ env: { ROUNDTABLE_ARCHIVE_DIR: '/no/such/external/archive' }, dataDir: '/data' });
  assert.equal(missing.dir, '/no/such/external/archive');assert.equal(missing.available, false);assert.equal(missing.configured, true);
  assert.equal(resolveArchiveDir({ env: { ROUNDTABLE_ARCHIVE_DIR: os.tmpdir() }, dataDir: '/data' }).available, true);
});

test('command: dry-run changes nothing; a missing configured archive dir skips and deletes nothing; a held lock stops it; apply on a stopped data folder archives, verifies and removes, and restore returns it', async t => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'rt-sessarch-cmd-')), data = path.join(root, 'data');await mkdir(data);t.after(() => rm(root, { recursive: true, force: true }));
  const store = new Store(path.join(data, 'roundtable.sqlite'));
  const NOW2 = Date.now(), oldAt = NOW2 - 60 * DAY_MS;
  const s = { id: id(), name: '아주 옛 세션', provider: 'claude', role: 'actor', state: 'idle', instance: id(), cwd: '/tmp', mode: 'read-only', createdAt: oldAt, lastSeen: oldAt };store.put('sessions', s);
  store.put('deliveries', { id: id(), sessionId: s.id, projectId: 'p', runId: null, kind: 'user_chat', status: 'succeeded', version: 0, createdAt: oldAt, finishedAt: oldAt, attempts: [] });
  store.close();
  const script = new URL('../scripts/archive-sessions.mjs', import.meta.url).pathname, run = (args, env = {}) => spawnSync(process.execPath, [script, '--data-dir', data, ...args], { encoding: 'utf8', env: { ...process.env, ROUNDTABLE_ENV_FILE: '/nonexistent', ...env } });
  const counts = () => { const st = new Store(path.join(data, 'roundtable.sqlite'));const out = [st.all('sessions').length, st.all('deliveries').length];st.close();return out; };
  let r = run([]);assert.equal(r.status, 0, r.stderr);assert.match(r.stdout, /"candidates":1/);assert.match(r.stdout, /dry-run/);assert.deepEqual(counts(), [1, 1]);
  r = run(['--apply'], { ROUNDTABLE_ARCHIVE_DIR: path.join(root, 'not-connected') });assert.equal(r.status, 0, r.stderr);assert.match(r.stdout, /건너뜀: 설정한 보관 위치가 없습니다/);assert.deepEqual(counts(), [1, 1], 'nothing deleted when the archive location is missing');
  await writeFile(path.join(data, 'daemon.lock'), '');r = run(['--apply'], { ROUNDTABLE_ARCHIVE_DIR: root });assert.equal(r.status, 3);assert.deepEqual(counts(), [1, 1], 'a running server (lock) blocks writing');await rm(path.join(data, 'daemon.lock'));
  const archive = path.join(root, 'archive');await mkdir(archive);
  r = run(['--apply'], { ROUNDTABLE_ARCHIVE_DIR: archive });assert.equal(r.status, 0, r.stdout + r.stderr);
  const result = JSON.parse(r.stdout.trim().split('\n').at(-1));assert.equal(result.integrity, 'ok');assert.deepEqual(result.removed, { sessions: 1, deliveries: 1, events: 0 });assert.deepEqual(counts(), [0, 0]);
  assert.ok(existsSync(path.join(data, 'backups')) && readdirSync(path.join(data, 'backups')).some(n => n.startsWith('pre-a7c41e5-')), 'a full DB backup was made first');
  const bundle = path.join(archive, listBundles(archive)[0]);
  r = run(['--restore', bundle]);assert.equal(r.status, 0, r.stderr);assert.deepEqual(counts(), [1, 1], 'restore brings them back');
});

// 세션 행이 빠진 뒤에도(끝난 목표가 그 id를 가리킴) 화면·요약·다음 목표 요청이 오류 없이 「보관된 세션」으로 보인다.
test('after an archived session row is gone, an ended goal that points to it still renders everywhere: summary, state, decisions, activity, home card, goal agents, next-goals prompt', async t => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'rt-dangle-')), store = new Store(path.join(root, 'roundtable.sqlite')), adapters = new CliAdapters();
  adapters.deliver = async s => ({ status: 'succeeded', nativeId: s.nativeId || id(), result: '{}' });
  const engine = new Engine(store, { adapters });engine.dataDir = path.join(root, 'data');await mkdir(engine.dataDir);const work = path.join(root, 'work');await mkdir(work);
  let web;t.after(async () => { await web?.close().catch(() => {});await engine.shutdown().catch(() => {});store.close();await rm(root, { recursive: true, force: true }); });
  const session = await engine.createSession({ provider: 'codex', cwd: work, mode: 'workspace-write' });
  const project = engine.createProject({ name: '예시' });project.intake = { status: 'confirmed', folder: work, spec: { done: '끝' }, sources: {}, attachments: [], firstGoals: [], goalChoices: [], questions: [], lead: { sessionId: session.id } };store.put('projects', project);
  const run = await engine.createRun({ sessionId: session.id, projectId: project.id, workMode: 'general', goal: '목표 하나\n설명', description: '설명', completion: 'confirm' });
  const ended = store.get('runs', run.id);ended.status = 'completed';store.put('runs', ended);
  const stale = store.get('sessions', session.id);stale.state = 'idle';stale.lastSeen = 1;stale.createdAt = 1;store.put('sessions', stale);
  const rows = collectRows(store, [session.id]), { dir } = writeBundle(path.join(root, 'archive'), rows, { at: Date.now(), days: 30 });verifyBundle(dir, { expectRows: rows });deleteArchived(store, rows);
  assert.equal(store.get('sessions', session.id), null);assert.equal(store.get('runs', run.id).sessionId, session.id, 'the ended goal still points at the archived session');
  web = await startServer({ store, engine, port: 0, defaultCwd: work });
  const call = async p => { const res = await fetch(`${web.origin}${p}`, { headers: { Authorization: `Bearer ${web.adminToken}` } });return { status: res.status, body: await res.text() }; };
  for (const p of ['/api/state/summary', '/api/state', '/api/decisions', `/api/projects/${project.id}/activity`]) assert.equal((await call(p)).status, 200, p);
  const state = JSON.parse((await call('/api/state/summary')).body), shown = state.runs.find(r => r.id === run.id);
  assert.ok(shown && shown.title, 'the ended goal is still listed with its title');assert.ok(!state.sessions.some(s => s.id === session.id));
  assert.doesNotThrow(() => engine.decisions({}));assert.doesNotThrow(() => nextPrompt(store.get('projects', project.id), store.all('runs')));
  assert.ok(nextPrompt(store.get('projects', project.id), store.all('runs')).includes('목표 하나'), 'the next-goals request still lists the ended goal');
  // 홈: 진행 중 카드는 끝난 목표를 그리지 않으므로(오류 없이 비어 있음) 같은 목표를 진행 중으로 보아도 세션 이름 자리에서 깨지지 않는다. 끝난 목표는 「최근 끝난 일」에 제목으로 나온다.
  const liveHtml = renderRunCards({ runs: [{ ...shown, status: 'ready' }], projects: state.projects, sessions: state.sessions, runInfo: {}, deliveries: state.deliveries });
  assert.doesNotMatch(liveHtml, /undefined|NaN/);assert.match(liveHtml, /에이전트 없음/, 'a goal still in progress keeps the plain missing-agent text');
  const recent = recentFinished({ runs: [shown], projects: state.projects, runInfo: {} });assert.equal(recent.length, 1);assert.match(JSON.stringify(recent), /목표 하나/);
  assert.equal(liveAgents(shown, state.sessions)[0].name, '보관된 세션');assert.equal(agentChips(shown, { sessions: state.sessions, deliveries: [] })[0].name, '보관된 세션');
  assert.doesNotThrow(() => goalStatus(shown, { deliveries: state.deliveries, sessions: state.sessions }));
  // 진행 중인 목표가 가리키는 없는 세션은 「보관된 세션」이 아니라 기존 표시를 그대로 쓴다(이 경우는 후보가 아니라서 정상적으로는 생기지 않는다)
  assert.equal(liveAgents({ ...shown, status: 'ready' }, state.sessions)[0].name, '(없는 에이전트)');
});

test('a session that an unfinished goal still uses is never archived whatever its age, and the archive command is not wired into any automatic path', async t => {
  const w = await seeded(t);
  const engine = new Engine(w.store, { now: () => NOW });
  w.store.put('runs', { id: id(), projectId: 'p', status: 'blocked', goal: 'g', version: 1, sessionId: w.old.id, criteria: [], createdAt: NOW - 50 * DAY_MS });
  assert.ok(!sessionRetentionCandidates(engine, { now: NOW }).some(c => c.id === w.old.id), 'a blocked (resumable) goal keeps its session');
  const deploy = readFileSync(new URL('../scripts/deploy-release.sh', import.meta.url), 'utf8'), sched = readFileSync(new URL('../src/goals/scheduler.js', import.meta.url), 'utf8');
  assert.doesNotMatch(deploy + sched, /archive-sessions|session-archive/, 'manual command only: nothing calls it automatically');
  await engine.shutdown();
});
