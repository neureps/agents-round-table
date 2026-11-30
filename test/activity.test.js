import test from 'node:test';
import assert from 'node:assert/strict';
import { Store } from '../src/core/store.js';
import { Engine } from '../src/engine.js';
import { id } from '../src/core/util.js';
import { mergeActivity, renderActivityPage, renderLiveCard, sinceOf } from '../public/views/render-activity.js';
import { renderIntakeCard } from '../public/views/render-intake.js';
import { renderGrantsCard } from '../public/views/render-grants.js';
import { nowLine } from '../public/views/render-status.js';
import { renderRunCards } from '../public/views/render-home-view.js';
import { PUBLIC_ACTOR } from '../src/core/actor.js';

// 활동 페이지: 서버 목록(전달·이벤트), 「지금」 한 줄(홈 카드와 같은 함수), 화면 조각.
const T0 = 1_792_551_600_000;
async function world(t) {
  const store = new Store(), engine = new Engine(store, { now: () => T0 });
  t.after(async () => { await engine.shutdown(); store.close(); });
  const project = engine.startIntakeSetup({ requirement: '사진 앨범 앱의 업로드 오류를 고쳐 주세요.' });
  const session = (name, role, extra = {}) => {
    const s = { id: id(), name, provider: 'codex', role, mode: role === 'reviewer' ? 'read-only' : 'workspace-write', state: 'idle', transport: 'managed',
      interface: 'cli',
      cwd: '/tmp/x', instance: 'i', model: 'gpt-6-luna', effort: 'medium', createdAt: T0, createdFor: project.id, ...extra };
    store.put('sessions', s);
    return s;
  };
  const lead = session('labproj 1', 'coordinator', { mode: 'read-only' }), worker = session('labproj 4', 'actor'), reviewer = session('labproj 3',
    'reviewer');
  const run = { id: id(), projectId: project.id, goal: '업로드 오류 재현', status: 'monitoring', startedAt: T0 - 600000, createdAt: T0 - 600000, sessionId: lead.id,
    workerId: worker.id, reviewerId: reviewer.id, cwd: '/tmp/x', criteria: [], iteration: 1, messages: 1, limits: { durationMs: 3600000, iterations: 9,
      messages: 99 },
    nudge: { enabled: false }, version: 1, reason: '' };
  store.put('runs', run);
  const delivery = (extra = {}) => {
    const d = { id: id(), runId: run.id, projectId: project.id, sessionId: worker.id, kind: 'work', status: 'succeeded', version: 1, createdAt: T0 - 300000,
      finishedAt: T0 - 240000,
      body: '요청', result: '업로드가 413으로 실패합니다. token=abc123secret 으로 접속했습니다.\n둘째 줄', ...extra };
    store.put('deliveries', d);
    return d;
  };
  return { store, engine, project, lead, worker, reviewer, run, delivery };
}

test('a coordinator request is progress and not a human decision alert',async t=>{
  const w=await world(t);w.store.event('run.decision_requested',{runId:w.run.id},T0);
  const row=w.engine.projectActivity(w.project.id).items.find(x=>x.text.includes('총괄 판단 요청'));
  assert.ok(row);assert.notEqual(row.kind,'problem');assert.doesNotMatch(row.text,/사람의 결정/);
});

