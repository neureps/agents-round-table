import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { bellView, nextFocus, parseDecisionHash, renderDecisionCard } from '../public/views/render-decisions.js';
import { renderSheetPush } from '../public/views/render-push.js';

import { goalsSummary } from '../public/views/render-home.js';
import { projectViewSource } from './helpers/project-source.js';

const read = name => readFile(new URL(`../public/${name}`, import.meta.url), 'utf8');

test('the bell badge: hidden at 0, the exact number up to 99, 99+ above, and a spoken name that always says the count', () => {
  assert.deepEqual(bellView(0), { text: '', hidden: true, label: '결정 0건' });
  assert.deepEqual(bellView(1), { text: '1', hidden: false, label: '결정 1건' });
  assert.deepEqual(bellView(99), { text: '99', hidden: false, label: '결정 99건' });
  assert.deepEqual(bellView(100), { text: '99+', hidden: false, label: '결정 100건' });
  for (const odd of [undefined, null, NaN, -3, 'x']) assert.deepEqual(bellView(odd), { text: '', hidden: true, label: '결정 0건' }, String(odd));
  assert.equal(bellView(7.9).text, '7');
});

test('a push link (#decision=<id>) is read only when it has exactly that shape', () => {
  assert.equal(parseDecisionHash('#decision=0123456789abcdef'), '0123456789abcdef');
  for (const bad of ['', '#', '#decisions', '#decision=', '#bootstrap=abc', '#decision=a b', '#decision=<script>', '#decision=0123456789abcde',
    '#decision=0123456789abcdef0', '#decision=0123456789ABCDEF', '#decision=confirm:abc:v1:i0', `#decision=${'a'.repeat(201)}`, null, undefined]) {
    assert.equal(parseDecisionHash(bad), null, String(bad));
  }
});

test('the sheet line offers the push toggle on the external address, the tab-notification toggle on the local one, and says why when neither works', () => {
  const status = { available: true, canSubscribe: true, count: 0, publicKey: 'k', error: null };
  const env = { supported: true, secure: true, ios: false, standalone: false, permission: 'default', subscribed: false };
  assert.match(renderSheetPush(status, env), /id="push-on"[^>]*>이 기기에서 알림 받기</);
  assert.match(renderSheetPush({ ...status, count: 1 }, { ...env, subscribed: true }), /알림을 받는 중입니다[\s\S]*id="push-off"/);
  assert.match(renderSheetPush({ ...status, canSubscribe: false }, env), /id="enable-notifications"[^>]*>탭 알림 켜기</, 'the old top button lives here now');
  assert.match(renderSheetPush({ ...status, canSubscribe: false }, { ...env, permission: 'granted' }), /탭 알림 사용 중/);
  assert.doesNotMatch(renderSheetPush({ ...status, canSubscribe: false }, { ...env, permission: 'granted' }), /<button/);
  assert.match(renderSheetPush({ ...status, canSubscribe: false }, { ...env, permission: 'denied' }), /막고 있습니다/);
  assert.match(renderSheetPush(status, { ...env, ios: true }), /홈 화면에 추가/, 'the iOS guide');
  assert.doesNotMatch(renderSheetPush(status, { ...env, ios: true }), /<button/);
  assert.match(renderSheetPush({ available: false, error: 'permission', errorText: '파일·폴더 권한을 확인하세요(0600/0700).' }, env), /푸시 알림을 쓸 수 없습니다: 파일·폴더 권한/);
  assert.match(renderSheetPush({ available: false, error: 'permission', errorText: 'x' }, env), /id="enable-notifications"/, 'tab notifications do not depend on push');
  assert.match(renderSheetPush({ available: false, count: 0, error: null }, env), /id="enable-notifications"/, 'a server without push still offers tab notifications');
  assert.equal(renderSheetPush({ available: false, count: 0, error: null }, { ...env, tabNotifications: false }), '', 'nothing to offer where the browser has no notifications');
  assert.doesNotMatch(renderSheetPush({ ...status, error: null, available: true, count: '<b>x' }, { ...env, subscribed: true }), /<b>/, 'text is escaped');
});

