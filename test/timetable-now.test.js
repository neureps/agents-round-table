import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { renderTimetableNow, timetableNow } from '../public/views/render-timetable.js';

// WO-7c: 시간표 맨 위 두 줄("지금 쓸 수 있나", "다음 차례")은 Timetable.view 응답만 읽는 순수 함수다.
// 기대 값은 서울 시간대 기준이다(화면은 보는 사람의 시간대를 쓴다).
process.env.TZ = 'Asia/Seoul';
const HOUR = 3600000, NOW = Date.parse('2026-10-19T10:00:00+09:00');
const agent = (extra = {}) => ({ type: 'agent', id: 'a1', status: 'running', startAt: NOW - HOUR, endAt: NOW + HOUR, taskId: 't1', purpose: '학습', ...extra });
const row = (entries, extra = {}) => ({ resourceId: 'r1', name: 'RTX 3080', status: 'online', entries, ...extra });
const view = (...rows) => ({ now: NOW, hardware: rows });
const hhmm = ms => new Date(ms).toLocaleTimeString('en-GB', { timeZone: 'Asia/Seoul', hour: '2-digit', minute: '2-digit' });

test('free hardware is "usable", with nothing waiting and the next turn being now', () => {
  const m = timetableNow(view(row([])), NOW);
  assert.deepEqual(m.rows.map(r => [r.name, r.state, r.until, r.waiting]), [['RTX 3080', 'free', null, 0]]);
  assert.deepEqual(m.next, { kind: 'free', hardware: 'RTX 3080', at: null });
  const html = renderTimetableNow(m);
  assert.match(html, /지금 쓸 수 있나/);
  assert.match(html, /RTX 3080<\/b> 쓸 수 있음/);
  assert.match(html, /다음 차례/);
  assert.match(html, /바로 예약할 수 있습니다/);
});

test('a running or granted agent reservation and an active manual block make it busy until the latest end; waiting reservations are counted', () => {
  const busy = timetableNow(view(row([agent(), agent({ id: 'a2', status: 'queued', startAt: NOW, endAt: NOW + 2 * HOUR })])), NOW);
  assert.deepEqual(busy.rows.map(r => [r.state, r.until, r.waiting]), [['busy', NOW + HOUR, 1]]);
  assert.deepEqual(busy.next, { kind: 'busy', hardware: 'RTX 3080', at: NOW + HOUR });
  const html = renderTimetableNow(busy);
  assert.match(html, new RegExp(`사용 중 — ${hhmm(NOW + HOUR)}까지`));
  assert.match(html, /대기 1건/);
  assert.match(html, new RegExp(`가장 빠른 빈 시각은 ${hhmm(NOW + HOUR)}입니다`));
  const manual = timetableNow(view(row([{ type: 'manual', id: 'm1', phase: 'active', startAt: NOW - HOUR, endAt: NOW + 3 * HOUR, purpose: '수동' }])), NOW);
  assert.deepEqual(manual.rows.map(r => [r.state, r.until]), [['busy', NOW + 3 * HOUR]]);
  const granted = timetableNow(view(row([agent({ status: 'reserved' })])), NOW);
  assert.equal(granted.rows[0].state, 'busy', 'a granted reservation holds the hardware too');
});

test('hardware that does not answer is never called usable; a future manual block is noted on free hardware only', () => {
  const away = timetableNow(view(row([], { status: 'offline' })), NOW);
  assert.deepEqual(away.rows.map(r => r.state), ['offline']);
  assert.equal(away.next.kind, 'offline');
  assert.match(renderTimetableNow(away), /응답 없음/);
  assert.match(renderTimetableNow(away), /응답하지 않습니다/);
  const later = { type: 'manual', id: 'm2', phase: 'scheduled', startAt: NOW + 5 * HOUR, endAt: NOW + 6 * HOUR, purpose: '나중' };
  const free = timetableNow(view(row([later])), NOW);
  assert.equal(free.rows[0].upcomingAt, NOW + 5 * HOUR);
  assert.match(renderTimetableNow(free), new RegExp(`${hhmm(NOW + 5 * HOUR)}에 예약 있음`));
  const pending = timetableNow(view(row([], { status: 'pending-online' })), NOW);
  assert.equal(pending.rows[0].state, 'offline', 'not yet registered counts as not usable');
});

