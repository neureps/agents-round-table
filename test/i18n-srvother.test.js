import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtemp, writeFile, chmod, rm, mkdir } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { CATALOGS, m, render, setLocale, isMsg } from '../public/i18n/index.js';
import { Fault, text, integer, directory, errorPart } from '../src/core/util.js';
import { require as requirePermission, messageOf, RULE_NAMES } from '../src/core/permissions.js';
import { defaultPort } from '../src/core/ports.js';
import { readPrivateFile, writePrivateFile } from '../src/core/private-files.js';
import { loadLocalEnv } from '../src/core/local-env.js';
import { generateSelfSigned } from '../src/core/certs.js';
import { Store } from '../src/core/store.js';
import { pinnedRequest, privateTlsServer } from '../src/core/tls.js';
import { beginRun, endRun, stopMsg, START_FAILED } from '../src/core/run-record.js';
import { doctorText } from '../src/doctor-report.js';
import { parseAccessConfig, AccessDenied, AccessKeys } from '../src/web/access-jwt.js';
import { ExternalAccess, parseOrigin, preparePort, setAccess, addAccessEmail, checkAccessKeys, enableAccessChecked, readAccessStatus } from '../src/web/external-access.js';
import { checkUpdate, maskLogLine } from '../src/web/maintenance.js';
import { startServer } from '../src/web/server.js';
import { Engine } from '../src/engine.js';
import { LOCAL_ACTOR, PUBLIC_ACTOR } from '../src/core/actor.js';

const HANGUL = /[가-힣]/;
// 옮긴 문장 하나: 한국어는 전과 같은 글자, 키는 한국어로 풀면 그 글자, 영어에는 한글이 없다.
function same(textValue, msg, korean) {
  assert.ok(isMsg(msg), `no key: ${textValue}`);
  if (korean !== undefined) assert.equal(textValue, korean);
  assert.equal(render(JSON.parse(JSON.stringify(msg)), 'ko'), textValue);
  assert.doesNotMatch(render(JSON.parse(JSON.stringify(msg)), 'en'), HANGUL, textValue);
}
const failure = async run => { try { await run(); } catch (error) { return error; } return assert.fail('no error'); };
const faultIs = async (run, korean, status) => {
  const error = await failure(run);
  same(error.message, error.msg, korean);
  if (status !== undefined) assert.equal(error.status, status);
  return error;
};
const temp = async t => { const dir = await mkdtemp(path.join(os.tmpdir(), 'rt-i18n-')); t.after(() => rm(dir, { recursive: true, force: true })); return dir; };

test('every srvother sentence has English text without Korean', () => {
  for (const [key, value] of Object.entries(CATALOGS.en).filter(([key]) => key.startsWith('srvother.'))) assert.doesNotMatch(render({ k: key, a: [2, 'b', 'c', 'd'] }, 'en'), HANGUL, key);
});

test('core checks keep their Korean sentences and carry keys', async t => {
  await faultIs(() => text('', 'name'), 'name: 값이 비어 있거나 너무 깁니다.', 400);
  await faultIs(() => integer(0, 1, 1, 5), '정수 범위: 1–5');
  await faultIs(() => directory('relative'), '절대 작업 폴더를 지정하세요.');
  await faultIs(() => requirePermission(PUBLIC_ACTOR, 'attachByPath'), '파일 경로로 첨부하는 것은 이 기기 앞에서만 할 수 있습니다.', 403);
  for (const action of RULE_NAMES.filter(name => name !== 'memoryOwner' && name !== 'capacityView')) {
    const error = await failure(() => requirePermission(action === 'pushSubscribe' ? LOCAL_ACTOR : PUBLIC_ACTOR, action));
    same(error.message, error.msg, messageOf(action));
  }
  await faultIs(() => defaultPort('join', { ROUNDTABLE_JOIN_PORT: 'x' }), 'ROUNDTABLE_JOIN_PORT 포트 값을 확인하세요(0~65535).');
  await faultIs(() => generateSelfSigned({ commonName: '', addresses: ['127.0.0.1'] }), '인증서 이름은 1~64자여야 합니다.');
  const dir = await temp(t), file = path.join(dir, 'big');
  await writePrivateFile(file, 'x'.repeat(20));
  const large = await faultIs(() => readPrivateFile(file, { maxBytes: 10 }), '파일이 너무 큽니다(10바이트 초과).', 403);
  assert.equal(render(large.msg, 'en'), 'The file is too large (over 10 bytes).');
  const store = new Store(':memory:');
  t.after(() => store.close());
  await faultIs(() => store.get('nope', 'x'), '잘못된 DB 테이블');
  await faultIs(() => store.where('runs', 'nope', 'x'), '인덱스가 없는 필드입니다.');
  await faultIs(() => pinnedRequest({ url: 'https://8.8.8.8', fingerprint: 'a'.repeat(64) }), '사설 IP의 https 주소가 필요합니다(경로·인증 정보 없이).');
});