test('the activity list has requests, replies, decisions, automatic steps and session events newest first, masked, and the public list has no reply text',
  async t => {
  const w = await world(t);
  w.delivery();
  w.delivery({ status: 'uncertain', createdAt: T0 - 100000, finishedAt: T0 - 90000, result: null, reason: '결과를 알 수 없습니다' });
  w.store.event('project.auto_step', { projectId: w.project.id, step: 'submit-round', by: 'auto' }, T0 - 400000);
  w.store.event('project.decision', { projectId: w.project.id, kind: 'intakegoal', label: '이 목표 시작', by: 'public' }, T0 - 350000);
  w.store.event('session.created', { sessionId: w.worker.id }, T0 - 500000);
  w.store.event('session.reused', { projectId: w.project.id, runId: w.run.id, sessionId: w.reviewer.id, role: '리뷰' }, T0 - 450000);
  w.store.event('run.created', { runId: w.run.id }, T0 - 600000);
  w.store.event('project.auto_step', { projectId: 'other-project', step: 'fill:2', by: 'auto' }, T0 - 10000);      // 다른 프로젝트의 것
  const local = w.engine.projectActivity(w.project.id), texts = local.items.map(i => i.text);
  assert.deepEqual(local.items.map(i => i.at), [...local.items.map(i => i.at)].sort((a, b) => b - a), 'newest first');
  assert.ok(texts.some(x => /^요청 보냄 · 작업 · labproj 4/.test(x)));
  assert.ok(texts.some(x => /^회신 도착 · 작업 · 성공 · 업로드가 413으로 실패합니다\. token=\[redacted\]/.test(x)), 'one-line summary, masked');
  assert.ok(texts.some(x => /^회신 도착 · 작업 · 결과 불확실 · 결과를 알 수 없습니다/.test(x)));
  assert.ok(texts.includes('자동 진행 · 질문 답을 보냄'));
  assert.ok(texts.includes('결정 · 이 목표 시작 (public)'));
  assert.ok(texts.includes('에이전트 다시 씀 · labproj 3 (리뷰)'));
  assert.ok(texts.includes('세션 만듦 · labproj 4'));
  assert.ok(texts.includes('목표 시작 · 업로드 오류 재현'));
  assert.equal(texts.some(x => x.includes('fill') || x.includes('2개 질문')), false, 'another project\'s events are not here');
  const reply = local.items.find(i => i.detail);
  assert.ok(reply.detail.includes('둘째 줄') && !reply.detail.includes('abc123secret'), 'local replies carry the masked full text');
  const publicList = w.engine.projectActivity(w.project.id, { actor: PUBLIC_ACTOR });
  assert.equal(publicList.items.some(i => i.detail !== undefined), false, 'the public list has no reply text');
  assert.equal(JSON.stringify(publicList).includes('/tmp/x'), false);
  assert.throws(() => w.engine.projectActivity('missing'), error => error.status === 404);
});

test('archived session names preserve project activity without expanding public data or other project events', async t => {
  const w = await world(t), delivery = w.delivery();
  w.store.event('session.created', { sessionId: w.worker.id }, T0 - 500000);
  const archive = (session, overrides = {}) => w.store.put('meta', { id: `session-history:${session.id}`, kind: 'session-history',
    session: { ...session, ...overrides }, removedAt: T0 });
  archive(w.worker, { name: '옛 이름' });
  let items = w.engine.projectActivity(w.project.id).items;
  assert.ok(items.some(item => item.text === '요청 보냄 · 작업 · labproj 4'), 'active entry wins over an archived ID');
  w.store.purge('sessions', w.worker.id);
  const other = { id: id(), name: '다른 프로젝트 기록', createdFor: 'other-project' };
  archive(other); w.store.event('session.created', { sessionId: other.id }, T0 - 400000);
  const publicItems = w.engine.projectActivity(w.project.id, { actor: PUBLIC_ACTOR }).items;
  assert.ok(publicItems.some(item => item.text === '세션 만듦 · 옛 이름'));
  assert.ok(publicItems.some(item => item.id === `d:${delivery.id}:q` && item.text.endsWith('옛 이름')));
  assert.equal(publicItems.some(item => item.text.includes(other.name) || 'detail' in item), false);
  assert.equal(JSON.stringify(publicItems).includes('abc123secret'), false);
});