test('my own goals decide the second line: using, or waiting behind the hardware\'s current end', () => {
  const mine = new Set(['t-mine']);
  const using = timetableNow(view(row([agent({ taskId: 't-mine', endAt: NOW + 2 * HOUR })])), NOW, { mineTaskIds: mine });
  assert.deepEqual(using.next, { kind: 'mine-using', hardware: 'RTX 3080', at: NOW + 2 * HOUR });
  assert.match(renderTimetableNow(using), /내 에이전트가 RTX 3080을\(를\) 쓰는 중입니다\. 예상 종료/);
  const waiting = timetableNow(view(row([agent({ taskId: 'someone-else', endAt: NOW + HOUR }),
    agent({ id: 'a2', status: 'queued', taskId: 't-mine', endAt: NOW + 2 * HOUR })])), NOW, { mineTaskIds: mine });
  assert.deepEqual(waiting.next, { kind: 'mine-waiting', hardware: 'RTX 3080', at: NOW + HOUR });
  assert.match(renderTimetableNow(waiting), new RegExp(`내 예약은 앞 사용이 끝나는 ${hhmm(NOW + HOUR)} 이후에 차례가 옵니다`));
  const others = timetableNow(view(row([agent({ taskId: 'someone-else' })])), NOW, { mineTaskIds: mine });
  assert.equal(others.next.kind, 'busy', 'someone else\'s reservation is not mine');
});

test('my reservation waiting on hardware that is free or silent does not claim a time it cannot know (7c follow-up a)', () => {
  const mine = new Set(['t-mine']), queued = agent({ id: 'q1', status: 'queued', taskId: 't-mine' });
  const granting = timetableNow(view(row([queued])), NOW, { mineTaskIds: mine });
  assert.deepEqual(granting.next, { kind: 'mine-granting', hardware: 'RTX 3080', at: null });
  const text = renderTimetableNow(granting);
  assert.match(text, /내 예약이 허가를 기다리는 중입니다\(RTX 3080\)/);
  assert.equal(/앞 사용이 끝나는|가장 빠른 빈 시각/.test(text), false);
  const silent = timetableNow(view(row([queued], { status: 'offline' })), NOW, { mineTaskIds: mine });
  assert.deepEqual(silent.next, { kind: 'mine-offline', hardware: 'RTX 3080', at: null });
  assert.match(renderTimetableNow(silent), /하드웨어가 응답하지 않습니다\(RTX 3080\)\. 돌아오면 내 예약에 허가를 합니다/);
  assert.equal(/앞 사용이 끝나는/.test(renderTimetableNow(silent)), false);
  const behind = timetableNow(view(row([agent({ taskId: 'other' }), queued])), NOW, { mineTaskIds: mine });
  assert.equal(behind.next.kind, 'mine-waiting', 'with a current user the time is known');
});

test('several hardware items are listed in the first line; the second line prefers a free one', () => {
  const m = timetableNow(view(row([agent()], { resourceId: 'r1', name: 'GPU A' }), row([], { resourceId: 'r2', name: 'GPU B' })), NOW);
  assert.deepEqual(m.rows.map(r => [r.name, r.state]), [['GPU A', 'busy'], ['GPU B', 'free']]);
  assert.deepEqual(m.next, { kind: 'free', hardware: 'GPU B', at: null });
  assert.equal((renderTimetableNow(m).match(/tt-now-item/g) || []).length, 3, 'two hardware items and the next-turn item');
});

test('no shared hardware: one line and a button to the devices screen instead of two lines', () => {
  const m = timetableNow({ now: NOW, hardware: [] }, NOW);
  assert.equal(m.empty, true);
  const html = renderTimetableNow(m);
  assert.match(html, /공유 하드웨어가 없습니다\. 시간표를 쓰지 않습니다\./);
  assert.match(html, /data-view="devices"/);
  assert.equal(/지금 쓸 수 있나|다음 차례/.test(html), false);
  assert.equal(timetableNow(null, NOW).empty, true);
  assert.equal(renderTimetableNow(null), '');
});

test('names are escaped and no inline style is produced', () => {
  const html = renderTimetableNow(timetableNow(view(row([], { name: '<img src=x onerror=alert(1)>' })), NOW));
  assert.equal(/<img/.test(html), false);
  assert.equal(/\sstyle\s*=/.test(html), false);
});

