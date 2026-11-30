import test from 'node:test';
import assert from 'node:assert/strict';
import { CATALOGS, render, isMsg, setLocale } from '../public/i18n/index.js';
import { localizeResponse } from '../public/shared/localize.js';
import { describeAgent, PROVIDERS } from '../src/agents/detect.js';
import { authReadiness, authCheck, AUTH_UNCONFIRMED } from '../src/agents/auth.js';
import { CliAdapters } from '../src/agents/adapters.js';
import { modeSupport } from '../src/agents/providers/cli.js';
import { PROVIDER_OFF_REASON, PROVIDER_OFF_MSG } from '../src/agents/providers/commands.js';
import { READ_ONLY_UNSUPPORTED, READ_ONLY_UNSUPPORTED_MSG } from '../src/agents/providers/antigravity.js';
import { APP_MISSING, SERVICE_RESTART, STALE_APP_CONTEXT, classifyAppFault, codexDesktopProvider } from '../src/agents/providers/codex-desktop.js';
import { modelChoice } from '../src/agents/models.js';
import { claudeModelList } from '../src/agents/claude-models.js';
import { capacity, parseClaudeCapacity } from '../src/agents/capacity.js';
import { ApprovalQueue } from '../src/agents/approvals.js';
import { recoveredSession } from '../src/agents/restart-policy.js';
import { sessions } from '../src/agents/sessions.js';
import { terminalOpen } from '../src/agents/terminal.js';
import { sessionUsageBlockers } from '../src/agents/session-usage.js';

const HANGUL = /[가-힣]/;
// 옆 문자열이 그대로이고(전과 같은 한국어), 키를 영어로 풀면 한글이 없으며, 한국어로 풀면 옆 문자열과 같다.
function same(row, field, korean) {
  const msg = row[`${field}Msg`], sent = JSON.parse(JSON.stringify(msg));
  assert.ok(isMsg(sent), `${field}Msg`);
  if (korean !== undefined) assert.equal(row[field], korean);
  assert.equal(render(sent, 'ko'), row[field]);
  assert.doesNotMatch(render(sent, 'en'), HANGUL, render(sent, 'en'));
  assert.ok(sent.k in CATALOGS.en, sent.k);
}
const fault = (work, korean) => assert.throws(work, error => {
  assert.equal(error.message, korean);
  same({ error: error.message, errorMsg: error.msg }, 'error');
  return true;
});

const ok = (stdout = '') => ({ code: 0, spawned: true, stdout, stderr: '' });
const loggedIn = async (command, args) => (args[0] === '--version' ? ok('1.0.0') : args.includes('status') ? ok(JSON.stringify({ loggedIn: true, authMethod: 'claude.ai' })) : ok(''));

test('readiness checks and the agent line carry keys that read as the same Korean and as English', async () => {
  const adapters = new CliAdapters({ runner: loggedIn });
  const ready = await adapters.diagnose({ provider: 'claude', cwd: process.cwd() });
  for (const check of ready.checks) {
    same(check, 'label');
    if (check.id !== 'cwd' && check.id !== 'installed') same(check, 'detail');
  }
  assert.equal(ready.checks.find(c => c.id === 'login').detail, 'CLI가 로그인 상태를 확인했습니다. 실제 응답은 연결 테스트에서 확인합니다.');
  assert.equal(ready.checks.find(c => c.id === 'auth').detail, '구독 방식과 CLI 로그인이 일치합니다.');

  const missing = await new CliAdapters({ runner: async () => ({ code: 1, spawned: false, reason: 'ENOENT', stdout: '', stderr: '' }), executableStamp: () => ({ file: null, mtime: 0 }) })
    .diagnose({ provider: 'claude', cwd: process.cwd() });
  const installed = missing.checks.find(c => c.id === 'installed');
  same(installed, 'detail', 'CLI를 실행할 수 없습니다(오류: ENOENT, 시도한 경로: PATH에서 claude을(를) 찾지 못함, 확인 1회). 설치와 서버의 PATH를 확인하세요.');

  const row = describeAgent('claude', { diagnosis: missing, executable: null });
  same(row, 'line', '설치 안 됨. 아래 명령으로 설치한 뒤 터미널에서 로그인하세요: claude auth login');
  for (const check of row.checks) same(check, 'label');
  same(describeAgent('claude', { diagnosis: ready, executable: '/bin/claude' }), 'line', '로그인됨, 바로 사용 가능.');
  const blocked = describeAgent('codex', { diagnosis: { checks: [{ id: 'installed', status: 'ready', detail: '1' }, ready.checks.at(-1), { id: 'modes', status: 'blocked', detail: '준비 검사는 모델을 호출하지 않습니다. 별도의 연결 테스트로 실제 응답을 확인하세요.', detailMsg: ready.checks.at(-1).detailMsg }] }, executable: '/bin/codex' });
  same(blocked, 'line', '준비 검사는 모델을 호출하지 않습니다. 별도의 연결 테스트로 실제 응답을 확인하세요. 고급 설정에서 자세히 확인하세요.');
  assert.equal(PROVIDERS.antigravity.install, 'Antigravity CLI(agy) 설치 안내를 따르세요');
  same(PROVIDERS.antigravity, 'install');
  same(PROVIDERS.gemini, 'notice');
});

