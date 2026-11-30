import test from 'node:test';
import assert from 'node:assert/strict';
import { terminal } from '../src/goals/states.js';
import { ENDED, isEnded } from '../public/shared/run-status.js';
import { hereDecisionCount, countsAsHereDecision } from '../public/shared/decision-count.js';
import { banner } from '../public/views/render-home-view.js';
import { renderIdeStatusbar, renderIdeExplorer } from '../public/views/render-ide-shell.js';
import { workSummary, homeCards, freshSplit } from '../public/views/work-summary.js';
import { workStatusStrip } from '../public/views/work-status-strip.js';
import { Store } from '../src/core/store.js';
import { Engine } from '../src/engine.js';

// 홈·프로젝트 화면의 상태 표시: 끝난 목표 집합과 결정 대기 숫자는 한 곳의 계산을 쓴다.
test('the client list of ended goal states is the server terminal set (skipped and stopped_hard are ended, not "live")', () => {
  assert.deepEqual([...ENDED].sort(), [...terminal].sort());
  assert.equal(isEnded('skipped'), true);assert.equal(isEnded('stopped_hard'), true);assert.equal(isEnded('awaiting_user'), false);
});
const T = 1_000_000;
const run = (id, status, createdAt, extra = {}) => ({ id, version: 1, projectId: 'p', status, goal: `목표 ${id}`, createdAt, criteria: [], sessionId: extra.sessionId ?? 's-now', ...extra });
const base = (extra = {}) => ({ runs: [run('old', 'skipped', T + 1, { sessionId: 's-old' }), run('new', 'completed', T + 5)],
  sessions: [{ id: 's-old', state: 'disconnected', interface: 'cli' }, { id: 's-now', state: 'idle', interface: 'cli' }, { id: 's-lead', state: 'idle', interface: 'cli' }], deliveries: [], decisions: [], ...extra });
