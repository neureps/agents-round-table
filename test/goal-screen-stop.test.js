import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

// 2026-11-30 운영: 목표 화면의 「목표 중지」가 화면에 보이던 목표가 아닌 다른 목표를 종료했고(누른 순간의 선택을 따라갔다), 한 번 누름으로 바로 실행됐다.
function stubs() {
  const posted = [], toasts = [];
  globalThis.window = { addEventListener() {}, location: { hash: '', pathname: '/', search: '' } };
  globalThis.document = { addEventListener() {}, querySelector: () => null, getElementById: () => null, createElement: () => ({ classList: { add() {} }, setAttribute() {}, append() {}, style: {} }) };
  globalThis.location = window.location;
  globalThis.sessionStorage = globalThis.localStorage = { getItem: () => null, setItem() {}, removeItem() {} };
  globalThis.fetch = async (url, options) => { if (options.method === 'POST') posted.push(url);return { ok: true, status: 200, headers: { get: () => null }, json: async () => ({}) }; };
  return { posted, toasts };
}
const button = dataset => ({ dataset, disabled: false, textContent: '목표 중지', classList: { contains: () => false }, style: { setProperty() {} }, setAttribute() {}, removeAttribute() {}, getAttribute: () => null, querySelector: () => null, contains: () => false });

test('the goal screen buttons act on the goal they were drawn for, and stopping needs a second press', async () => {
  const w = stubs();
  (await import('../public/i18n/index.js')).setLocale('ko');      // 화면 언어는 시험 기기의 로케일에 기대지 않는다
  const { goalClicks } = await import('../public/views/goal-actions.js');
  const { ui } = await import('../public/ui.js');
  ui.selectedRun = 'other-goal';ui.state = { runs: [{ id: 'shown', goal: '디자인 적용' }, { id: 'other-goal', goal: '섞임' }], deliveries: [] };
  const stop = button({ runAction: 'stop', runId: 'shown' });
  await goalClicks.handle(stop);
  assert.deepEqual(w.posted, [], 'the first press only arms the button');assert.equal(stop.dataset.armed, '1');assert.match(stop.dataset.armedNote, /「디자인 적용」.*되돌릴 수 없/);
  await goalClicks.handle(stop).catch(() => {});
  assert.deepEqual(w.posted, ['/api/runs/shown/stop']);
  w.posted.length = 0;
  await goalClicks.handle(button({ runAction: 'pause', runId: 'shown' })).catch(() => {});
  assert.deepEqual(w.posted, ['/api/runs/shown/pause'], 'pause needs one press');
  w.posted.length = 0;
  await goalClicks.handle(button({ runAction: 'stop', runId: 'other-goal' }));
  assert.deepEqual(w.posted, [], 'arming one goal does not confirm another');
});

test('every button of the goal screen carries the goal it belongs to', () => {
  const source = readFileSync(new URL('../public/views/run.js', import.meta.url), 'utf8');
  for (const found of source.matchAll(/data-(run-action|delegation|manual)=[^>]*>/g)) assert.match(found[0], /data-run-id=/, found[0].slice(0, 120));
});