test('a message inside another keeps its key only while it fits the length limit', () => {
  const inner = new Fault(m('srvother.tls.requestTimeout'));
  assert.ok(isMsg(errorPart(inner, 100)));
  assert.equal(errorPart(inner, 4), '요청 시');
  assert.equal(errorPart(new Error('system words'), 6), 'system');
});

test('local settings warnings follow ROUNDTABLE_LANG, also when the file itself sets it', async t => {
  const dir = await temp(t), file = path.join(dir, 'local.env');
  await writeFile(file, 'OTHER=1\n', { mode: 0o600 });
  const ko = [], en = [];
  // 언어는 시험 기기의 로케일에 기대지 않고 명시한다(2026-11-30: 영어 로케일에서 실패했다).
  loadLocalEnv({ env: { LANG: 'ko_KR.UTF-8' }, file, warn: line => ko.push(line) });
  assert.deepEqual(ko, ['로컬 설정 파일에서 ROUNDTABLE_로 시작하지 않는 항목은 무시했습니다: OTHER']);
  const byLocale = [];
  loadLocalEnv({ env: { LANG: 'en_US.UTF-8' }, file, warn: line => byLocale.push(line) });
  assert.deepEqual(byLocale, ['Ignored entries in the local settings file that do not start with ROUNDTABLE_: OTHER']);
  await writeFile(file, 'ROUNDTABLE_LANG=en\nOTHER=1\n', { mode: 0o600 });
  loadLocalEnv({ env: {}, file, warn: line => en.push(line) });
  assert.deepEqual(en, ['Ignored entries in the local settings file that do not start with ROUNDTABLE_: OTHER']);
});

test('the previous-server line is stored with its key', async t => {
  const dir = await temp(t), file = path.join(dir, 'last-run.json');
  await beginRun(file, { pid: 1, now: 1 });
  const lost = await beginRun(file, { pid: 2, now: 2 });
  same(lost.text, lost.textMsg, '이전 서버는 정상 종료 기록 없이 사라졌습니다(오류로 죽었거나 시스템이 끝냈을 수 있습니다)');
  await endRun(file, `${START_FAILED}port`, 3);
  const failed = await beginRun(file, { pid: 3, now: 4 });
  same(failed.text, failed.textMsg, '이전 서버는 오류로 멈췄습니다(error: 시작 실패 port)');
  assert.equal(render(failed.textMsg, 'en'), 'The previous server stopped on an error (error: start failed port)');
  for (const reason of [null, 'stop-command', 'signal SIGINT', 'stop']) same(String(stopMsg(reason)), stopMsg(reason));
});

test('doctor output is Korean by default and English when asked', () => {
  const input = { node: 'v20.0.0', os: 'linux', dataDir: '/data', adapters: [{ provider: 'claude', installed: false }, { provider: 'codex', installed: true, version: '1' }, { provider: 'antigravity', installed: false }, { provider: 'other', installed: false }] };
  const outputs = () => [doctorText(input), doctorText({ ...input, node: 'v24.19.0', adapters: [] })].join('\n');
  assert.match(outputs(), /원탁의 AI 설치 점검 \(모델을 부르지 않습니다\)/);
  assert.match(outputs(), /설치된 에이전트 1개\./);
  setLocale('en');
  try {
    assert.doesNotMatch(outputs(), HANGUL);
    assert.match(outputs(), /1 installed agent\./);
  } finally { setLocale('ko'); }
});

