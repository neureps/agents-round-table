import test from 'node:test';
import assert from 'node:assert/strict';
import { assertEnglish } from './helpers/i18n-english.js';
import { setLocale } from '../public/i18n/index.js';
import ko from '../public/i18n/ko/settings.js';
import en from '../public/i18n/en/settings.js';
import { labels, sources, badge, time, resourceAmount } from '../public/shared/format.js';
import { renderExternal, renderLoginForm } from '../public/views/render-login.js';
import { renderExternalSetup } from '../public/views/render-external.js';
import { renderMaintenance } from '../public/views/render-maintenance.js';
import { renderPushCard, renderSheetPush, pushState, IOS_GUIDE } from '../public/views/render-push.js';

test('the status and evidence-source tables follow the screen language when read, not when loaded', () => {
  const render = () => [...Object.keys(labels).map(badge), ...Object.values(labels), ...Object.values(sources), resourceAmount(null), resourceAmount(2 ** 31), time(0), time(Date.UTC(2026, 0, 1, 13))].join('\n');
  assert.match(render(), /목표 완료[\s\S]*총괄 위임 결정[\s\S]*확인 안 됨/);
  assertEnglish(render, /일시정지/);
  assert.equal(labels.completed, '목표 완료');
  setLocale('en');
  try { assert.deepEqual([labels.completed, labels.idle, sources.manual], ['Goal done', 'Idle · can receive', 'Your check']); } finally { setLocale('ko'); }
});

test('the sign-in form is English in every state', () => {
  const render = () => [{ enabled: true }, { enabled: false }, { enabled: false, publicHost: true }, { enabled: true, access: true }].map(renderLoginForm).join('\n');
  assertEnglish(render, /아이디[\s\S]*로그인/);
});

const base = { enabled: true, publicOrigin: 'https://table.example.com', origins: ['https://table.example.com'], sessionDays: 30,
  login: { ready: true, users: 2, hashed: true, convertedNow: 1, names: ['amy', 'bob'] }, locks: { ips: 1, users: 2 }, cloudflared: { checked: true, roundtableTunnel: true }, loginFile: '/data/auth/login.json',
  recent: [{ at: 0, ip: '192.0.2.1', public: true, ok: true }, { at: 0, ip: '192.0.2.2', public: false, ok: false }, { at: 0, ip: '192.0.2.3', public: true, ok: false, reason: 'locked' }] };
const statuses = [
  { ...base, state: 'on' }, { ...base, state: 'off', off: true }, { ...base, state: 'absent', origins: [], login: { ready: false, names: [] }, cloudflared: null, locks: undefined, recent: [] },
  { ...base, state: 'error', configError: 'bad json', cloudflared: { checked: false } }, { ...base, state: 'no-login', login: { ready: false, plaintextRemains: true, names: ['amy'] }, cloudflared: { checked: true, roundtableTunnel: false } },
  { ...base, state: 'on', access: { state: 'ready' }, login: { ready: true, users: 1, names: [] } }, { enabled: false, state: 'absent' }, { enabled: false, state: 'error', configError: 'bad file' },
];
const views = [null, { open: false }, { open: true, step: 1 }, { open: true, step: 2 }, { open: true, step: 2, editUser: 'amy' }, { open: true, step: 2, deleteUser: 'amy' }, { open: true, step: 3 },
  { open: true, step: 3, prepared: { commands: ['cloudflared tunnel login'], config: '/data/config.yml', written: [], hint: 'x' } }, { open: true, step: 3, prepared: { commands: [], config: 'c', written: ['c'] } }, { open: true, step: 4 }];

test('the external access card and its setup steps are English for every state', () => {
  const render = () => statuses.flatMap(status => views.flatMap(view => [renderExternal(status, { local: true, view }), renderExternal(status, { local: false, view }),
    ...(view ? [renderExternalSetup(status, view), renderExternalSetup(status, view, { viaAccess: true })] : [])])).join('\n');
  assert.match(render(), /외부 접속을 꺼 두었습니다[\s\S]*/);
  assertEnglish(render, /주소 더하기/);
});

test('the update and server log card is English in every state', () => {
  const release = state => ({ state, short: 'abc1234', command: 'scripts/x.sh abc1234' });
  const update = (state, extra = {}) => ({ state, current: 'abc1234', latest: 'def5678', command: 'x', checkedAt: 0, ...extra });
  const render = () => [renderMaintenance(), renderMaintenance({ busy: 'check' }), renderMaintenance({ error: 'x' }),
    ...[update('current', { release: release('current') }), update('current', { release: release('none') }), update('current', { release: release('unknown') }), update('ahead', { release: release('behind') }),
      update('behind', { behind: 1 }), update('behind', { behind: 3 }), update('behind'), update('unknown')].map(u => renderMaintenance({ update: u })),
    ...[{ exists: false }, { exists: true, lines: [] }, { exists: true, lines: ['a'] }, { exists: true, lines: ['a', 'b'], truncated: true }].map(logs => renderMaintenance({ logs }))].join('\n');
  assertEnglish(render, /새 버전 확인[\s\S]*로그가 비어 있습니다/);
});

const env = { supported: true, secure: true, ios: false, standalone: false, permission: 'default', subscribed: false };
test('the notification card and the sheet toggle are English in every state', () => {
  const ready = { available: true, canSubscribe: true, count: 2 };
  const cases = [[null, env], [{ error: 'x' }, env], [{ error: 'x', errorText: 'y' }, env], [{ available: false }, env], [{ available: true, canSubscribe: false }, env],
    [ready, { ...env, ios: true }], [ready, { ...env, supported: false }], [ready, { ...env, permission: 'denied' }], [ready, { ...env, subscribed: true }], [ready, env],
    [{ available: false }, { ...env, permission: 'granted' }], [{ available: false }, { ...env, permission: 'denied' }], [{ error: 'x' }, { ...env, tabNotifications: false }]];
  const render = () => [...cases.flatMap(([status, e]) => [renderPushCard(status, e), renderSheetPush(status, e), pushState(status, e).line]), IOS_GUIDE()].join('\n');
  assertEnglish(render, /탭 알림 켜기/);
});

// DOM에 붙어 있는 문구(app.js·core.js·entry.js의 알림)는 그릴 수 없어 카탈로그를 직접 본다.
test('every settings message, including the functions in both numbers, has no Korean in English', () => {
  assert.deepEqual(Object.keys(en).sort(), Object.keys(ko).sort());
  for (const [key, value] of Object.entries(en)) {
    for (const n of [1, 2]) assert.doesNotMatch(String(typeof value === 'function' ? value(n, true) : value), /[가-힣]/, key);
  }
  assert.equal(en['settings.mt.behind'](1), '1 commit behind');
  assert.equal(en['settings.mt.behind'](2), '2 commits behind');
});
