import test from 'node:test';
import assert from 'node:assert/strict';
import { createClicks } from '../public/lib/actions.js';

const el = dataset => ({ dataset, disabled: false });

test('F5 actions: rules run in registration order, only the first match runs, and an unmatched element is reported', async () => {
  const log = [];
  const clicks = createClicks('t1')
    .on('t1-a', e => e.dataset.a === '1', () => { log.push('a'); })
    .on('t1-any', e => Boolean(e.dataset.a), () => { log.push('any'); });
  assert.equal(await clicks.handle(el({ a: '1' })), true);
  assert.equal(await clicks.handle(el({ a: '2' })), true);
  assert.equal(await clicks.handle(el({})), false);
  assert.deepEqual(log, ['a', 'any']);
  assert.deepEqual(clicks.keys(), ['t1-a', 't1-any']);
});

test('F5 actions: an error from a rule reaches the caller; registering the same key twice warns', async () => {
  const warnings = [], original = console.warn;
  console.warn = message => warnings.push(message);
  try {
    const clicks = createClicks('t2').on('t2-x', () => true, () => { throw new Error('boom'); });
    createClicks('t3').on('t2-x', () => true, () => {});
    await assert.rejects(clicks.handle(el({})), /boom/);
  } finally { console.warn = original; }
  assert.equal(warnings.length, 1);
  assert.match(warnings[0], /t2-x/);
});

test('F5 devices: the device screen rules keep the old order (found, choose, edit-name, invite/forget, rediscover, connect-found, setup/start, host-setup, reset-joined, probe, the rest)', async () => {
  globalThis.document = { addEventListener() {}, querySelector: () => null };
  globalThis.location = { hash: '', pathname: '/', search: '' };
  globalThis.sessionStorage = { getItem: () => null, setItem() {}, removeItem() {} };
  const { devicesClicks } = await import('../public/views/devices-actions.js');
  assert.deepEqual(devicesClicks.keys().map(key => key.replace(/=.*/, '')), ['data-found', 'data-devices-choose', 'data-devices-action', 'data-join-action', 'data-join-action', 'data-join-action', 'data-join-action', 'data-join-action', 'data-join-action', 'data-join-action', 'data-join-action']);
  assert.equal(await devicesClicks.handle(el({ joinAction: 'setup' })), true);      // swallowed on purpose (another handler owns it)
  assert.equal(await devicesClicks.handle(el({})), true);      // a button with no join action ends the chain, as before
});

test('F5 timetable: the rules keep the old order (range, baseline reset, reservation release, block action)', async () => {
  globalThis.document = { addEventListener() {}, querySelector: () => null };
  globalThis.location = { hash: '', pathname: '/', search: '' };
  globalThis.sessionStorage = { getItem: () => null, setItem() {}, removeItem() {} };
  const { timetableClicks } = await import('../public/views/timetable-actions.js');
  assert.deepEqual(timetableClicks.keys(), ['data-range', 'data-baseline-reset', 'data-reservation-action', 'data-block-action']);
  assert.equal(await timetableClicks.handle(el({})), false);
});

test('F5 agents: the dialog and folder rules keep the old order', async () => {
  globalThis.document = { addEventListener() {}, querySelector: () => null };
  globalThis.location = { hash: '', pathname: '/', search: '' };
  globalThis.sessionStorage = { getItem: () => null, setItem() {}, removeItem() {} };
  const { agentClicks } = await import('../public/views/agent-actions.js');
  assert.deepEqual(agentClicks.keys(), ['new-session|data-create-provider', 'refresh-connections', 'data-session-mode', 'data-session-model', 'data-edit-session', 'recover-session-creation', 'browse-session|data-browse', 'data-folder', 'select-folder']);
  assert.equal(await agentClicks.handle({ id: 'x', dataset: {} }), false);
});

test('F5 goals: the goal screen rules keep the old order', async () => {
  globalThis.window = { addEventListener() {}, location: globalThis.location };
  globalThis.document = { addEventListener() {}, querySelector: () => null };
  globalThis.location = { hash: '', pathname: '/', search: '' };
  globalThis.sessionStorage = { getItem: () => null, setItem() {}, removeItem() {} };
  const { goalClicks } = await import('../public/views/goal-actions.js');
  assert.deepEqual(goalClicks.keys(), ['data-new-goal|new-goal', 'data-run', 'back-goals', 'pause-project|resume-project', 'data-remove-criterion', 'add-criterion', 'data-run-action']);
  assert.equal(await goalClicks.handle({ id: 'x', dataset: {} }), false);
});

