import test from 'node:test';
import assert from 'node:assert/strict';
import { authReadiness, authCheck, AUTH_UNCONFIRMED } from '../src/agents/auth.js';
import { Store } from '../src/core/store.js';
import { Engine } from '../src/engine.js';
import { cliProvider } from '../src/agents/providers/cli.js';

// 로그인 확인이 시간 초과로 끝난 것(부하)은 로그아웃과 다르다: 「확인 실패, 다시 시도」로 알리고 목표를 막지 않는다.
const session = { provider: 'claude', cwd: '/tmp', authMode: 'subscription' };
const loggedIn = { code: 0, stdout: JSON.stringify({ loggedIn: true, authMethod: 'claude.ai' }), stderr: '', spawned: true, reason: null };
const loggedOut = { code: 0, stdout: JSON.stringify({ loggedIn: false }), stderr: '', spawned: true, reason: null };
const timeout = { code: null, stdout: '', stderr: '', spawned: true, reason: 'timeout' };

test('a timed-out login check is retried once with a longer limit; still timing out means "unconfirmed", never logged out', async () => {
  const limits = [];
  const runner = async (cmd, args, opts) => { limits.push(opts.timeoutMs);return timeout; };
  const readiness = await authReadiness(session, runner);
  assert.deepEqual(limits, [5000, 25000], 'one longer retry');
  assert.equal(readiness.checks.some(c => c.status === 'blocked'), false, 'nothing is reported as blocked or logged out');
  const login = readiness.checks.find(c => c.id === 'login');
  assert.equal(login.status, 'unconfirmed');assert.match(login.detail, new RegExp(AUTH_UNCONFIRMED.replace(/[()]/g, '\\$&')));assert.match(login.detail, /로그아웃된 것은 아닙니다/);
  await assert.rejects(() => authCheck(session, runner), error => error.transient === true && error.message.includes(AUTH_UNCONFIRMED));
});
test('a slow first check that succeeds on the retry is simply ready; a real logout is still blocked and not transient', async () => {
  let n = 0;
  const slowThenOk = async () => (n++ === 0 ? timeout : loggedIn);
  assert.equal((await authReadiness(session, slowThenOk)).checks.find(c => c.id === 'login').status, 'ready');
  assert.deepEqual(await authCheck(session, async () => loggedIn).then(r => Object.keys(r)), ['env', 'source']);
  const out = await authReadiness(session, async () => loggedOut);
  assert.equal(out.checks.find(c => c.id === 'login').status, 'blocked');
  await assert.rejects(() => authCheck(session, async () => loggedOut), error => !error.transient && /로그인 상태를 확인하지 못했습니다/.test(error.message));
});
test('delivery: a transient login check is retried before the delivery is reported as not sent (and flagged transient); a real logout is not retried', async () => {
  let calls = 0;
  const ctx = { authRetryMs: 1, runner: async () => ({ code: 0 }), authenticate: async () => { calls++;throw Object.assign(new Error(`${AUTH_UNCONFIRMED}: x`), { transient: true }); } };
  const result = await cliProvider.deliver(ctx, { ...session, mode: 'read-only' }, { id: 'd', body: 'x' }, {});
  assert.equal(calls, 3);assert.equal(result.status, 'not_sent');assert.equal(result.transient, true);
  calls = 0;
  const out = await cliProvider.deliver({ ...ctx, authenticate: async () => { calls++;throw new Error('로그인 상태를 확인하지 못했습니다.'); } }, { ...session, mode: 'read-only' }, { id: 'd', body: 'x' }, {});
  assert.equal(calls, 1);assert.equal(out.status, 'not_sent');assert.equal(out.transient, undefined);
});
test('quiet loop: a delivery that could not confirm the login waits for the next tick instead of leaving the item to the user; other failures still do', async t => {
  const store = new Store(), engine = new Engine(store, { now: () => 1_000_000 });
  t.after(async () => { await engine.shutdown(); store.close(); });
  const ctx = { projectId: 'p', job: { controller: new AbortController() }, live: () => true, item: { id: 'i' }, evidence: [] };
  engine.quietSend = async () => ({ status: 'not_sent', reason: `${AUTH_UNCONFIRMED}: Claude CLI의 로그인 확인이 제한 시간 안에 끝나지 않았습니다.` });
  const waiting = await engine.quietAsk(ctx, 'lead', 'q', () => ({ value: 1 }));
  assert.equal(waiting.fail, 'busy');assert.equal(waiting.transient, 'auth');
  engine.quietSend = async () => ({ status: 'not_sent', reason: 'Claude CLI 로그인 상태를 확인하지 못했습니다.' });
  assert.equal((await engine.quietAsk(ctx, 'lead', 'q', () => ({ value: 1 }))).fail, 'not_sent');
});

// 결함 5: 분명한 답이 아닌 실패(비정상 종료·빈 출력·읽을 수 없는 출력·시작 실패)는 로그아웃으로 단정하지 않는다.
const noAnswers = [
  { code: 1, stdout: '', stderr: 'EMFILE', spawned: true, reason: null },
  { code: null, stdout: '', stderr: '', spawned: false, reason: 'error' },
  { code: 0, stdout: 'not json at all', stderr: '', spawned: true, reason: null },
  { code: 0, stdout: '', stderr: '', spawned: true, reason: null }
];
for (const [i, bad] of noAnswers.entries()) test(`inconclusive login answer #${i} is re-asked, then reported as unconfirmed (transient), never as logged out`, async () => {
  const s = { ...session, authRetryMs: 1 };let calls = 0;
  const runner = async () => { calls++;return bad; };
  const readiness = await authReadiness(s, runner);
  assert.equal(calls, 3, 'asked once and re-asked twice');
  assert.equal(readiness.checks.some(c => c.status === 'blocked'), false);
  assert.equal(readiness.checks.find(c => c.id === 'login').status, 'unconfirmed');
  await assert.rejects(() => authCheck(s, runner), error => error.transient === true);
});
test('a bad answer followed by a good one is ready (the 0.4-second false "not logged in" no longer reaches the user)', async () => {
  const s = { ...session, authRetryMs: 1 };let n = 0;
  const out = await authReadiness(s, async () => (n++ === 0 ? noAnswers[0] : loggedIn));
  assert.equal(out.checks.find(c => c.id === 'login').status, 'ready');assert.equal(out.checks.find(c => c.id === 'auth').status, 'ready');
});
test('a clear logout (JSON loggedIn=false, even with exit code 1) is still blocked at once, without re-asking', async () => {
  let calls = 0;
  const out = await authReadiness({ ...session, authRetryMs: 1 }, async () => { calls++;return { ...loggedOut, code: 1 }; });
  assert.equal(calls, 1);assert.equal(out.checks.find(c => c.id === 'login').status, 'blocked');
});