test('the screen shows the two lines first and folds the rest, keeping every control in the page', async () => {
  const page = await readFile(new URL('../public/index.html', import.meta.url), 'utf8');
  const section = page.slice(page.indexOf('id="view-timetable"'), page.indexOf('id="view-devices"'));
  assert.ok(section.indexOf('id="timetable-now"') > 0 && section.indexOf('id="timetable-now"') < section.indexOf('id="timetable-detail"'),
    'the two lines come before the fold');
  const fold = section.slice(section.indexOf('<details id="timetable-detail"'),
    section.indexOf('</details>', section.indexOf('<details id="timetable-detail"')));
  for (const id of ['timetable-notice', 'block-form-card', 'block-form', 'timetable-body']) assert.ok(fold.includes(`id="${id}"`), `${id} is inside the fold`);
  assert.equal(/<details id="timetable-detail"[^>]* open/.test(section), false, 'folded by default');
  for (const id of ['advanced-timetable', 'timetable-settings', 'timetable-settings-form', 'timetable-role']) assert.ok(section.includes(`id="${id}"`),
    `${id} still exists`);
  const controller = await readFile(new URL('../public/views/timetable.js', import.meta.url), 'utf8');
  assert.match(controller, /\$\('#timetable-now'\)\.innerHTML=renderTimetableNow\(timetableNow\(view,view\.now,\{mineTaskIds:open\}\)\);/);
});

test('a time that is not today carries its date, in both lines (minor d)', () => {
  const tomorrow = NOW + 20 * HOUR, md = ms => new Date(ms).toLocaleDateString('en-GB',
    { timeZone: 'Asia/Seoul', day: '2-digit', month: '2-digit' }).split('/').reverse().join('/');
  const busy = timetableNow(view(row([agent({ endAt: tomorrow })])), NOW);
  const html = renderTimetableNow(busy);
  assert.match(html, new RegExp(`사용 중 — ${md(tomorrow)} ${hhmm(tomorrow)}까지`), 'the first line');
  assert.match(html, new RegExp(`가장 빠른 빈 시각은 ${md(tomorrow)} ${hhmm(tomorrow)}입니다`), 'the second line');
  const today = renderTimetableNow(timetableNow(view(row([agent({ endAt: NOW + HOUR })])), NOW));
  assert.equal(new RegExp(`\\d\\d/\\d\\d ${hhmm(NOW + HOUR)}`).test(today), false, 'a time today has no date');
  const later = { type: 'manual', id: 'm9', phase: 'scheduled', startAt: NOW + 30 * HOUR, endAt: NOW + 31 * HOUR, purpose: 'x' };
  assert.match(renderTimetableNow(timetableNow(view(row([later])), NOW)), new RegExp(`${md(NOW + 30 * HOUR)} ${hhmm(NOW + 30 * HOUR)}에 예약 있음`));
});

test('my reservation that starts later says when, instead of "waiting for a grant" (minor e)', () => {
  const mine = new Set(['t-mine']), future = agent({ id: 'q9', status: 'queued', taskId: 't-mine', startAt: NOW + 3 * HOUR, endAt: NOW + 4 * HOUR });
  const m = timetableNow(view(row([future])), NOW, { mineTaskIds: mine });
  assert.deepEqual(m.next, { kind: 'mine-scheduled', hardware: 'RTX 3080', at: NOW + 3 * HOUR });
  assert.match(renderTimetableNow(m), new RegExp(`내 예약은 ${hhmm(NOW + 3 * HOUR)}에 시작 예정입니다\\(RTX 3080\\)`));
  const due = timetableNow(view(row([agent({ id: 'q8', status: 'queued', taskId: 't-mine', startAt: NOW - HOUR })])), NOW, { mineTaskIds: mine });
  assert.equal(due.next.kind, 'mine-granting', 'a reservation whose time has come waits for the grant');
  const silent = timetableNow(view(row([future], { status: 'offline' })), NOW, { mineTaskIds: mine });
  assert.equal(silent.next.kind, 'mine-offline');
});

test('the goal detail hides the empty reservation card for a goal whose plan step was skipped (minor b)', async () => {
  const run = await readFile(new URL('../public/views/run.js', import.meta.url), 'utf8');
  assert.match(run, /r\.requiresReservation&&!r\.reservationSkipped\?`<section class="card">`/);
});