// 결함 7(D44): 같은 읽기가 동시에 여러 번 나가면 한 번만 보낸다(근본 원인은 core.js의 이중 그리기를 없애 고쳤다).
test('defect 7: identical apiShared reads in flight at the same time share one network request; later ones, failures, plain api() calls and POSTs are separate', async () => {
  globalThis.document = { addEventListener() {}, querySelector: () => null, getElementById: () => null };
  const calls = [], waiting = [];
  const release = (ok = true) => { while (waiting.length) waiting.pop()(ok); };
  globalThis.fetch = (url, options) => { calls.push([url, options.method]);return new Promise(resolve => { waiting.push(ok => resolve({ ok, status: ok ? 200 : 500, json: async () => (ok ? { n: calls.length } : { error: 'x' }) })); }); };
  const { api, apiShared } = await import('../public/shared/api.js');
  const a = apiShared('/projects/x/delete-check'), b = apiShared('/projects/x/delete-check'), c = apiShared('/projects/y/delete-check');
  assert.equal(calls.length, 2, 'two different endpoints, three callers');
  release();
  const [ra, rb] = await Promise.all([a, b]);
  assert.deepEqual(ra, rb);assert.notEqual(ra, rb, 'followers get their own copy');await c;
  const after = apiShared('/projects/x/delete-check');assert.equal(calls.length, 3, 'once the first has finished, a new call is a new request (always fresh)');release();await after;
  const p1 = api('/p', { a: 1 }), p2 = api('/p', { a: 1 }), g1 = api('/g'), g2 = api('/g');
  assert.equal(calls.length, 7, 'POSTs and plain api() reads are never merged');
  release();await Promise.allSettled([p1, p2, g1, g2]);
  const failing = apiShared('/fail');release(false);await assert.rejects(failing);
  const retry = apiShared('/fail');assert.equal(calls.length, 9, 'a failed read is not remembered');release();await retry;
});
test('defect 7: the release check after a state read redraws the screens only when the timetable answer changed (source order guard)', async () => {
  const { readFile } = await import('node:fs/promises');
  const core = await readFile(new URL('../public/core.js', import.meta.url), 'utf8');
  assert.match(core, /releaseBefore=JSON\.stringify\(\[ui\.releaseWaits,ui\.openReservations\]\);/);
  assert.match(core, /if\(JSON\.stringify\(\[ui\.releaseWaits,ui\.openReservations\]\)===releaseBefore\)\{[^}]*renderHome\(\);\s*return;\s*\}/);
});

// 결함 D21: 「테스트한 에이전트 만들기」 버튼이 성공해도 실패해도 계속 비활성이었다(finally에서 다시 잠갔다).
test('D21: the create-tested-agent button is unlocked after a failure and stays locked only after a success (until the next readiness check)', async () => {
  const { readFile } = await import('node:fs/promises');
  const app = await readFile(new URL('../public/app.js', import.meta.url), 'utf8');
  const block = app.slice(app.indexOf("el.id === 'create-tested-session'"), app.indexOf('if(el.dataset.invite)'));
  assert.ok(block.length > 200, 'found the handler');
  assert.match(block, /finally\{\s*el\.disabled=created;/, 'a failure unlocks the button; a success keeps it locked until the next readiness check');
  assert.doesNotMatch(block, /finally\{\s*el\.disabled=true;/);
});

// 결함 D22: 응답이 JSON이 아니면 원래 오류(상태 코드) 대신 「JSON 해석 오류」가 보였다.
test('D22: a response that is not JSON gives an error with its status, not a parse error', async () => {
  globalThis.document = { addEventListener() {}, querySelector: () => null, getElementById: () => null };
  (await import('../public/i18n/index.js')).setLocale('ko');      // 화면 언어는 시험 기기의 로케일에 기대지 않는다
  const { api } = await import('../public/shared/api.js');
  globalThis.fetch = async () => ({ ok: false, status: 502, json: async () => { throw new SyntaxError('Unexpected token < in JSON'); } });
  await assert.rejects(api('/x'), error => error.status === 502 && /502/.test(error.message) && !/JSON|Unexpected/.test(error.message));
  globalThis.fetch = async () => ({ ok: true, status: 200, json: async () => { throw new SyntaxError('Unexpected end'); } });
  await assert.rejects(api('/x'), error => /읽을 수 없습니다/.test(error.message) && !/Unexpected/.test(error.message));
  globalThis.fetch = async () => ({ ok: false, status: 409, json: async () => ({ error: '이미 처리됐습니다.', requestId: 'r1' }) });
  await assert.rejects(api('/x'), error => error.message === '이미 처리됐습니다.' && error.status === 409 && error.requestId === 'r1');
});

// 결함 D25: 대화상자가 떠 있어도 Escape가 뒤의 결정함을 닫았다.
test('D25: Escape closes the decision sheet only when no dialog is open (the dialog closes itself)', async () => {
  const { readFile } = await import('node:fs/promises');
  const app = await readFile(new URL('../public/app.js', import.meta.url), 'utf8');
  const block = app.slice(app.indexOf("document.addEventListener('keydown'"), app.indexOf('// 시트 바깥(배경)'));
  assert.match(block, /dialog\[open\]/);
  assert.match(block, /if\(document\.querySelector\('dialog\[open\]'\)\)return;[^\n]*\n\s*setMenu\(false\);\s*closeSheet\(\);/);
});

// 결함 D26: 오류 알림도 role=status로 읽혔다(오류는 alert로 바로 읽혀야 한다).
test('D26: an error toast is announced as an alert, an ordinary one as a status', async () => {
  const attrs = new Map(), el = { className: '', textContent: '', hidden: true, setAttribute: (k, v) => attrs.set(k, v), getAttribute: k => attrs.get(k) };
  globalThis.document = { addEventListener() {}, querySelector: () => el, getElementById: () => el };
  globalThis.window = { addEventListener() {} };
  const { toast } = await import('../public/shared/api.js');
  toast('저장했습니다.');
  assert.equal(attrs.get('role'), 'status');assert.equal(attrs.get('aria-live'), 'polite');
  toast('실패했습니다.', true);
  assert.equal(attrs.get('role'), 'alert');assert.equal(attrs.get('aria-live'), 'assertive');
});