test('sign-in checks: unconfirmed and blocked answers keep their Korean text and translate', async () => {
  const timeout = async () => ({ code: null, reason: 'timeout', stdout: '', stderr: '' });
  const { checks } = await authReadiness({ provider: 'claude', cwd: '/w' }, timeout);
  same(checks[0], 'detail', `${AUTH_UNCONFIRMED}: Claude CLI의 로그인 확인이 제한 시간 안에 끝나지 않았습니다. 로그아웃된 것은 아닙니다.`);
  same(checks[0], 'action');
  const unclear = await authReadiness({ provider: 'codex', cwd: '/w', authRetryMs: 0 }, async () => ({ code: null, stdout: '', stderr: '' }));
  same(unclear.checks[0], 'detail', `${AUTH_UNCONFIRMED}: Codex CLI의 로그인 확인이 분명한 답 없이 끝났습니다(종료 없음). 로그아웃된 것은 아닙니다.`);
  await assert.rejects(authCheck({ provider: 'claude', cwd: '/w' }, async () => ok(JSON.stringify({ loggedIn: false }))), error => {
    assert.match(error.message, /^Claude CLI 로그인 상태를 확인하지 못했습니다\. 터미널에서 claude auth login/);
    same({ error: error.message, errorMsg: error.msg }, 'error');
    return true;
  });
  await assert.rejects(authCheck({ provider: 'claude', cwd: '/w' }, timeout), error => {
    assert.equal(error.transient, true);
    same({ error: error.message, errorMsg: error.msg }, 'error');
    return true;
  });
  for (const check of (await authReadiness({ provider: 'antigravity', cwd: '/w', authMode: 'api' }, async () => ok(''))).checks) for (const field of ['label', 'detail', 'action']) if (check[field]) same(check, field);
  for (const authMode of ['subscription', 'api']) {
    const gemini = await authReadiness({ provider: 'gemini', cwd: '/w', authMode }, null, { readSettings: async () => ({ security: { folderTrust: { enabled: true } } }) });
    for (const check of gemini.checks) for (const field of ['label', 'detail', 'action']) if (check[field] && !(field === 'label' && !HANGUL.test(check[field]))) same(check, field);
  }
});

test('provider, model, approval and fault constants translate; the exported strings are unchanged', () => {
  for (const [text, msg] of [[PROVIDER_OFF_REASON, PROVIDER_OFF_MSG], [READ_ONLY_UNSUPPORTED, READ_ONLY_UNSUPPORTED_MSG]]) same({ error: text, errorMsg: msg }, 'error');
  for (const [error, text] of [[{ serviceRestart: true, code: 'ENOEXEC' }, SERVICE_RESTART], [{ message: 'spawn codex ENOENT' }, APP_MISSING], [{ message: 'pipe ENOENT', rpcCode: 1 }, STALE_APP_CONTEXT]]) {
    const found = classifyAppFault(error.serviceRestart ? Object.assign(new Error('x'), { code: 'ENOEXEC' }) : Object.assign(new Error(error.message), error), { exec: true });
    assert.equal(found.message, text);
    same({ error: found.message, errorMsg: found.msg }, 'error');
  }
  same(codexDesktopProvider.route, 'label', 'Codex · 기존 앱 연결');
  fault(() => modelChoice('claude', { model: 'a b' }), '모델 이름을 확인하세요: 영문·숫자와 . - _ 만, 61자 이내입니다(예: gpt-5.5). 한글·공백은 쓸 수 없고, 비워도 됩니다(공급자 기본 모델).');
  fault(() => modelChoice('codex', { effort: '!' }), '추론 강도는 low/medium/high 중에서 고르세요.');
  fault(() => new ApprovalQueue().answer('none', 'accept'), '이미 처리됐습니다.');
  const list = claudeModelList({ status: 'cli', source: 'cli', version: '2.1.0', checkedAt: '2026-11-27', ids: { fable: 'claude-fable-5-2', opus: 'claude-opus-5-5', sonnet: 'claude-sonnet-5-5', haiku: 'claude-haiku-5-5' } });
  same(list, 'origin', 'Claude CLI 목록 확인 · 2.1.0 · 2026-11-27');
});

