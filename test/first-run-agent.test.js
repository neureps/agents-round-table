import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, realpath, rm } from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { fileURLToPath } from 'node:url';
import { Store } from '../src/core/store.js';
import { Engine } from '../src/engine.js';
import { CliAdapters } from '../src/agents/adapters.js';
import { startServer } from '../src/web/server.js';
import { renderDetect } from '../public/views/render-agents.js';
import { startChecklist } from '../public/views/render-home-view.js';
import { setLocale } from '../public/i18n/index.js';

// 2026-11-30 README 따라하기: 처음 설치하면 최근 폴더가 서버를 켠 폴더(앱 저장소)라 「이 에이전트 사용」이 항상 거절됐다.
const app = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
async function world(t) {
  const root = await realpath(await mkdtemp(path.join(os.tmpdir(), 'rt-first-run-'))), project = path.join(root, 'project');await mkdir(project);
  const store = new Store(), adapters = new CliAdapters();
  adapters.diagnose = async () => ({ checks: [{ id: 'installed', status: 'ready', detail: '9.9' }, { id: 'cwd', status: 'ready' }, { id: 'login', status: 'ready' }] });
  const engine = new Engine(store, { adapters });
  const web = await startServer({ store, engine, port: 0, defaultCwd: app });
  t.after(async () => { await web.close();await engine.shutdown();store.close();await rm(root, { recursive: true, force: true }); });
  const admin = async (route, body) => { const res = await fetch(`${web.origin}/api${route}`, { method: body ? 'POST' : 'GET', headers: { Authorization: `Bearer ${web.adminToken}`, ...(body ? { 'content-type': 'application/json' } : {}) }, ...(body ? { body: JSON.stringify(body) } : {}) });return { status: res.status, data: await res.json() }; };
  return { engine, store, project, admin };
}

test('on a first install started from the app repository, agents are offered through the first project instead of a button that always fails', async t => {
  const w = await world(t);
  const detect = await w.admin('/agents/detect');
  assert.equal(detect.data.needsProject, true);
  const state = await w.admin('/state');
  assert.equal(state.data.defaultCwd, '', 'the app repository is not offered as a work folder');
  const refused = await w.admin('/agents/quick', { provider: 'claude', role: 'actor' });
  assert.equal(refused.status, 409);assert.match(refused.data.error, /첫 프로젝트를 시작할 때/);
  // 쓸 수 있는 폴더를 쓴 뒤에는 단추가 돌아오고, 그 폴더로 만든다.
  await w.engine.createSession({ provider: 'codex', cwd: w.project, mode: 'workspace-write', name: 'first' });
  w.engine.detectCache = null;
  assert.equal((await w.admin('/agents/detect')).data.needsProject, false);
  const made = await w.admin('/agents/quick', { provider: 'claude', role: 'actor' });
  assert.equal(made.status, 201);assert.equal(made.data.cwd, w.project);
});

test('a recent folder that can no longer be used is passed over', async t => {
  const w = await world(t);
  w.store.put('sessions', { id: 'old', cwd: w.project, createdAt: 1 });
  w.store.put('sessions', { id: 'newer', cwd: path.join(w.project, 'removed'), createdAt: 2 });
  assert.equal(w.engine.recentFolder(app), w.project);
});

test('the agent list and the first checklist step say agents are made with the first project', () => {
  const agents = [{ provider: 'claude', label: 'Claude Code', command: 'claude', usable: true, state: 'ready', line: 'ok' }];
  const html = renderDetect(agents, 'actor', { needsProject: true });
  assert.doesNotMatch(html, /data-quick=|data-quick-role/);
  assert.match(html, /data-view="home"/);assert.match(html, /첫 프로젝트/);
  assert.match(renderDetect(agents, 'actor'), /data-quick="claude"/);
  assert.equal(startChecklist({ agents }).items[0].done, true);
  assert.equal(startChecklist({ agents: [{ usable: false }] }).items[0].done, false);
  setLocale('en');
  try { assert.equal(startChecklist({}).items[0].label, 'Check your agents'); } finally { setLocale('ko'); }
});

// 공개 전 검수(2026-11-30): 상세 만들기 창은 모든 역할을 파일 수정 가능으로 보냈고(리뷰는 거절됐다), 화면 문구도 그렇게 적었다. 쓰는 것은 실행뿐이다.
test('the detailed create dialog asks for file editing for the Worker only, and the screen says so', async () => {
  const { sessionDialogMode } = await import('../public/views/render-agents.js');
  assert.deepEqual(['actor', 'reviewer', 'coordinator', 'custom'].map(sessionDialogMode), ['workspace-write', 'read-only', 'read-only', 'read-only']);
  const { sessionMode } = await import('../src/agents/sessions.js');
  for (const role of ['actor', 'reviewer', 'coordinator']) assert.equal(sessionMode({ role, mode: sessionDialogMode(role) }), sessionDialogMode(role), role);
  const { m } = await import('../public/i18n/index.js');
  assert.match(String(m('page.session.accessHint')), /총괄과 리뷰는 읽기 전용/);
});

test('English error messages keep the cause, the file name and the counts', async () => {
  const { m, render } = await import('../public/i18n/index.js');
  for (const key of ['srvcards.round.cannotAsk', 'srvcards.round.badFormat']) assert.match(render(m(key, 'missing field x'), 'en'), /missing field x/, key);
  assert.match(render(m('srvcards.round.truncated', 3), 'en'), /3/);
  for (const key of ['srverrors.archive.hash', 'srverrors.archive.original']) assert.match(render(m(key, 'runs.jsonl'), 'en'), /runs\.jsonl/, key);
  assert.match(render(m('srverrors.archive.rows', 'runs.jsonl', 4, 5), 'en'), /runs\.jsonl.*4.*5/);
});
