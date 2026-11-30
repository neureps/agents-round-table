import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { renderExternalSetup } from '../public/views/render-external.js';
import { renderExternal } from '../public/views/render-login.js';

// WO-6b 화면(순수 함수). 실제 클릭·입력·모바일 폭은 scripts/dev/external-shots.mjs가 격리 fixture에서 확인한다.
const base = { enabled: true, state: 'on', off: false, origins: ['https://table.example.com'], sessionDays: 30, publicOrigin: 'https://table.example.com',
  login: { state: 'ready', ready: true, users: 1, names: ['owner'], hashed: true }, locks: { ips: 0, users: 0 },
  cloudflared: { checked: true, roundtableTunnel: false }, recent: [] };

test('outside the device the card has no write control and no input, only a note that settings are done in front of the device', () => {
  const remote = renderExternal({ ...base, login: { ...base.login, names: [] } }, { local: false, view: { open: true, step: 2 } });
  assert.equal(/data-ext|<input|<form|type="password"/.test(remote), false);
  assert.match(remote, /이 기기 앞/);
  const absent = renderExternal({ ...base, enabled: false, state: 'absent', origins: [] }, { local: false });
  assert.equal(/data-ext|<input/.test(absent), false);
});

test('the four steps render one panel each; inputs are drawn without any value except the saved addresses and the name being edited', () => {
  const steps = [1, 2, 3, 4].map(step => renderExternalSetup(base, { open: true, step }));
  assert.equal(steps.every(html => (html.match(/data-ext-step="/g) || []).length === 4), true, 'a four-step bar everywhere');
  assert.equal(steps.map(html => html.match(/aria-current="step">(\d)\./)[1]).join(''), '1234');
  assert.match(steps[0], /data-ext-origin[^>]*value="https:\/\/table\.example\.com"/);
  assert.match(steps[0], /type="text" inputmode="url" autocomplete="off"/);
  assert.match(steps[1], /type="password" autocomplete="new-password"/);
  assert.match(steps[1], /data-ext-username type="text" autocomplete="username"/);
  assert.equal(/data-ext-password[^>]*value=/.test(steps[1]), false, 'the password input never carries a value');
  const editing = renderExternalSetup(base, { open: true, step: 2, editUser: 'owner' });
  assert.match(editing, /readonly/);
  assert.match(editing, /로그아웃됩니다/);
  assert.equal(/data-ext-password[^>]*value=/.test(editing), false);
  const empty = renderExternalSetup({ ...base, origins: [] }, { open: true, step: 1 });
  assert.equal((empty.match(/data-ext-origin /g) || []).length, 1, 'one empty row when there is no address yet');
  const five = Array.from({ length: 5 }, (_, i) => `https://h${i}.example.com`);
  assert.match(renderExternalSetup({ ...base, origins: five }, { open: true, step: 1 }), /data-ext="add-origin" hidden/, 'no more than five');
});

test('deleting is confirmed inline and the last user says outside login turns off; commands are code with a copy button and nothing runs them', () => {
  const ask = renderExternalSetup(base, { open: true, step: 2, deleteUser: 'owner' });
  assert.match(ask, /외부 로그인이 꺼집니다/);
  assert.match(ask, /data-ext="delete-yes" data-user="owner"/);
  const two = renderExternalSetup({ ...base, login: { ...base.login, users: 2, names: ['owner', 'guest'] } }, { open: true, step: 2, deleteUser: 'guest' });
  assert.equal(/외부 로그인이 꺼집니다/.test(two), false, 'only when it is the last user');
  const commands = ['cloudflared tunnel create roundtable', 'cloudflared tunnel route dns roundtable table.example.com'];
  const prepared = { commands, config: '/data/roundtable.yml', written: ['x'] };
  const html = renderExternalSetup(base, { open: true, step: 3, prepared });
  assert.equal((html.match(/<code>cloudflared/g) || []).length, 2);
  assert.equal((html.match(/data-ext-copy="/g) || []).length, 2);
  assert.equal(/실행하기|>실행</.test(html), false, 'no run button');
  assert.match(html, /직접 실행하세요/);
  assert.equal(/disabled/.test(renderExternalSetup({ ...base, origins: [] }, { open: true, step: 3 })), true, 'preparing needs an address first');
});

test('when on, the card shows a short summary and folds the detailed diagnosis; warnings stay outside the fold', () => {
  const closed = { open: false };
  const inside = html => html.match(/<details[\s\S]*<\/details>/)[0];
  const running = { ...base, cloudflared: { checked: true, roundtableTunnel: true }, loginFile: '/data/auth/login.json' };
  const ok = renderExternal(running, { local: true, view: closed });
  const outside = ok.replace(inside(ok), '');
  assert.equal((outside.match(/공개 주소/g) || []).length, 1, 'the address is shown once outside the fold');
  assert.match(outside, /<dt>터널<\/dt><dd>실행 중<\/dd>/);
  assert.equal(/warning-box/.test(outside.replace(/data-ext-error[^>]*>/, '')), false, 'no warning when everything is fine');
  assert.match(inside(ok), /자격 파일/);
  assert.match(inside(ok), /최근 로그인 시도|로그인 시도 기록이 없습니다/);
  assert.equal(/<details[^>]* open/.test(ok), false, 'folded by default');
  assert.match(renderExternal({ ...base }, { local: true, view: { open: false, detail: true } }), /<details[^>]* open/, 'the open state is kept');
  const broken = { ...base, login: { ...base.login, ready: false, reason: '자격 파일이 없습니다.' }, locks: { ips: 1, users: 0 } };
  const bad = renderExternal(broken, { local: true, view: closed });
  const warnings = bad.replace(inside(bad), '');
  assert.match(warnings, /roundtable 터널이 실행 중이 아닙니다/);
  assert.match(warnings, /외부 로그인을 쓸 수 없습니다/);
  assert.match(warnings, /로그인 잠금 중/);
  const wizard = renderExternal({ ...base }, { local: true, view: { open: true, step: 4 } });
  assert.equal(/warning-box" role="status"/.test(wizard), false, 'no duplicate warnings while the wizard is open');
});

test('states and values are escaped; the summary offers on/off only when there is something to switch', () => {
  const hostile = { ...base, origins: ['https://"><img src=x onerror=alert(1)>.example.com'], login: { ...base.login, names: ['<b>x</b>'] } };
  const evil = renderExternalSetup(hostile, { open: false });
  assert.equal(/<img|<b>x/.test(evil), false);
  assert.match(renderExternalSetup({ ...base, state: 'off', off: true }, { open: false }), /다시 켜기/);
  assert.match(renderExternalSetup(base, { open: false }), /data-ext="turn-off"/);
  const none = renderExternalSetup({ ...base, state: 'absent', origins: [], login: { users: 0, names: [] } }, { open: false });
  assert.equal(/turn-o/.test(none), false);
  assert.match(none, /외부 접속 설정 시작/);
  assert.match(renderExternalSetup({ ...base, state: 'no-login', login: { users: 0, names: [] } }, { open: false }), /로그인 불가/);
  assert.match(renderExternalSetup({ ...base, state: 'error', configError: 'public.json 항목을 확인하세요.' }, { open: false }), /public\.json 항목을 확인하세요/);
});

test('the controller never writes a password into the page and clears the input before sending', async () => {
  const text = await readFile(new URL('../public/views/external.js', import.meta.url), 'utf8');
  assert.match(text, /passwordInput\.value = '';/);
  assert.ok(text.indexOf("passwordInput.value = '';") < text.indexOf("await api('/external/users', { username, password })"), 'cleared before the request');
  assert.equal(/innerHTML[^\n]*password/i.test(text), false);
  assert.equal(/\balert\(|\bconfirm\(|\bprompt\(/.test(text), false, 'no browser dialogs');
});

test('with Cloudflare Access on the card says Access is how you get in and folds the password login rows, locks and attempts', () => {
  const on = { ...base, access: { state: 'ready' }, locks: { ips: 1, users: 0 },
    recent: [{ at: Date.parse('2026-10-16T13:00:00+09:00'), ok: true, ip: '127.0.x.x', public: false }] };
  for (const local of [true, false]) {
    const html = renderExternal(on, { local, view: local ? {} : null });
    assert.match(html, /지금은 Cloudflare Access\(Google 로그인\)로 들어옵니다\. 비밀번호 로그인은 Access를 끄면 다시 쓰입니다/);
    assert.equal((html.match(/지금은 Cloudflare Access/g) || []).length, 1, 'said once');
    const fold = /<details class="advanced-fold" data-adv="external-password">[\s\S]*?<\/details>/.exec(html);
    if (!local) assert.ok(fold, 'the password part is folded');
    if (fold) assert.match(fold[0], /고급: Access를 끌 때의 비밀번호 로그인/);
    assert.equal(/로그인 시도 기록|최근 로그인 시도/.test(html.replace(fold?.[0] || '', '')), false, 'attempts are not outside the fold');
  }
  const closed = renderExternal(on, { local: true, view: {} });
  assert.equal(closed.includes('<dt>사용자</dt>'), false, 'no password users row in the summary while Access is on');
  assert.equal(/외부 로그인을 쓸 수 없습니다|로그인 잠금 중입니다/.test(renderExternal({ ...on, login: { ready: false, users: 0, reason: 'x' } }, { local: true, view: {} })),
    false, 'password warnings are muted');
  const off = renderExternal({ ...base, access: { state: 'absent' } }, { local: false });
  assert.equal(off.includes('Cloudflare Access(Google'), false);
  assert.equal(off.includes('external-password'), false);
  assert.match(renderExternal({ ...base }, { local: false }), /로그인/);
});
