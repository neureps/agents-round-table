import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, realpath } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Store } from '../src/core/store.js';
import { Engine } from '../src/engine.js';
import { Timetable } from '../src/hardware/timetable.js';
import { banner, colorOf, homeStage, makeQuickSubmitter, readyLine, recentFinished, renderChecklist, renderHomeTimetable, renderRecent, renderRunCards,
  startChecklist } from '../public/views/render-home-view.js';

const root = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'public');
// 시간표 기대 값은 서울 시간대 기준이다(화면은 보는 사람의 시간대를 쓴다).
process.env.TZ = 'Asia/Seoul';
const run = (id, status, extra = {}) => ({ id, status, projectId: 'p1', sessionId: 's1', goal: `목표 ${id}\n둘째 줄`, createdAt: 1,
  limits: { durationMs: 3600000 }, ...extra });
const projects = [{ id: 'p1', name: '결제 앱' }, { id: 'p2', name: '문서' }];
const sessions = [{ id: 's1', name: 'Codex · app', state: 'idle' }];

test('empty state 1: no agents shows the three-line start checklist and nothing else (no empty grid, no "none" sentence)', () => {
  assert.equal(homeStage({ sessions: [], runs: [] }), 'no-agents');
  const list = startChecklist({ sessions: [], runs: [], devices: null }), html = renderChecklist(list);
  assert.equal(list.mode, 'full');
  assert.deepEqual([...html.matchAll(/data-home-action="(\w+)"/g)].map(m => m[1]), ['sessions', 'create', 'devices']);
  assert.match(html, /에이전트 확인/);      // 2026-11-30 README 1단계와 같은 뜻(여기서 만들지 않고 확인한다)
  assert.match(html, /첫 프로젝트 시작/);
  assert.match(html, /다른 기기 연결\(선택\)/);
  assert.doesNotMatch(html, /없습니다/);
  assert.equal(renderHomeTimetable(null, {}), '', 'no timetable at all draws nothing');
});

test('the checklist ticks finished lines, then shrinks to one link when only the optional device step is left, then disappears', () => {
  const one = startChecklist({ sessions, runs: [], devices: null });
  assert.deepEqual(one.items.map(i => i.done), [true, false, false]);
  const html = renderChecklist(one);
  assert.match(html, /class="done"><span class="check"/);
  assert.doesNotMatch(html, /data-home-action="sessions"/, 'a finished line has no button');
  const link = startChecklist({ sessions, runs: [run('a', 'completed')], devices: null });
  assert.equal(link.mode, 'link');
  const text = renderChecklist(link);
  assert.match(text, /data-home-action="devices"/);
  assert.doesNotMatch(text, /home-start/, 'the card is gone, only a line remains');
  const done = startChecklist({ sessions, runs: [run('a', 'completed')], devices: { host: { devices: [{}] } } });
  assert.deepEqual([done.mode, renderChecklist(done)], ['none', '']);
  assert.equal(startChecklist({ sessions, runs: [run('a', 'completed')], devices: { client: { phase: 'joined' } } }).mode, 'none');
});