test('the "now" line says who is working on which goal and for how long, and the home card uses the same function', async t => {
  const w = await world(t);
  const running = w.delivery({ status: 'running', createdAt: T0 - 7 * 60000, finishedAt: undefined, result: null });
  const ctx = { sessions: w.store.all('sessions'), deliveries: w.store.all('deliveries'), project: w.store.get('projects', w.project.id), now: T0 };
  const line = nowLine(w.run, ctx);
  assert.equal(line.text, '지금: 실행 labproj 4가 「업로드 오류 재현」 작업 중 · 7분');
  assert.equal(line.tone, 'run');
  w.store.put('deliveries', { ...running, status: 'succeeded', finishedAt: T0 });
  const idle = nowLine(w.run, { ...ctx, deliveries: w.store.all('deliveries') });
  assert.match(idle.text, /^지금: 「업로드 오류 재현」 — /);
  assert.equal(nowLine(null, { project: { autopilot: { stopped: { reason: '예산에 닿음' } } } }).text, '자동 진행이 멈춰 있습니다 · 예산에 닿음');
  assert.equal(nowLine(null, {}).text, '지금 진행 중인 목표가 없습니다');
  w.store.put('deliveries', { ...running, sessionId: w.reviewer.id });
  assert.match(nowLine(w.run, { ...ctx, deliveries: w.store.all('deliveries') }).text, /^지금: 리뷰 labproj 3가/);
  const card = renderRunCards({ runs: [w.run], projects: [ctx.project], sessions: ctx.sessions, deliveries: w.store.all('deliveries'), receivedAt: T0,
    now: T0 });
  assert.match(card, /<span class="hr-now">지금: 리뷰 labproj 3가 「업로드 오류 재현」 작업 중/);
});

test('the activity page shows the now line first, marks new rows, folds the reply text, escapes everything and survives a missing project', async t => {
  const w = await world(t);
  const items = [{ id: 'e:2', at: T0, kind: 'auto', text: '자동 진행 · <b>질문</b>' }, { id: 'd:1:r', at: T0 - 60000, kind: 'reply', text: '회신 도착',
    detail: '전문 <i>x</i>' },
    { id: 'e:1', at: T0 - 120000, kind: 'problem', text: '문제' }];
  const html = renderActivityPage(w.store.get('projects', w.project.id), { runs: w.store.all('runs'), sessions: w.store.all('sessions'),
    deliveries: w.store.all('deliveries'),
    items, fresh: new Set(['e:2']), now: T0 });
  assert.ok(html.indexOf('activity-now') < html.indexOf('activity-list'), 'the now card is first');
  assert.match(html, /<li class="activity-row run is-new" data-activity-id="e:2">/);
  assert.match(html, /<li class="activity-row run" data-activity-id="d:1:r">/);
  assert.match(html, /<details class="advanced-fold"><summary>회신 도착<\/summary><pre class="prewrap">전문 &lt;i&gt;x&lt;\/i&gt;<\/pre>/);
  assert.equal(html.includes('<b>질문'), false);
  assert.match(html, /data-open-project=/);
  assert.match(renderActivityPage(null, {}), /프로젝트를 찾을 수 없습니다/);
  assert.match(renderActivityPage(w.store.get('projects', w.project.id), { items: [], failed: true }), /아직 기록이 없습니다[\s\S]*|새 항목을 읽지 못했습니다/);
});

test('the list can be read incrementally (since), merges without duplicates, and only this project\'s own sessions and events are in it', async t => {
  const w = await world(t);
  w.delivery();
  w.store.event('project.auto_step', { projectId: w.project.id, step: 'submit-round', by: 'auto' }, T0 - 5000);
  const other = w.engine.createProject({ name: 'Other' });
  w.store.event('session.created', { sessionId: w.worker.id }, T0 - 4000);
  w.store.event('session.created', { sessionId: 'shared-session' }, T0 - 3000);      // 다른 프로젝트가 만든 세션
  w.store.put('sessions', { id: 'shared-session', name: 'shared', createdFor: other.id, provider: 'codex', role: 'actor', state: 'idle', createdAt: T0 });
  const all = w.engine.projectActivity(w.project.id).items;
  assert.ok(all.some(i => /세션 만듦 · labproj 4/.test(i.text)));
  assert.equal(all.some(i => /shared/.test(i.text)), false, 'a session made for another project is not mixed in');
  const newer = w.engine.projectActivity(w.project.id, { since: T0 - 4500 }).items;
  assert.deepEqual(newer.map(i => i.at).every(at => at > T0 - 4500), true, 'only newer items');
  assert.ok(newer.length < all.length);
  const merged = mergeActivity(all.slice(1), all.slice(0, 3));
  assert.deepEqual(merged.map(i => i.id), all.map(i => i.id).slice(0, merged.length), 'the same items once, newest first');
  assert.equal(sinceOf([]), 0);
  assert.equal(sinceOf([{ at: 10000 }, { at: 5000 }]), 8000);
  assert.equal(mergeActivity([], Array.from({ length: 10 }, (_, i) => ({ id: `x${i}`, at: i })), 5).length, 5, 'at most the limit');
});