test('index.html: the bell replaces the top notification button, and the decision list lives only inside the sheet', async () => {
  const html = await read('index.html');
  assert.match(html, /<button id="decision-bell"[^>]*aria-haspopup="dialog"[^>]*aria-expanded="false"[^>]*aria-controls="decision-sheet"[^>]*aria-label="결정 0건"/);
  assert.match(html, /<svg[^>]*aria-hidden="true"/, 'an inline icon, no external image');
  assert.equal(html.includes('결정 알림 켜기'), false, 'the old top button text is gone');
  assert.equal((html.match(/id="decision-alerts"/g) || []).length, 1);
  const sheet = html.slice(html.indexOf('id="decision-sheet"'), html.indexOf('</section></div>', html.indexOf('id="decision-sheet"')));
  assert.match(sheet, /role="dialog"[\s\S]*aria-modal="true"/);
  for (const id of ['sheet-title', 'sheet-close', 'sheet-push', 'decision-alerts', 'sheet-empty']) assert.ok(sheet.includes(`id="${id}"`), id);
  assert.match(sheet, /data-sheet-close/, 'the backdrop and the close button both close it');
  const outsideMain = html.indexOf('id="decision-sheet"') > html.indexOf('</main>');
  assert.ok(outsideMain, 'the sheet is outside main, so main (and the sidebar) can be made inert while it is open');
  assert.match(html, /id="decision-sheet"[^>]*hidden/, 'closed at the start');
  assert.match(sheet, /지금 결정할 일이 없습니다\./);
});

test('style.css: a bottom sheet of 85% height inside the one mobile block, a 70vh dropdown outside it, a 44px bell and a red badge', async () => {
  const css = await read('style.css');
  const mobileStart = css.indexOf('@media (max-width:720px){'), mobile = css.slice(mobileStart);
  assert.equal((css.match(/@media \(max-width:720px\)/g) || []).length, 1, 'still one 720px block');
  assert.match(mobile, /\.sheet-panel\{[^}]*height:85dvh[^}]*max-height:85dvh/);
  assert.match(mobile, /\.sheet-panel\{[^}]*bottom:0/);
  const before = css.slice(0, mobileStart);
  assert.match(before, /\.sheet-panel\{[^}]*max-height:70vh[^}]*overflow-y:auto/, 'the desktop panel scrolls inside');
  assert.ok(before.lastIndexOf('.sheet-panel{') < mobileStart, 'the desktop rule comes first so the mobile block can override it');
  assert.match(css, /\.bell\{[^}]*width:44px;height:44px/);
  assert.match(css, /\.bell-badge\{[^}]*background:#d92d20/);
  assert.match(css, /body\.sheet-open\{overflow:hidden\}/);
});

test('the home goals card opens the sheet through its own "decisions waiting" link and the line points to the bell', () => {
  const run = status => ({ id: status, status, criteria: [], createdAt: 1, goal: 'g', reason: '', limits: {}, iteration: 0 });
  const waiting = goalsSummary([run('awaiting_user'), run('ready')], [{ id: 'p' }], 0, 3);
  assert.equal(waiting.waiting, 3);
  assert.match(waiting.line, /결정 대기 3건\. 상단 종 버튼에서 결정을 먼저 확인하세요\./);
  assert.doesNotMatch(goalsSummary([run('ready')], [{ id: 'p' }], 0, 0).line, /종 버튼/);
});