test('empty state 2: agents but nothing running offers recent finished projects (one per project, at most 3) and a readiness line', () => {
  assert.equal(homeStage({ sessions, runs: [run('a', 'completed')] }), 'idle');
  const runs = [run('a', 'completed', { createdAt: 1, projectId: 'p1' }), run('b', 'completed', { createdAt: 5, projectId: 'p1' }),
    run('c', 'cancelled', { createdAt: 3, projectId: 'p2' }), run('d', 'completed', { createdAt: 2, projectId: null }),
    run('e', 'completed', { createdAt: 0, projectId: 'p9' }), run('f', 'completed', { createdAt: 6 }), run('g', 'completed', { createdAt: 7 })];
  const items = recentFinished({ runs, projects, runInfo: { b: { news: '로그인 문구를 고쳤습니다' } } });
  assert.deepEqual(items.map(i => i.name), ['결제 앱', '문서', '미분류'], 'newer goals of the same project do not take the other slots');
  assert.equal(items[0].result, '목표 g', 'without news the goal first line is the result');
  assert.equal(recentFinished({ runs, projects, runInfo: { g: { news: '로그인 문구를 고쳤습니다' } } })[0].result, '로그인 문구를 고쳤습니다');
  const html = renderRecent(items);
  assert.equal([...html.matchAll(/data-home-continue="/g)].length, 3);
  assert.match(html, /data-home-continue="">이어서 하기/, 'a project-less goal continues without a project id');
  assert.equal(renderRecent([]), '');
  assert.equal(readyLine({ sessions: [{ state: 'idle' }, { state: 'disconnected' }], devices: { host: { devices: [{}, {}] } } }), '에이전트 1 준비됨 · 기기 2 연결됨');
  assert.equal(readyLine({ sessions, devices: { client: { phase: 'joined' } } }), '에이전트 1 준비됨 · 기기 1 연결됨');
});

test('empty state 3: a timetable without reservations today is one line, not a grid', () => {
  const view = { now: Date.UTC(2026, 9, 17, 3), hardware: [{ resourceId: 'r', name: 'RTX', nodeId: 'abcdef123456', entries: [] }] };
  const html = renderHomeTimetable(view, { runs: [], projects: [] });
  assert.match(html, /오늘 예약 없음/);
  assert.doesNotMatch(html, /tt-timeline|ht-row/);
  assert.match(html, /data-view="timetable">넓게 보기/, 'it still opens the wide timetable');
  const later = view.now + 3 * 86400000;
  const entries = [{ id: 'e', type: 'agent', phase: 'queued', startAt: later, endAt: later + 3600000 }];
  const tomorrow = { ...view, hardware: [{ ...view.hardware[0], entries }] };
  assert.match(renderHomeTimetable(tomorrow, { runs: [], projects: [] }), /오늘 예약 없음/, 'a reservation on another day does not make a grid');
});

test('progress state: one card per open goal with name, phase, agent, elapsed / limit and the last news; banner only with decisions', () => {
  const runs = [run('a', 'waiting_result', { createdAt: 2 }), run('z', 'completed'),
    run('b', 'limit_reached', { createdAt: 3, projectId: 'p2', limits: { durationMs: 1800000 } })];
  assert.equal(homeStage({ sessions, runs }), 'active');
  const html = renderRunCards({ runs, projects, sessions, runInfo: { a: { elapsedMs: 754000, news: '검증을 기다리는 중\n둘째 줄' }, b: { elapsedMs: 10000, news: '' } } });
  assert.equal([...html.matchAll(/data-run="/g)].length, 2, 'finished goals have no card');
  assert.ok(html.indexOf('data-run="b"') < html.indexOf('data-run="a"'), 'newest first');
  assert.match(html, /결제 앱/);
  assert.match(html, /목표 a/);
  assert.doesNotMatch(html, /둘째 줄<\/span><span class="hr-meta"/, 'only the first line of the goal');
  assert.match(html, /Codex · app · 경과 12분 \/ 상한 60분/);
  assert.match(html, /경과 1분 미만 \/ 상한 30분/);
  assert.match(html, /<span class="hr-news">검증을 기다리는 중<\/span>/, 'the news is one line');
  assert.match(html, /class="status-badge tone-/, 'the status badge replaces the old phase name');
  assert.equal(banner(0), '');
  assert.match(banner(2), /data-open-decisions>결정 대기 2건/);
  assert.equal(colorOf(projects, 'p2'), '1');
  assert.equal(colorOf(projects, null), 'x');
  assert.equal(colorOf(Array.from({ length: 10 }, (_, i) => ({ id: `q${i}` })), 'q9'), '1', 'eight colours wrap around');
});

test('the integrated timetable colours bars by project, labels rows with the device and shows the current-time line', () => {
  const now = Date.UTC(2026, 9, 17, 3);      // 12:00 KST
  const entry = (id, taskId, start) => ({ id, taskId, type: 'agent', phase: 'in_use', startAt: start, endAt: start + 3600000, mode: 'honor', flags: [] });
  const entries = [entry('x', 'a', now - 1800000), entry('y', 'b', now + 3600000)];
  const view = { now, hardware: [{ resourceId: 'r', name: 'RTX 3080', nodeId: 'node-abcdef1234', entries }] };
  const runs = [run('a', 'working', { projectId: 'p1' }), run('b', 'working', { projectId: 'p2' })];
  const html = renderHomeTimetable(view, { runs, projects, nodeNames: { 'node-abcdef1234': '작업실 PC' }, now });
  assert.match(html, /tt-segment[^"]* p0"/);
  assert.match(html, /tt-segment[^"]* p1"/);
  assert.match(html, /ht-legend p0">결제 앱/);
  assert.match(html, /ht-legend p1">문서/);
  assert.match(html, /RTX 3080<span class="hint">작업실 PC/);
  assert.match(html, /class="tt-now"/);
  assert.match(renderHomeTimetable(view, { runs, projects, now }), /기기 node-abc/, 'without a name the short device id is shown');
});

test('quick start: a double click makes one request, the same input reuses its request id, a changed input gets a new one', async () => {
  const posted = [];
  let n = 0, release;
  const gate = new Promise(resolve => { release = resolve; });
  const done = { started: true, project: { id: 'p' }, run: { id: 'r' } };
  const submitter = makeQuickSubmitter({ newId: () => `id${++n}`, post: async body => { posted.push(body); await gate; return done; } });
  const body = { text: '문장', provider: 'codex', completion: 'confirm', minutes: 60 };
  const first = submitter.submit(body), second = submitter.submit(body);
  assert.equal(first, second, 'the second click joins the first request');
  release();
  await first;
  assert.equal(posted.length, 1);
  assert.equal(posted[0].requestId, 'id1');
  assert.notEqual(submitter.requestId, 'id1', 'after success the next input starts a new request id');
  let counter = 0;
  const failing = makeQuickSubmitter({ newId: () => `f${++counter}`, post: async request => { posted.push(request); throw new Error('network'); } });
  await assert.rejects(failing.submit(body));
  await assert.rejects(failing.submit(body));
  await assert.rejects(failing.submit({ ...body, text: '다른 문장' }));
  const registered = async request => {
    posted.push(request);
    return { started: false, run: { id: 'r' } };
  };
  const unstarted = makeQuickSubmitter({ newId: () => `u${++counter}`, post: registered });
  await unstarted.submit(body);
  await unstarted.submit(body);
  assert.deepEqual(posted.slice(-2).map(p => p.requestId), ['u3', 'u3'], 'a registered but unstarted goal keeps its request id');
  const ids = posted.slice(1, 4).map(p => p.requestId);
  assert.deepEqual(ids, ['f1', 'f1', 'f2'], 'a retry of the same input keeps its id, a different input does not');
});

test('tabs: Home, Projects, Participating devices, Agents, Advanced settings; no timetable tab; Home is the first screen; goals links still work', async () => {
  const html = await readFile(path.join(root, 'index.html'), 'utf8');
  const nav = html.slice(html.indexOf('<nav aria-label="주 메뉴"'), html.indexOf('</nav>'));
  assert.deepEqual([...nav.matchAll(/data-view="(\w+)"/g)].map(m => m[1]), ['home', 'goals', 'devices', 'sessions', 'settings']);
  assert.deepEqual([...nav.matchAll(/<span[^>]*>([^<]+)<\/span>/g)].map(m => m[1]), ['홈', '프로젝트', '참여 기기', '에이전트', '고급 설정']);
  assert.doesNotMatch(nav, /data-tier|<details|data-view="timetable"/, 'the five tabs are never hidden by the mode and advanced settings is a tab, not a fold');
  assert.match(nav, /class="nav active" aria-current="page" data-view="home"/, 'Home is the active tab at start and marked as the current page');
  assert.match(html, /<section id="view-home" class="view">/);
  assert.match(html, /<section id="view-goals" class="view" hidden>/, 'the first screen is Home, not the project list');
  assert.match(html, /<section id="view-timetable" class="view" hidden>/, 'the wide timetable stays reachable');
  assert.match(html, /<button data-view="home" class="quiet" data-i18n="page\.timetable\.home">← 홈<\/button>/, 'and has a way back');
  assert.match(html, /id="view-settings"[\s\S]*id="program-exit"/, 'program exit lives in the advanced-settings tab');
  const ui = await readFile(path.join(root, 'ui.js'), 'utf8'), core = await readFile(path.join(root, 'core.js'), 'utf8');
  assert.match(ui, /currentView: 'home'/);
  assert.match(core, /timetable:'home'/, 'the wide timetable keeps Home highlighted');
  assert.match(core, /if\(name==='home'\)renderHome\(\)/, 'switching to Home draws it');
  const app = await readFile(path.join(root, 'app.js'), 'utf8');
  assert.match(app, /if\(el\.dataset\.view\)\{[\s\S]*view\(el\.dataset\.view\)/, 'data-view links (goals included) are unchanged');
  assert.match(app, /nav'\)&&el\.dataset\.view==='goals'/, 'the Projects tab still returns to the project list');
});

test('server: runInfo gives elapsed time without paused time and a masked one-line news; it keeps open goals and only the latest finished ones', async t => {
  const cwd = await realpath(await mkdtemp(path.join(os.tmpdir(), 'roundtable-home-')));
  let clock = 1_000_000;
  const store = new Store(), engine = new Engine(store, { now: () => clock });
  t.after(async () => { await engine.shutdown(); store.close(); });
  const make = async () => {
    const session = await engine.createSession({ provider: 'codex', cwd, mode: 'read-only' });
    return engine.createRun({ sessionId: session.id, decisionFlow: false, goal: 'g', criteria: [{ label: 'p', type: 'file', path: 'p.txt' }] });
  };
  const open = await make();
  const stored = store.get('runs', open.id);
  Object.assign(stored, { startedAt: 1_000_000, pausedMs: 120000, reason: 'Authorization: Bearer abc.def.ghi\n둘째 줄 ' + 'x'.repeat(300) });
  store.put('runs', stored);
  clock = 1_000_000 + 600000;
  let info = engine.runInfo()[open.id];
  assert.equal(info.elapsedMs, 480000, 'ten minutes minus two paused minutes');
  assert.doesNotMatch(info.news, /abc\.def/, 'secrets are masked');
  assert.doesNotMatch(info.news, /\n/);
  assert.ok(info.news.length <= 120);
  stored.pausedAt = clock - 60000;
  store.put('runs', stored);
  assert.equal(engine.runInfo()[open.id].elapsedMs, 420000, 'an open pause stops the clock');
  for (let i = 0; i < 12; i++) {
    const done = await make();
    const copy = store.get('runs', done.id);
    Object.assign(copy, { status: 'completed', createdAt: i });
    store.put('runs', copy);
  }
  const all = engine.runInfo();
  assert.equal(Object.keys(all).length, 11, 'the open goal plus the ten latest finished ones');
  const limited = store.get('runs', open.id);
  Object.assign(limited, { status: 'limit_reached', pausedAt: undefined, startedAt: 1_000_000, pausedMs: 0 });
  store.put('runs', limited);
  store.event('run.limit', { runId: open.id }, 1_000_000 + 300000);
  clock = 1_000_000 + 3_600_000;
  assert.equal(engine.runInfo()[open.id].elapsedMs, 300000, 'a goal that reached its limit stops counting at that moment');
  assert.ok(all[open.id]);
});

test('server: reservation entries carry the goal id so the home timetable can colour by project', () => {
  const snapshot = { resources: [{ id: 'r', nodeId: 'n', localId: 'g', kind: 'gpu', name: 'RTX', shared: true, online: true, details: {} }], blocks: [],
    reservations: [{ id: 'x', resourceId: 'r', nodeId: 'n', taskId: 'run-1', status: 'reserved', startAt: 10, durationMs: 1000,
      request: { purpose: '학습' }, mode: 'honor' }] };
  const view = Timetable.view(snapshot, 5);
  assert.equal(view.hardware[0].entries[0].taskId, 'run-1');
});

test('phone layout: the home timetable has one column and 6-hour ticks inside the single narrow-screen block', async () => {
  const css = await readFile(path.join(root, 'style.css'), 'utf8'), narrow = css.indexOf('@media (max-width:720px){');
  assert.ok(css.indexOf('.home-tt .ht-row{grid-template-columns:200px') < narrow, 'desktop row: name column then bar');
  const block = css.slice(narrow);
  assert.match(block, /\.home-tt \.ht-row\{grid-template-columns:1fr/, 'phone: the name sits above the bar, the bar gets the full width');
  assert.match(block, /\.home-tt \.tt-timeline \.tt-axis,\.home-tt \.tt-timeline \.tt-lane\{min-width:0\}/, 'no horizontal scroll for the home timeline');
  assert.match(block, /\.home-tt \.tt-tick:nth-child\(even\)\{display:none\}/, 'ticks every 6 hours');
  assert.equal(css.split('@media (max-width:720px)').length, 2, 'one narrow-screen block');
  assert.match(block, /#breadcrumb\{[^}]*text-overflow:ellipsis/);
  assert.match(block, /\.crumb-root\{display:none\}/);
  assert.match(block, /\.live #connection-status\{position:absolute/, 'the connection text stays for screen readers only');
});

test('elapsed time on the cards grows by the time since the state arrived, only while the goal clock runs', () => {
  const runs = [run('a', 'waiting_result', { createdAt: 3, startedAt: 1 }), run('b', 'paused', { createdAt: 2, startedAt: 1, pausedAt: 5 }),
    run('c', 'limit_reached', { createdAt: 1, startedAt: 1 })];
  const runInfo = { a: { elapsedMs: 600000, news: '' }, b: { elapsedMs: 600000, news: '' }, c: { elapsedMs: 600000, news: '' } };
  const at = 1_000_000, html = renderRunCards({ runs, projects, sessions, runInfo, receivedAt: at, now: at + 5 * 60000 });
  const meta = id => html.split(`data-run="${id}"`)[1].match(/경과 (\d+)분/)[1];
  assert.deepEqual([meta('a'), meta('b'), meta('c')], ['15', '10', '10'], 'running +5 minutes, paused and limit-reached unchanged');
  assert.match(renderRunCards({ runs: [runs[0]], projects, sessions, runInfo }), /경과 10분/, 'without a receive time nothing is added');
  assert.match(renderRunCards({ runs: [runs[0]], projects, sessions, runInfo, receivedAt: at, now: at - 1000 }), /경과 10분/, 'never negative');
});

test('the timetable legend names bars of other devices and manual blocks instead of "unassigned"', () => {
  const now = Date.UTC(2026, 9, 17, 3);
  const entry = (id, taskId, start) => ({ id, taskId, type: taskId === null ? 'manual' : 'agent', phase: 'in_use', startAt: start,
    endAt: start + 3600000, flags: [] });
  const entries = [entry('x', 'a', now - 1800000), entry('y', 'remote-run', now + 3600000), entry('z', null, now + 7200000), entry('w', 'u', now + 9000000)];
  const view = { now, hardware: [{ resourceId: 'r', name: 'RTX', nodeId: 'node-abcdef1234', entries }] };
  const runs2 = [run('a', 'working'), run('u', 'working', { projectId: null })];
  const html = renderHomeTimetable(view, { runs: runs2, projects, now });
  const legend = [...html.matchAll(/class="ht-legend p(\w)">([^<]+)</g)].map(m => m[2]);
  assert.deepEqual(legend.sort(), ['결제 앱', '다른 기기', '미분류', '수동 예약'].sort(), 'each kind has its own name; a local goal without project is still "미분류"');
});

test('the current tab is marked with aria-current and Home is only drawn while it is the current tab', async () => {
  const core = await readFile(path.join(root, 'core.js'), 'utf8'), home = await readFile(path.join(root, 'views', 'home.js'), 'utf8');
  assert.match(core, /setAttribute\('aria-current','page'\)/);
  assert.match(core, /removeAttribute\('aria-current'\)/);
  assert.match(home, /ui\.currentView !== 'home'\) return;/, 'renderHome does nothing on other tabs');
  assert.match(home, /\['home', 'devices'\]\.includes\(ui\.currentView\)/, 'the participant count is only read on Home or Devices');
  assert.match(home, /setInterval\(\(\) => \{[\s\S]*renderHome\(\);[\s\S]*\}, 60000\)/, 'Home redraws every minute so the elapsed time moves');
  assert.match(core, /ui\.stateAt=Date\.now\(\)/, 'the receive time is remembered');
});
