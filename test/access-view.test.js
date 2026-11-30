import test from 'node:test';
import assert from 'node:assert/strict';
import { renderAccess } from '../public/views/render-access.js';
import { renderLoginForm } from '../public/views/render-login.js';
import { accessLogin } from '../public/views/access-login.js';

// WO-9c: Access 설정 카드와 로그인 화면의 순수 렌더·응답 처리. DOM·네트워크 없음.
const AUD = 'd'.repeat(64);
const ready = { state: 'ready', enabled: true, teamDomain: 'team.cloudflareaccess.com', emails: ['a@example.com', 'b@example.com'],
  sessionSeconds: 30 * 86400, audSet: true,
  jwks: { ok: true, keys: 2, cachedAt: 0 }, denials: { exp: 2, email: 1 } };
const buttons = html => [...html.matchAll(/<button[^>]*>([^<]*)<\/button>/g)].map(match => match[1]);

test('card: states, e-mail list with remove buttons (the last one cannot be removed), facts, key list, private denial counts', () => {
  const html = renderAccess(ready);
  assert.match(html, /켜짐/);
  assert.match(html, /공개 비밀번호 로그인은 꺼져 있습니다/);
  assert.match(html, /<code>team\.cloudflareaccess\.com<\/code>/);
  assert.match(html, /30일/);
  assert.match(html, /키 2개/);
  assert.match(html, /만료 2 · 허용되지 않은 이메일 1/);
  assert.equal((html.match(/data-ac="remove-email"/g) || []).length, 2);
  assert.equal(/data-ac="remove-email"[^>]*disabled/.test(html), false);
  const single = renderAccess({ ...ready, emails: ['a@example.com'] });
  assert.match(single, /data-ac="remove-email"[^>]*disabled/, 'the last e-mail cannot be taken off');
  assert.deepEqual(buttons(html).filter(label => !/빼기/.test(label)), ['키 목록 확인', '끄기', '저장']);
});

test('card: the AUD tag is never printed, only whether one is saved, and the input stays empty', () => {
  const html = renderAccess({ ...ready, aud: [AUD] });
  assert.equal(html.includes(AUD), false);
  assert.match(html, /저장됨\(값은 다시 보여 주지 않습니다\)/);
  assert.match(html, /data-ac-aud[^>]*placeholder="바꿀 때만 입력"/);
  assert.equal(/data-ac-aud[^>]*value=/.test(html), false, 'the AUD input has no value attribute');
  assert.match(renderAccess({ state: 'absent', emails: [], audSet: false }), /placeholder="Access 애플리케이션의 AUD 태그"/);
});

test('card: off shows a two-step turn-on with the consequence stated; absent and error show the right controls', () => {
  const off = { ...ready, state: 'off', enabled: false };
  assert.deepEqual(buttons(renderAccess(off)).filter(label => !/빼기/.test(label)), ['키 목록 확인', '켜기', '저장']);
  const confirm = renderAccess(off, { confirmOn: true });
  assert.match(confirm, /공개 주소의 아이디·비밀번호 로그인이 꺼지고/);
  assert.deepEqual(buttons(confirm).filter(label => !/빼기/.test(label)), ['키 목록 확인', '켜기 확인', '취소', '저장']);
  const absent = renderAccess({ state: 'absent', emails: [], audSet: false });
  assert.match(absent, /설정 없음/);
  assert.deepEqual(buttons(absent), ['저장'], 'nothing to turn on before it is configured');
  const broken = renderAccess({ state: 'error', reason: 'emails는 허용할 이메일 1~50개의 목록이어야 합니다.', emails: [], audSet: false });
  assert.match(broken, /설정 오류/);
  assert.match(broken, /emails는 허용할 이메일/);
});

test('card: check results, errors and busy state are shown and everything user-controlled is escaped', () => {
  assert.match(renderAccess(ready, { check: { ok: true, keys: 2 } }), /키 목록을 가져왔습니다\(키 2개\)/);
  const failed = renderAccess(ready, { check: { ok: false, error: '<b>JWKS 응답 상태 500</b>' } });
  assert.match(failed, /가져오지 못했습니다: &lt;b&gt;JWKS 응답 상태 500&lt;\/b&gt;/);
  assert.equal(failed.includes('<b>'), false);
  assert.match(renderAccess(ready, { error: '<i>x</i>' }), /role="alert">&lt;i&gt;x&lt;\/i&gt;</);
  const busy = renderAccess({ ...ready, state: 'off' }, { busy: true, confirmOn: true });
  assert.equal(/data-ac="turn-on-yes"[^>]*disabled/.test(busy), true);
  assert.equal(/type="submit"[^>]*disabled/.test(busy), true);
  const hostile = renderAccess({ ...ready, emails: ['"><script>x</script>@example.com'], teamDomain: '<x>' });
  assert.equal(hostile.includes('<script>'), false);
  assert.equal(hostile.includes('<x>'), false);
});

test('login screen: with Access on there is no password form, just the automatic sign-in and a retry button', () => {
  const html = renderLoginForm({ enabled: false, publicHost: true, access: true });
  assert.match(html, /Cloudflare Access로 로그인하는 중/);
  assert.match(html, /id="access-retry"[^>]*hidden/);
  assert.equal(/type="password"|id="login-form"/.test(html), false);
  assert.match(renderLoginForm({ enabled: true, publicHost: true }), /id="login-form"/, 'without Access the password form is unchanged');
  assert.match(renderLoginForm({ enabled: false, publicHost: true }), /지금 로그인할 수 없습니다/);
});

test('Access sign-in: success, a refused account, other failures and a lost connection each give their own message and never loop', async () => {
  const answer = status => async () => ({ ok: status >= 200 && status < 300, status });
  assert.deepEqual(await accessLogin(answer(200)), { ok: true });
  const refused = await accessLogin(answer(401));
  assert.equal(refused.ok, false);
  assert.match(refused.message, /허용된 계정으로 Cloudflare Access에 로그인한 뒤 다시 여세요/);
  assert.match((await accessLogin(answer(404))).message, /로그인하지 못했습니다/);
  assert.match((await accessLogin(async () => { throw new TypeError('network'); })).message, /서버에 연결할 수 없습니다/);
  let calls = 0, seen = null;
  await accessLogin(async (url, options) => { calls++; seen = [url, options.method]; return { ok: false, status: 401 }; });
  assert.deepEqual([calls, seen], [1, ['/api/access/login', 'POST']], 'one request per attempt');
});