test('the project screen cards: the live card shows the now line and the last five rows escaped, the spec and access cards are folded with a one-line ' +
  'summary and keep their open state', async t => {
  const w = await world(t);
  const hostile = { ...w.run, goal: '<img src=x onerror=1> 목표' };
  w.store.put('runs', hostile);
  const items = Array.from({ length: 8 }, (_, i) => ({ id: `e:${i}`, at: T0 - i * 1000, kind: 'auto', text: `행 ${i}` }));
  const live = renderLiveCard(w.store.get('projects', w.project.id), { runs: w.store.all('runs'), sessions: w.store.all('sessions'), deliveries: [], items,
    now: T0 });
  assert.equal(live.includes('<img'), false, 'the goal title is escaped in the now line');
  assert.match(live, /data-open-activity="[^"]+">현황 전체 보기<\/button>/);
  assert.equal((live.match(/activity-row/g) || []).length, 5, 'the last five rows');
  const project = { id: 'p1', intake: { status: 'confirmed', round: 2, questions: [], requirement: 'r', spec: {}, sources: {}, firstGoals: [],
    goalChoices: [], lead: { provider: 'claude', model: 'opus' } } };
  const closed = renderIntakeCard(project);
  assert.match(closed, /<details class="card-fold" data-adv="card-spec"><summary><span class="fold-title"><h2>요구사항 · 사양<\/h2>/);
  assert.match(closed, /<span class="hint">사양 확정 · 회차 2 · 남은 질문 0 · 미결 0 · 총괄 claude\/opus<\/span>/);
  assert.match(renderIntakeCard(project, { open: true }), /data-adv="card-spec" open>/);
  const grants = [{ id: 'g1', kind: 'ssh', value: 'lab', status: 'granted', source: 'manual', decidedAt: 1, decidedBy: 'local' },
    { id: 'g2', kind: 'network', value: 'all', status: 'granted', source: 'coupled:ssh', decidedAt: 1, decidedBy: 'local' }, { id: 'g3', kind: 'ssh',
      value: 'x', status: 'proposed', source: 'goal-user' }];
  const access = renderGrantsCard(grants, { safe: { enabled: true, groups: [], extra: [] } });
  assert.match(access, /<details class="card-fold" data-adv="card-access"><summary><span class="fold-title"><h2>허용된 접근<\/h2>/);
  assert.match(access, /<span class="hint">ssh 1 · 네트워크 1 · 자동 허용 켜짐 · 허용 여부 대기 1건<\/span>/);
  assert.match(renderGrantsCard(grants, { open: true }), /data-adv="card-access" open>/);
});

// 결함 65: 「남은 일 확인」 이유 코드가 사용자가 읽는 글에 그대로 나오지 않는다(활동 기록, 멈춤 이유).
test('65: every next-goals reason code reads as plain words in the activity list and in the stop reason', async t => {
  const { NEXT_GOALS_TEXT, nextGoalsText } = await import('../src/goals/autopilot/common.js');
  const w = await world(t);
  const codes = [...Object.keys(NEXT_GOALS_TEXT), '3', 'something-new'];
  codes.forEach((code, i) => w.store.event('project.auto_step', { projectId: w.project.id, step: `next-goals:${code}`, by: 'auto' }, T0 - 1000 * (i + 1)));
  const texts = w.engine.projectActivity(w.project.id).items.map(i => i.text).filter(x => x.startsWith('자동 진행'));
  assert.equal(texts.length, codes.length);
  for (const text of texts) assert.doesNotMatch(text, /next-goals|wait-|:|empty|repeat/, text);
  assert.ok(texts.includes('자동 진행 · 보낸 대화의 처리를 기다림'));assert.ok(texts.includes('자동 진행 · 다음 목표 3개를 받음'));
  for (const code of codes) assert.doesNotMatch(nextGoalsText(code), /next-goals|wait-|[a-z]:/);
});