test('Access settings errors and states carry keys', async t => {
  const base = { version: 1, enabled: false, teamDomain: 'team.cloudflareaccess.com', aud: 'a'.repeat(32), emails: ['a@example.com'] };
  for (const input of [null, { ...base, extra: 1 }, { ...base, version: 2 }, { ...base, enabled: 'x' }, { ...base, teamDomain: 'x' }, { ...base, aud: 'x' }, { ...base, emails: [] },
    { ...base, emails: ['bad'] }, { ...base, emails: ['a@example.com', 'a@example.com'] }, { ...base, sessionSeconds: 1 }]) await faultIs(() => parseAccessConfig(input));
  const denied = new AccessDenied('exp');
  same(denied.message, denied.msg, '로그인이 필요합니다.');
  const keys = new AccessKeys({ teamDomain: base.teamDomain, fetch: async () => ({ keys: [] }) });
  await keys.load().catch(() => {});
  same(keys.status().error, keys.status().errorMsg, 'JWKS에 쓸 수 있는 RSA 키가 없습니다.');
  const dir = await temp(t);
  await faultIs(() => addAccessEmail(dir, 'a@example.com'), '먼저 Access를 설정하세요(auth access set).', 409);
  await faultIs(() => setAccess(dir, { teamDomain: 'x', aud: base.aud, emails: base.emails }), 'teamDomain은 "<팀이름>.cloudflareaccess.com" 형식이어야 합니다.', 400);
  await setAccess(dir, { teamDomain: base.teamDomain, aud: base.aud, emails: base.emails });
  const checked = await checkAccessKeys(dir, { fetch: async () => ({ keys: [] }) });
  same(checked.error, checked.errorMsg);
  await faultIs(() => enableAccessChecked(dir, { fetch: async () => ({ keys: [] }) }), '키 목록을 가져오지 못해 켜지 않았습니다: JWKS에 쓸 수 있는 RSA 키가 없습니다.', 409);
  await writeFile(path.join(dir, 'auth', 'access.json'), '{', { mode: 0o600 });
  const status = await readAccessStatus(dir);
  same(status.reason, status.reasonMsg);
});

test('external access: address, port and credential problems are shown with keys', async t => {
  await faultIs(() => parseOrigin('http://x'));
  await faultIs(() => preparePort({ env: {}, dataDir: '/a', operatingDir: '/b' }));
  const warned = [];
  preparePort({ env: { ROUNDTABLE_PORT: '5000' }, dataDir: '/a', connectionPort: 5001, warn: line => warned.push(line) });
  assert.match(warned[0], /^ROUNDTABLE_PORT=5000와 /);
  const dir = await temp(t), auth = path.join(dir, 'auth');
  await mkdir(auth, { mode: 0o700 });
  await writeFile(path.join(auth, 'public.json'), '{', { mode: 0o600 });
  await writeFile(path.join(auth, 'login.json'), JSON.stringify({ version: 1, users: [{ username: 'a', password: 'short' }, { username: 'a' }] }), { mode: 0o600 });
  const store = new Store(':memory:');
  const external = await new ExternalAccess({ store, dataDir: dir }).init();
  t.after(() => { external.close(); store.close(); });
  const status = await external.status({ local: true, probe: false });
  same(status.configError, status.configErrorMsg, 'public.json의 JSON 형식을 확인하세요.');
  same(status.login.reason, status.login.reasonMsg);
  assert.match(status.login.reason, /^1번째 사용자의 비밀번호가 너무 짧습니다\(12자 이상\)\. .*평문 비밀번호가 파일에 남아 있습니다/);
  await faultIs(() => external.login({ username: 'a', password: 'b', ip: '1.2.3.4' }), '외부 접속이 꺼져 있습니다.', 404);
});

