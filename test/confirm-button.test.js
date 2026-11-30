import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { armButton, disarmButton, cancelConfirm, CONFIRM_MS } from '../public/lib/confirm-button.js';

const fake = (text = '항상 허용', width) => {
  const attributes = {};
  return { attributes, textContent: text, dataset: {}, getBoundingClientRect: width === undefined ? undefined : () => ({ width, left: 0, bottom: 0 }),
    setAttribute: (k, v) => { attributes[k] = v; }, getAttribute: k => attributes[k] ?? null, removeAttribute: k => { delete attributes[k]; } };
};
const timers = () => { const list = new Map();let n = 0;return { list, setTimer: (fn, ms) => { list.set(++n, { fn, ms });return n; }, clearTimer: id => list.delete(id) }; };

// 사용자 피드백(2026-11-29): 첫 번째 누름 뒤에는 「확인」이 보이고 설명은 아래에 보인다. 버튼의 원래 글자·크기는 그대로다(결함 89).
test('arming shows 「확인」 (with the action name when it fits) and keeps the explanation apart; cancelling restores everything', () => {
  const button = fake();let cancelled = 0;const clock = timers();
  armButton(button, '누르면 실행합니다', { action: '허용', onCancel: () => cancelled++, ...clock });
  assert.deepEqual([button.textContent, button.dataset.armed, button.dataset.armedLabel, button.dataset.armedNote, button.attributes['aria-label'], button.attributes['aria-description']],
    ['항상 허용', '1', '확인: 허용', '누르면 실행합니다', '확인: 허용 — 항상 허용', '누르면 실행합니다']);
  assert.deepEqual([...clock.list.values()].map(t => t.ms), [CONFIRM_MS], 'one waiting time for every button');
  [...clock.list.values()][0].fn();
  assert.equal(cancelled, 1, 'time out tells the caller');
  assert.deepEqual([button.dataset.armed, button.dataset.armedLabel, button.dataset.armedNote, button.attributes['aria-label'], button.attributes['aria-description']], ['', undefined, undefined, undefined, undefined]);
});
test('a narrow button shows only 「확인」, an existing aria-label comes back, and only one button waits at a time', () => {
  const narrow = fake('삭제', 40), other = fake('중지', 200);narrow.attributes['aria-label'] = '목표 삭제';let first = 0;const clock = timers();
  armButton(narrow, 'a', { action: '삭제', danger: true, onCancel: () => first++, ...clock });
  assert.equal(narrow.dataset.armedLabel, '확인');assert.equal(narrow.dataset.armedDanger, '1');
  armButton(other, 'b', { action: '중지', ...clock });
  assert.deepEqual([first, narrow.dataset.armed, narrow.attributes['aria-label'], other.dataset.armedLabel, clock.list.size], [1, '', '목표 삭제', '확인: 중지', 1]);
  assert.equal(cancelConfirm(), true);assert.equal(cancelConfirm(), false);assert.equal(other.dataset.armed, '');
});
test('a re-drawn button takes over the remaining time without counting as a cancel', () => {
  const before = fake(), after = fake();let cancelled = 0;const clock = timers(), until = Date.now() + 2000;
  armButton(before, 'a', { until, onCancel: () => cancelled++, ...clock });
  armButton(after, 'a', { until, onCancel: () => cancelled++, ...clock });
  const [only] = [...clock.list.values()];
  assert.equal(cancelled, 0);assert.equal(before.dataset.armed, '');assert.ok(only.ms <= 2000 && only.ms > 1000);assert.equal(clock.list.size, 1);
  disarmButton(after);assert.equal(clock.list.size, 0);
});
test('every two-click button goes through the one helper, names its action, and no screen keeps its own waiting time', () => {
  const css = readFileSync(new URL('../public/style.css', import.meta.url), 'utf8');
  assert.match(css, /button\[data-armed="1"\]::before\{content:attr\(data-armed-label\);position:absolute/);
  assert.doesNotMatch(css.match(/button\[data-armed="1"\]\{[^}]*\}/)[0], /(?<!-)(padding|margin|width|border|font)[\w-]*:/);
  const views = new URL('../public/views/', import.meta.url), actions = {};
  for (const file of readdirSync(views, { recursive: true }).filter(f => f.endsWith('.js'))) {
    const code = readFileSync(new URL(file, views), 'utf8');
    assert.doesNotMatch(code, /dataset\.armed\s*=\s*'1'/, file);
    if (!/\barmButton\(/.test(code)) continue;
    assert.doesNotMatch(code, /\b6000\b|const CONFIRM_MS/, file);
    actions[file] = [...new Set([...code.matchAll(/common\.confirm\.(\w+)/g)].map(m => m[1]))].sort();
    if (file !== 'project/decisions.js') assert.ok(actions[file].length, `${file} names its action`);
  }
  assert.deepEqual(actions, { 'access-offer.js': ['allow'], 'chat-cancel-confirm.js': ['cancelOrder'], 'drop-candidate.js': ['drop'], 'grants.js': ['revoke'], 'intake-page.js': ['finish'], 'project-delete.js': ['delete', 'stop', 'stopDelete'], 'project/decisions.js': [], 'quiet-topbar.js': ['turnOn'], 'stop-confirm.js': ['stop'], 'terminal.js': ['takeBack'] });
  for (const lang of ['ko', 'en']) for (const dir of readdirSync(new URL(`../public/i18n/${lang}/`, import.meta.url)))
    assert.doesNotMatch(readFileSync(new URL(`../public/i18n/${lang}/${dir}`, import.meta.url), 'utf8').replace(/^.*'srvdevices\.join\.reconnectAll'.*$/m, ''), /한 번 더 누르면|[Pp]ress again to|[Cc]lick again to/, `${lang}/${dir}`);
});

test('widening access sends only after a click on a button that visibly says 「확인」', () => {
  const code = readFileSync(new URL('../public/views/access-offer.js', import.meta.url), 'utf8');
  assert.match(code, /armed\?\.key !== key \|\| button\.dataset\.armed !== '1'/);
});
