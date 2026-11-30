import test from 'node:test';
import assert from 'node:assert/strict';
import { isNight, nightEnds } from '../src/goals/autopilot/common.js';
import { kstClock } from '../src/goals/quiet/delegate/prompts.js';
import { liveClock } from '../public/views/render-live.js';

// 2026-11-30 공개 전(사용자 지시 「KST 고정을 고치자」): 밤 00–07시는 서버가 도는 컴퓨터의 지역 시간이다. ROUNDTABLE_TZ로 덮어쓴다.
const inZone = (zone, run) => { const before = process.env.ROUNDTABLE_TZ;process.env.ROUNDTABLE_TZ = zone;try { return run(); } finally { process.env.ROUNDTABLE_TZ = before; } };
const at = (...parts) => Date.UTC(...parts);

test('the night window follows the zone of this computer, including a daylight-saving change', () => {
  inZone('America/Los_Angeles', () => {
    assert.equal(isNight(at(2026, 6, 1, 9, 0)), true, '02:00 PDT');
    assert.equal(isNight(at(2026, 6, 1, 18, 0)), false, '11:00 PDT (03:00 in Korea)');
    assert.equal(nightEnds(at(2026, 6, 1, 9, 0)), at(2026, 6, 1, 14, 0), '07:00 PDT');
    assert.equal(nightEnds(at(2026, 2, 8, 9, 30)), at(2026, 2, 8, 14, 0), 'the morning the clocks go forward');
    assert.equal(nightEnds(at(2026, 10, 1, 8, 30)), at(2026, 10, 1, 15, 0), 'the morning the clocks go back');
  });
  inZone('Europe/Berlin', () => { assert.equal(isNight(at(2026, 0, 10, 23, 30)), true, '00:30 CET');assert.equal(isNight(at(2026, 0, 10, 6, 30)), false, '07:30 CET'); });
});

test('in Korea the window and the wording are exactly what they were', () => {
  inZone('Asia/Seoul', () => {
    for (let ms = at(2026, 0, 1); ms < at(2027, 0, 1); ms += 7 * 3600000 + 13 * 60000) {
      const kst = ms + 9 * 3600000;
      assert.equal(isNight(ms), new Date(kst).getUTCHours() < 7);
      assert.equal(nightEnds(ms), Math.floor(kst / 86400000) * 86400000 + 7 * 3600000 - 9 * 3600000);
    }
    assert.match(kstClock(at(2026, 10, 30, 6, 12)).text, /^현재 한국 시각\(KST\): 15:12 \(낮 — /);
    assert.match(kstClock(at(2026, 10, 30, 6, 12), true).text, /^Current Korea time \(KST\): 15:12 \(daytime/);
  });
});

test('elsewhere the Coordinator is told the local time and whether it is night there', () => {
  inZone('America/Los_Angeles', () => {
    const night = kstClock(at(2026, 6, 1, 9, 5));
    assert.equal(night.night, true);assert.match(night.text, /^현재 지역 시각\(UTC-07:00\): 02:05 \(밤 /);
    assert.match(kstClock(at(2026, 6, 1, 18, 5), true).text, /^Current local time \(UTC-07:00\): 11:05 \(daytime/);
  });
});

test('the live conversation clock shows the browser zone', () => {
  const before = process.env.TZ;process.env.TZ = 'America/New_York';
  try { assert.equal(liveClock(at(2026, 0, 10, 12, 0, 5)), '07:00:05'); } finally { if (before === undefined) delete process.env.TZ; else process.env.TZ = before; }
});