test('update check reasons carry keys; the login link is masked in both languages', async () => {
  const result = await checkUpdate({ root: '/x', run: async () => { throw new Error('no'); } });
  same(result.reason, result.reasonMsg, 'git 저장소가 아니어서 확인할 수 없습니다.');
  for (const lang of ['ko', 'en']) {
    const line = render({ k: 'srvother.cli.running', a: ['http://127.0.0.1:1', 'http://127.0.0.1:1/#x=SECRET'] }, lang);
    assert.doesNotMatch(maskLogLine(line), /SECRET/);
  }
});

test('server error responses carry errorMsg, and shutdown reasons are stored with keys', async t => {
  const store = new Store(':memory:'), engine = new Engine(store);
  const web = await startServer({ store, engine, port: 0, onDiagnostic: () => {} });
  t.after(async () => { await web.close(); store.close(); });
  const call = async (url, options = {}) => { const response = await fetch(`${web.origin}${url}`, options); return [response.status, await response.json()]; };
  for (const [url, options, status, korean] of [
    ['/api/state', {}, 401, '로그인이 필요합니다. roundtable open으로 화면을 여세요.'],
    ['/nothing', {}, 404, '경로를 찾을 수 없습니다.'],
    ['/api/nothing', { headers: { Authorization: `Bearer ${web.adminToken}` } }, 404, 'API 경로를 찾을 수 없습니다.'],
    ['/api/runs/x/deliveries', { headers: { Authorization: `Bearer ${web.adminToken}` } }, 404, '목표를 찾을 수 없습니다.'],
  ]) {
    const [got, body] = await call(url, options);
    assert.equal(got, status, url);
    same(body.error, body.errorMsg, korean);
  }
  await faultIs(() => engine.session('x'), '에이전트를 찾을 수 없습니다.', 404);
  store.put('runs', { id: 'r', status: 'ready', version: 1, sessionId: 's', criteria: [], limits: {} });
  engine.beginShutdown('wait');
  const run = store.get('runs', 'r');
  same(run.reason, run.reasonMsg, '프로그램 종료: 새 작업을 중지하고 상태를 저장했습니다.');
});

test('the CLI speaks English with ROUNDTABLE_LANG=en and Korean without it', async t => {
  const dir = await temp(t);
  const run = (args, lang, locale = 'ko_KR.UTF-8') => {
    const env = { ...process.env, ROUNDTABLE_DATA_DIR: dir, ROUNDTABLE_ENV_FILE: path.join(dir, 'none.env'), ROUNDTABLE_NO_OPEN: '1' };
    delete env.ROUNDTABLE_LANG;delete env.LC_ALL;delete env.LC_MESSAGES;
    env.LANG = locale;      // 언어는 시험 기기의 로케일에 기대지 않는다
    if (lang) env.ROUNDTABLE_LANG = lang;
    return spawnSync(process.execPath, ['src/cli.js', ...args], { encoding: 'utf8', env, timeout: 30000 });
  };
  assert.match(run(['help']).stdout, /^Agent Roundtable\n {2}\.\/roundtable serve \[--no-open\] \(실행 중이면 화면만 열기\)\n {2}\.\/roundtable doctor\n {2}\.\/roundtable open/);
  assert.doesNotMatch(run(['help'], 'en').stdout, HANGUL);
  // 영어 출력의 제품 이름과 문서는 영어 README와 같다(2026-11-30).
  assert.match(run(['help'], 'en').stdout, /^Agents of the Round Table\n[\s\S]*docs\/RUNNING\.en\.md\n?$/);
  assert.equal(run(['auth', 'set-user']).stderr.trim(), '아이디를 지정하세요: auth set-user <아이디>');
  assert.equal(run(['auth', 'set-user'], undefined, 'en_US.UTF-8').stderr.trim(), 'Give a username: auth set-user <username>', 'an English locale');
  assert.equal(run(['auth', 'set-user'], 'en').stderr.trim(), 'Give a username: auth set-user <username>');
  assert.equal(run(['auth', 'access', 'add-email', 'a@example.com'], 'en').stderr.trim(), 'Set up Access first (auth access set).');
  const shown = JSON.parse(run(['auth', 'access', 'show'], 'en').stdout);
  assert.equal(shown.state, 'absent');
});