test('capacity view, restart policy, connection tests and blockers keep Korean rows with keys', async () => {
  const rows = new Map();
  const engine = { ...capacity, store: { get: (_, key) => rows.get(key), put: (_, row) => rows.set(row.id, row) }, now: () => 1 };
  same(engine.capacityView().claude, 'reason', '아직 Claude 호출에서 받은 용량 값이 없습니다');
  same(engine.capacityView().codex, 'reason', 'Codex 스트림에는 남은 용량 값이 오지 않습니다');
  engine.recordCapacity('claude', parseClaudeCapacity({ rate_limit_info: { rateLimitType: 'seven_day_opus', status: 'allowed' } }));
  same(engine.capacityView().claude.windows[0], 'label', '주간(Opus)');

  const restarted = recoveredSession({ state: 'working', connectionTest: { status: 'running', modelCalls: 0 } }, { id: () => 'i' });
  same(restarted.connectionTest, 'reason', '서버 재시작으로 연결 테스트가 중단됐습니다. 자동 재전송하지 않습니다.');

  // 앞 단계가 저장했다가 다시 읽은(JSON) 사유를 목표 안내 문장 안에 끼워 넣는다.
  const stored = JSON.parse(JSON.stringify(restarted.connectionTest));
  const run = { id: 'r', status: 'waiting_result' };
  sessions.connectionGateFor.call({ store: { event() {} }, now: () => 1 }, run, 's', { connectionTest: { ...stored, id: 't', forRun: 'r', status: 'blocked', interrupted: false } });
  same(run, 'reason', '연결 테스트 실패: 서버 재시작으로 연결 테스트가 중단됐습니다. 자동 재전송하지 않습니다. 다음 행동: 원인을 해결한 뒤 다시 시도를 누르세요.');
  assert.doesNotMatch(render(run.reasonMsg, 'en'), /\.\./);
  const waiting = { id: 'r2', status: 'waiting_result' };
  sessions.connectionGateFor.call({ testSession() {} }, waiting, 's', {});
  same(waiting, 'reason', '연결 테스트 중: 첫 작업을 보내기 전에 에이전트 연결을 확인합니다. 끝나면 자동으로 시작합니다.');

  const row = { id: 's', connectionTest: { id: 't' } };
  const connection = { session: () => row, now: () => 1, store: { transaction: work => work(), put() {}, event() {} } };
  sessions.connectionResult.call(connection, 's', 't', 'blocked', restarted.connectionTest.reasonMsg);
  same(row.connectionTest, 'reason');
  sessions.connectionResult.call(connection, 's', 't', 'blocked', 'external text');
  assert.deepEqual([row.connectionTest.reason, row.connectionTest.reasonMsg], ['external text', undefined]);

  const blockers = sessionUsageBlockers({ draining: true, running: new Map(), replyChecks: new Map(), recovering: new Map(), editingSessions: new Set(),
    store: { where: () => [{ status: 'queued' }], all: () => [] }, resources: null }, { id: 's', state: 'idle' });
  assert.ok(blockers.length >= 2);
  for (const blocker of blockers) same(blocker, 'reason');
  setLocale('en');
  try {
    const shown = localizeResponse(JSON.parse(JSON.stringify({ blockers, run })));
    assert.doesNotMatch(JSON.stringify([shown.run.reason, ...shown.blockers.map(b => b.reason)]), HANGUL);
  } finally { setLocale('ko'); }

  const blocked = terminalOpen.terminalBlock.call({ ...terminalOpen, terminalPlatform: 'linux' }, {});
  assert.equal(blocked, '터미널에서 열기는 맥에서만 쓸 수 있습니다.');
  same({ error: blocked, errorMsg: terminalOpen.terminalBlockMsg.call({ terminalPlatform: 'linux' }, {}) }, 'error');
  same(await modeSupport('claude', async () => ok('nothing')), 'detail', '이 CLI 도움말에서 acceptEdits, --permission-prompts, --tools, --strict-mcp-config을(를) 찾지 못했습니다. 파일 수정 허용이 동작하지 않을 수 있습니다.');
});

test('every message in this area renders in English without Korean, for plain ASCII values', () => {
  for (const [key, value] of Object.entries(CATALOGS.en).filter(([k]) => k.startsWith('srvagents.'))) {
    const english = typeof value === 'function' ? value('a', 'b', 'c', 'd') : value;
    assert.doesNotMatch(english, HANGUL, key);
  }
});
