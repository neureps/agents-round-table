import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { Timetable } from '../src/hardware/timetable.js';
import { fromEpoch, localRange, localStamp, renderTimetable, timelineModel, toEpoch, windowFor } from '../public/views/render-timetable.js';
import { renderLiveCard } from '../public/views/render-activity.js';
import { capacityLine } from '../public/shared/capacity.js';

// 시간표와 화면의 시각은 보는 사람의 시간대를 쓴다. 저장 값(epoch ms)은 시간대와 무관하다.
// 뉴욕의 2026년 서머타임: 3/8 02:00 → 03:00(23시간짜리 날), 11/1 02:00 → 01:00(25시간짜리 날).
process.env.TZ = 'America/New_York';
const MIN = 60000, H = 3600000, utc = (...a) => Date.UTC(...a);
const view = (now, entries) => ({ now, hardware: [{ resourceId: 'r1', nodeId: 'node-1234567', name: 'RTX', kind: 'gpu', status: 'online', entries }] });
const manual = (startAt, endAt) => ({ type: 'manual', id: 'b1', startAt, endAt, purpose: 'Training', by: 'Mac', phase: 'scheduled', warnings: [] });

test('a form value is read in the local zone and shown back as the same wall clock', () => {
  const at = utc(2026, 9, 16, 18, 30);      // 14:30 EDT
  assert.equal(toEpoch('2026-10-16T14:30'), at);
  assert.equal(fromEpoch(at), '2026-10-16T14:30');
  assert.equal(localStamp(at), '10/16 14:30');
  assert.equal(localRange(at, at + 90 * MIN), '10/16 14:30 – 16:00 EDT');
  assert.equal(toEpoch('2026-12-16T14:30'), utc(2026, 11, 16, 19, 30), 'winter uses the winter offset');
  const html = renderTimetable(view(at, [manual(at, at + H)]), { now: at });
  assert.match(html, /10\/16 14:30 – 15:30 EDT/);
  assert.doesNotMatch(html, /KST/);
});

test('daylight saving: a skipped time is refused, a repeated time is told apart, a range across the change names both zones', () => {
  assert.throws(() => toEpoch('2026-03-08T02:30'), /없는 시각/);
  assert.equal(toEpoch('2026-03-08T01:59'), utc(2026, 2, 8, 6, 59));
  assert.equal(toEpoch('2026-03-08T03:00'), utc(2026, 2, 8, 7, 0));
  assert.equal(localRange(utc(2026, 2, 8, 6, 30), utc(2026, 2, 8, 7, 30)), '03/08 01:30 EST – 03:30 EDT');
  const first = utc(2026, 10, 1, 5, 30), second = utc(2026, 10, 1, 6, 30);      // 01:30 EDT, 01:30 EST
  assert.equal(toEpoch('2026-11-01T01:30'), first);
  assert.equal(toEpoch('2026-11-01T01:30', first + 1), second, 'the later one when the earlier one is before the lower bound');
  assert.equal(toEpoch('2026-11-01T01:30', second + H), first, 'neither is late enough: the server refuses the earlier one as before');
  assert.equal(localRange(first, second), '11/01 01:30 EDT – 01:30 EST');
});

test('today and the week follow local midnights, also on 23 and 25 hour days, and ticks sit at their own times', () => {
  const spring = windowFor('today', utc(2026, 2, 8, 17));
  assert.deepEqual([spring.from, spring.to - spring.from], [utc(2026, 2, 8, 5), 23 * H]);
  const fall = windowFor('today', utc(2026, 10, 1, 17));
  assert.deepEqual([fall.from, fall.to - fall.from], [utc(2026, 10, 1, 4), 25 * H]);
  const week = windowFor('week', utc(2026, 9, 29, 17));
  assert.deepEqual([week.from, week.to], [utc(2026, 9, 29, 4), utc(2026, 10, 5, 5)]);
  const noon = utc(2026, 2, 8, 16);      // 12:00 EDT, 그날 0시에서 11시간 뒤
  assert.ok(Math.abs(timelineModel(view(noon, []), 'today', noon).nowPercent - 11 / 23 * 100) < 1e-9);
  const html = renderTimetable(view(noon, []), { now: noon });
  assert.ok(html.includes(`<span class="tt-tick" data-left="${11 / 23 * 100}">12:00</span>`), html);
  const days = [...renderTimetable(view(week.from, []), { range: 'week', now: week.from }).matchAll(/tt-tick" data-left="[^"]+">([^<]+)</g)].map(x => x[1]);
  assert.deepEqual(days, ['10/29', '10/30', '10/31', '11/01', '11/02', '11/03', '11/04']);
});

test('a booking entered in New York is stored as the same instant and read back unchanged in any zone', () => {
  const startAt = toEpoch('2026-11-01T00:30'), endAt = toEpoch('2026-11-01T03:00');
  assert.deepEqual([startAt, endAt], [utc(2026, 10, 1, 4, 30), utc(2026, 10, 1, 8, 0)]);
  const state = { resources: [{ id: 'r1', shared: true, kind: 'gpu', name: 'RTX', nodeId: 'n', online: true }], reservations: [], blocks: [] };
  const timetable = new Timetable({ change: work => work(state) }, { now: () => startAt - H });
  timetable.create({ resourceId: 'r1', startAt, endAt, purpose: 'train' }, 'Mac');
  const stored = JSON.parse(JSON.stringify(state.blocks[0]));
  assert.deepEqual([stored.startAt, stored.endAt], [startAt, endAt]);
  const shown = zone => execFileSync(process.execPath, ['--input-type=module', '-e',
    `import { localRange } from ${JSON.stringify(new URL('../public/views/render-timetable.js', import.meta.url).href)};process.stdout.write(localRange(${stored.startAt}, ${stored.endAt}));`],
  { env: { ...process.env, TZ: zone }, encoding: 'utf8' });
  assert.equal(shown('America/New_York'), '11/01 00:30 EDT – 03:00 EST');
  assert.equal(shown('Asia/Seoul'), '11/01 13:30 – 17:00 GMT+9');
});

test('the activity list and the capacity reset time use the local zone too', () => {
  const at = utc(2026, 10, 27, 14, 5);      // 09:05 EST
  const html = renderLiveCard({ id: 'p', name: 'app' }, { items: [{ id: 'i', at, kind: 'event', text: 'x' }], now: at });
  assert.match(html, />11\/27 09:05<\/time>/);
  const line = capacityLine({ available: true, at, windows: [{ type: 'seven_day', label: 'week', used: 0.5, resetsAt: at, status: 'allowed', at }] }, at);
  assert.match(line.text, /11\/27 09:05/);
});