const project = (extra = {}) => ({ id: 'p', name: 'P', createdAt: T, roles: { leadSessionId: 's-lead', workerSessionId: 's-now', reviewerSessionId: 's-now' }, intake: { status: 'confirmed', lead: { sessionId: 's-old' } }, ...extra });
test('a skipped goal older than the latest one is not shown as the current state, and a kept disconnected session of a past goal does not mark the agents as down', () => {
  const state = base(), s = workSummary(project(), state);
  assert.equal(s.latest.id, 'new', 'the latest goal, not the skipped one');
  assert.doesNotMatch(s.stage + s.current, /건너뜀|skipped/);
  assert.doesNotMatch(s.freshness, /연결 끊김/, 'the old session is not one of the current roles');
  const cards = homeCards({ ...state, projects: [project()] });
  assert.doesNotMatch(cards.work.map(w => w.html).join(''), /연결 끊김|skipped|건너뜀/);
  const down = workSummary(project(), { ...state, sessions: state.sessions.map(x => x.id === 's-lead' ? { ...x, state: 'disconnected' } : x) });
  assert.match(down.freshness, /연결 끊김/, 'a disconnected current role is still reported');
});
test('only a skipped latest goal shows as skipped; an older skipped goal never beats a newer completed one', () => {
  const s = workSummary(project(), { ...base(), runs: [run('only', 'skipped', T + 1)] });
  assert.equal(s.latest.id, 'only');
  const strip = workStatusStrip({ state: { ...base(), projects: [project()] }, view: 'project', selectedProject: 'p', decisions: [], deliveries: [], receivedAt: null, now: T });
  assert.doesNotMatch(JSON.stringify(strip), /skipped|건너뜀/);
});
const items = [{ id: 'a', here: true }, { id: 'b', here: true, info: true }, { id: 'c', here: true, quietLock: true }, { id: 'd', here: false }, { id: 'e', here: true }];
test('the pending-decision number is one calculation: info items, quiet-locked items and items that are not for this device are not counted, in the home banner and the status line alike', () => {
  assert.equal(hereDecisionCount(items), 2);assert.equal(countsAsHereDecision(items[2]), false);assert.equal(hereDecisionCount(undefined), 0);
  assert.match(banner(hereDecisionCount(items)), /결정 대기 2건/);
  const bar = renderIdeStatusbar({ runs: [], deliveries: [], projects: [] }, { decisions: items });
  assert.match(bar, /결정 대기 2건/);
});
test('the number matches the server decision box counts.here for the same items', async t => {
  const store = new Store(), engine = new Engine(store);t.after(async () => { await engine.shutdown(); store.close(); });
  const list = engine.decisions({ actor: undefined });
  assert.equal(hereDecisionCount(list.items), list.counts.here, 'empty or not, the client count equals the server count');
});
test('home work card: a new "status received" time alone does not change the card body, so the screen only swaps that text and keeps the buttons', () => {
  const st = { ...base(), projects: [project()] };
  const a = homeCards({ ...st, receivedAt: Date.UTC(2026, 10, 24, 5, 0, 0) }).work[0].html, b = homeCards({ ...st, receivedAt: Date.UTC(2026, 10, 24, 5, 1, 7) }).work[0].html;
  assert.notEqual(a, b, 'the time text differs');
  assert.equal(freshSplit(a).stable, freshSplit(b).stable, 'everything else is identical');
  assert.notEqual(freshSplit(a).fresh, freshSplit(b).fresh);
  const c = homeCards({ ...st, receivedAt: Date.UTC(2026, 10, 24, 5, 1, 7), runs: st.runs.map(r => ({ ...r, goal: '다른 목표' })) }).work[0].html;
  assert.notEqual(freshSplit(b).stable, freshSplit(c).stable, 'a real change still redraws');
  assert.match(a, /data-open-project-chat/, 'the card has its chat button');
});
test('home: every project gets a chat shortcut above the decision cards, however many decisions there are', () => {
  const many = Array.from({ length: 8 }, (_, i) => ({ id: `d${i}`, projectId: 'p', kind: 'approval', here: true, options: [{ id: 'x' }], summary: `결정 ${i}` }));
  const cards = homeCards({ ...base(), projects: [project()], decisions: many });
  assert.equal(cards.todo.length >= 8, true);
  assert.match(cards.chat[0].html, /data-open-project-chat="p"/);
});
test('sessions that are only "disconnected" because the server was just restarted are shown as pending, not as broken; a real disconnect still is', async () => {
  const { recoveredSession } = await import('../src/agents/restart-policy.js');
  const rec = recoveredSession({ id: 's-lead', state: 'idle', provider: 'claude' }, { id: () => 'i2' });
  assert.equal(rec.state, 'disconnected');assert.equal(rec.restartRecovered, true);
  const state = { ...base(), sessions: [{ ...rec, id: 's-lead' }, { id: 's-now', state: 'idle' }, { id: 's-old', state: 'disconnected' }] };
  assert.doesNotMatch(workSummary(project(), state).freshness, /연결 끊김/, 'pending after restart is not "down"');
  const real = { ...state, sessions: state.sessions.map(s => s.id === 's-lead' ? { id: 's-lead', state: 'disconnected' } : s) };
  assert.match(workSummary(project(), real).freshness, /연결 끊김/, 'a real disconnect (no restart flag) is reported');
  const bar = renderIdeExplorer({ projects: [project()], runs: [], sessions: [{ ...rec, id: 'a' }, { ...rec, id: 'b' }] }, { decisions: [] });
  assert.match(bar, /재시작 뒤 대기 중 2대 \(쓸 때 자동 연결\)/);assert.doesNotMatch(bar, /0대 가용/);
});
test('the home summary response (stateOverview) keeps every session field the client status checks read, so home cards agree with /api/state', async () => {
  const { sessionSummary, stateOverview } = await import('../src/web/state-summary.js');
  const { SESSION_FIELDS_READ, sessionDown, sessionPending } = await import('../public/shared/run-status.js');
  const full = { id: 'a', name: 'n', provider: 'claude', state: 'disconnected', restartRecovered: true, role: 'coordinator' };
  const kept = sessionSummary(full);
  for (const key of SESSION_FIELDS_READ) assert.ok(key in kept, `${key} survives the summary`);
  assert.equal(sessionDown(kept), false);assert.equal(sessionPending(kept), true);
  assert.equal(sessionDown(sessionSummary({ ...full, restartRecovered: undefined })), true, 'a real disconnect still shows');
  // 홈 카드 문구도 요약 응답 경로로 만든다.
  const state = base(), overview = stateOverview({ runs: state.runs, projects: [project()], sessions: [{ ...full, id: 's-lead' }, { id: 's-now', state: 'idle', provider: 'claude' }], archivedSessions: [], deliveries: [], decisionSnapshot: null });
  assert.doesNotMatch(workSummary(overview.projects[0], { ...overview, runs: state.runs, sessions: overview.sessions, deliveries: [], decisions: [] }).freshness, /연결 끊김/);
});
test('the new-version marker: the summary response carries a server build marker and the client compares the first one it saw with the current one', async () => {
  const { stateOverview } = await import('../src/web/state-summary.js');
  const { newVersionAvailable } = await import('../public/shared/run-status.js');
  const a = stateOverview({ runs: [], projects: [], sessions: [], archivedSessions: [], deliveries: [], decisionSnapshot: null });
  assert.ok(a.serverBuild > 0);
  assert.equal(newVersionAvailable(a.serverBuild, a.serverBuild), false, 'same server: no banner');
  assert.equal(newVersionAvailable(a.serverBuild, a.serverBuild + 5000), true, 'after a deploy the marker differs');
  assert.equal(newVersionAvailable(null, 5), false, 'nothing seen yet');
});