test('every push notification link goes through one sanitized place in the service worker', async () => {
  const worker = await read('sw.js');
  assert.match(worker, /\/\^\[0-9a-f\]\{16\}\$\/\.test\(data\.focus\)/, 'only the 16-hex token becomes part of the address');
  assert.match(worker, /\/#decision=\$\{encodeURIComponent\(focus\)\}/);
  assert.match(worker, /url\.startsWith\('\/'\)/, 'an address that does not start with / is ignored');
});

test('a decision card keeps its open-goal button and has no stray controls outside the sheet markup', () => {
  const html = renderDecisionCard({ id: 'x', kind: 'limit', runId: 'r', title: 't', who: 'w', detail: 'd', here: true, options: [{ id: 'extend', label: '한도 늘리고 계속', text: 'none' }] });
  assert.match(html, /data-decision-card="x"/);
  assert.match(html, /data-run="r"/);
  assert.match(html, /data-decision-option="extend"/);
});

test('the notification toast: bottom 16px above the safe area, two lines at most, tappable for decisions, never shown while the sheet is open', async () => {
  const css = await read('style.css'), api = await read('shared/api.js'), project = await projectViewSource();
  assert.match(css, /#toast\{[^}]*bottom:16px[^}]*-webkit-line-clamp:2/s);
  assert.match(css, /#toast\{left:max\(12px,env\(safe-area-inset-left\)\)[^}]*bottom:calc\(16px \+ env\(safe-area-inset-bottom\)\)/);
  assert.match(css, /\.view\{padding:20px[^}]*calc\(88px \+ env\(safe-area-inset-bottom\)\)/, 'space is reserved so the toast never covers the last buttons');
  assert.match(api, /ui\.toastTimer=setTimeout\(\(\)=>\{el\.hidden=true;\},error\?10000:4000\)/, 'four seconds');
  assert.match(api, /export function toast\(message, error=false, action=null\)/);
  assert.match(project, /if\(!sheetOpen\(\)\)toast\(decisionLine\(item\),false,\(\)=>openSheet\(item\.id\)\)/);
});

test('Tab cycles inside the sheet: last to first, Shift+Tab first to last, an outside focus is brought in, nothing focusable is a dead end', () => {
  const items = ['close', 'toggle', 'card1', 'card2'];
  assert.equal(nextFocus(items, 'card2', false), 'close', 'Tab at the end wraps to the start');
  assert.equal(nextFocus(items, 'close', true), 'card2', 'Shift+Tab at the start wraps to the end');
  assert.equal(nextFocus(items, 'toggle', false), undefined, 'in the middle the browser moves on by itself');
  assert.equal(nextFocus(items, 'toggle', true), undefined);
  assert.equal(nextFocus(items, 'address-bar', false), 'close', 'a focus outside the sheet comes back in at the start');
  assert.equal(nextFocus(items, 'address-bar', true), 'card2', 'and at the end for Shift+Tab');
  assert.equal(nextFocus([], 'x', false), null, 'with nothing to focus Tab goes nowhere');
  assert.equal(nextFocus(['only'], 'only', false), 'only');
  assert.equal(nextFocus(['only'], 'only', true), 'only');
});

test('a setup decision shows the setup form and only the cancel choice (no chips for provider or folder), and the other kinds are drawn as before', () => {
  const item = { id: 'intake:p1:setup', kind: 'intakesetup', projectId: 'p1', title: '분류', who: '총괄', detail: '분류 모델을 개선하자', here: true,
    setup: { local: true, folders: ['/w/a'], names: { '/w/a': 'a' } },
    options: [{ id: 'setup', label: '시작', text: 'none' }, { id: 'cancel', label: '취소(프로젝트 지우기)', text: 'none', confirm: true }] };
  const html = renderDecisionCard(item, { catalog: {} });
  assert.match(html, /새 프로젝트 · 총괄과 폴더 정하기/);
  assert.match(html, /data-setup="intake:p1:setup"/);
  assert.match(html, /data-setup-start="intake:p1:setup" disabled>총괄을 선택하세요</);
  assert.equal([...html.matchAll(/data-decision-option="([^"]+)"/g)].map(m => m[1]).join(), 'cancel', 'only cancel is a decision choice');
  assert.match(html, /data-decision-option="cancel" data-text="none" data-confirm="1"/, 'cancel asks twice');
  assert.equal(renderDecisionCard({ ...item, here: false, where: '주관 기기' }).includes('data-setup='), false, 'not answerable here: no form');
  const plain = renderDecisionCard({ id: 'q', kind: 'intake', title: 't', here: true, options: [{ id: 'later', label: '나중에', text: 'none' }] });
  assert.match(plain, /data-decision-option="later"/);
});
