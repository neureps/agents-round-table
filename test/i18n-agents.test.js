// 에이전트 화면의 영어 표시. 배지(shared/format.js의 labels)와 시각(time)은 다른 영역이라 이 시험의 자료에서 뺀다.
import test from 'node:test';
import assert from 'node:assert/strict';
import { assertEnglish } from './helpers/i18n-english.js';
import { setLocale } from '../public/i18n/index.js';

const nodes = new Map();
const node = key => {
  if (!nodes.has(key)) nodes.set(key, { value: '', textContent: '', innerHTML: '', dataset: {}, hidden: false, open: false, showModal() {}, reset() {}, scrollIntoView() {}, querySelector: () => null, options: [] });
  return nodes.get(key);
};
globalThis.document = { addEventListener() {}, querySelector: node, querySelectorAll: () => [], getElementById: () => null };
globalThis.location = { hash: '', pathname: '/', search: '', origin: 'http://localhost' };
globalThis.sessionStorage = { getItem: () => null, setItem() {}, removeItem() {} };
const view = await import('../public/views/sessions.js');
const { ui } = await import('../public/ui.js');
const { modelCallLabel, sessionProjects, route } = await import('../public/views/render-agent-list.js');
const { terminalButton } = await import('../public/views/render-terminal.js');
const { AGENT_STATE_NAMES } = await import('../public/shared/labels.js');
const { createSessionDetail } = await import('../public/controllers/session-detail.js');
const { updateAgentRows } = await import('../public/views/session-list.js');

const base = { id: 'session-id-1', instance: 'instance-1', name: 'worker one', provider: 'claude', role: 'actor', state: 'x', cwd: '/work/app', mode: 'read-only', authMode: 'subscription', transport: 'managed' };
const sessions = [
  base,
  { ...base, role: 'unknown', mode: 'workspace-write', authMode: 'api', nativeId: 'abcdefgh-1', identitySource: 'self_report', connectionTest: { status: 'running', phase: 'preflight' } },
  { ...base, nativeId: 'abcdefgh-1', connectionTest: { status: 'running', phase: 'response', modelCalls: 1 } },
  { ...base, connectionTest: { status: 'running', phase: 'resume' } },
  { ...base, connectionTest: { status: 'running', phase: 'other' } },
  { ...base, connectionTest: { status: 'failed' } },
  { ...base, state: 'idle', model: 'claude-opus-5-5', effort: 'high', connectionTest: { status: 'succeeded', reason: 'ok', readiness: { checkedAt: 0, checks: [
    { id: 'roundtrip', label: 'reply', status: 'unknown' }, { id: 'login', label: 'login', status: 'unknown' }, { id: 'a', label: 'a', status: 'blocked', detail: 'd', action: 'n' }, { id: 'b', label: 'b', status: 'odd', detail: 'd' }] } } },
  { ...base, state: 'disconnected', nativeId: 'abcdefgh-1', connectionTest: { status: 'succeeded' } },
  { ...base, interface: 'app', appUrl: 'https://example.test/a' },
  { ...base, connection: 'app-server', provider: 'codex', role: 'custom' },
  ...['registered', 'waiting', 'expired', 'needs_invite', undefined].map(status => ({ ...base, transport: 'mailbox', registration: { status } })),
];

// 상태 배지와 선택지의 상태 이름은 shared/format.js의 labels(읽을 때 한 번 만든 표)라 영어 검사에서 지운다.
const stateNames = Object.values(AGENT_STATE_NAMES);
const withoutStateNames = text => stateNames.reduce((value, name) => value.split(name).join(''), text);
test('agent cards, options, edit reasons and connection texts are English', () => {
  assertEnglish(() => withoutStateNames((() => {
    ui.state = { sessions, runs: [], deliveries: [], projects: [], platform: { os: 'darwin' } };
    return [...sessions.flatMap(s => [view.sessionCard(s), view.optionText(s), view.sessionRoute(s), view.sessionModelText(s), view.manualStatus(s), view.connectionDetails(s), view.sessionEditReason(s)]),
      view.sessionModelText({ provider: 'claude' }), view.sessionModelText({ provider: 'claude', effort: 'low' }), view.sessionEditReason(undefined),
      view.sessionEditReason({ ...base, provider: 'codex', interface: 'app', state: 'working' }),
      view.renderReadiness({ checkedAt: 0, checks: [] }), modelCallLabel({}), modelCallLabel({ modelCalls: 2 }),
      sessionProjects('s', { runs: [{ sessionId: 's', status: 'running', projectId: 'gone' }] })[0].name,
      terminalButton({ ...base, state: 'terminal' }), terminalButton({ ...base, state: 'idle', nativeId: '01234567-0123-0123-0123-0123456789ab' }, { os: 'darwin' })].join('\n');
  })()), /직접 확인 필요[\s\S]*원탁의 AI로 돌려주기/);
});

test('pending delivery and open goal reasons are English apart from the shared status name', () => {
  const s = { ...base, provider: 'codex', interface: 'app', state: 'idle' };
  assertEnglish(() => {
    ui.state = { sessions: [s], deliveries: [{ sessionId: s.id, status: 'queued' }], runs: [] };
    const first = view.sessionEditReason(s);
    ui.state = { sessions: [s], deliveries: [], runs: [{ sessionId: s.id, status: 'running' }] };
    // 괄호 안 상태 이름은 shared/format.js의 labels(읽을 때 한 번 만든 표)라 지운다.
    return [first, view.sessionEditReason(s)].join('\n').replace(/\([^)]*\)/g, '');
  }, /먼저 확인하세요[\s\S]*수정하세요/);
});

test('session dialogs, adapters and registration text are English', async () => {
  const s = { ...base, provider: 'codex', connection: 'app-server', registration: {}, interface: 'cli', revision: 1 };
  const draw = () => {
    nodes.clear();
    ui.state = { sessions: [s], runs: [], deliveries: [], projects: [], helperPath: '/h/helper', adapters: [{ provider: 'codex', installed: true, reason: 'r', existing: 'e', app: 'a', remote: 'm' }, { provider: 'gemini', reason: 'r' }] };
    const out = [];
    node('#work-mode').value = 'general';view.updateSessionOptions();out.push(node('#existing-session').innerHTML, node('#task-working-folder').textContent, node('#worker-session').innerHTML, node('#reviewer-session').innerHTML);
    node('#work-mode').value = 'lead';view.updateSessionOptions();out.push(node('#existing-session').innerHTML);
    ui.appConnections = [];
    for (const connection of ['app-server', 'desktop']) { node('#session-provider').value = 'codex';node('#session-connection').value = connection;view.sessionProviderStatus();out.push(node('#session-provider-status').textContent, node('#session-route-hint').textContent); }
    ui.editingSessionId = s.id;
    for (const connection of ['app-server', 'desktop']) { node('#session-edit-connection').value = connection;view.editSessionConnection();out.push(node('#session-edit-status').textContent); }
    s.connection = 'desktop';node('#session-edit-connection').value = 'desktop';view.editSessionConnection();out.push(node('#session-edit-status').textContent);s.connection = 'app-server';
    view.editSession(s.id);out.push(node('#session-edit-binding').textContent);
    ui.models = { codex: { models: [], efforts: [] } };view.openSessionModel(s.id);out.push(node('#session-model-field').innerHTML, node('#session-model-help').innerHTML, node('#session-effort').innerHTML);
    view.renderAdapters();out.push(node('#adapter-list').innerHTML);
    for (const [expiresAt, status] of [[Date.now() + 5000, 'waiting'], [0, 'waiting']]) {
      view.registration({ session: { ...s, instance: 'i' }, code: 'c', expiresAt });out.push(node('#registration-target').textContent, node('#registration-prompt').textContent, node('#registration-status').textContent);
    }
    ui.registrationDraft = { sessionId: s.id, instance: 'old', expiresAt: 0 };s.registration = { status: 'registered' };s.instance = 'new';view.updateRegistrationStatus();out.push(node('#registration-status').textContent);s.registration = {};
    return out.join('\n');
  };
  assertEnglish(draw, /수동 등록해주세요[\s\S]*등록 성공/);
});

function fakeElement() {
  const handlers = {};
  return { handlers, dataset: {}, textContent: '', innerHTML: '', hidden: false, open: false, disabled: false, isConnected: false,
    addEventListener(name, fn) { handlers[name] = fn; }, removeEventListener() {}, querySelector: () => null, focus() {}, scrollIntoView() {} };
}
test('the delete box is English, and the app connection button is chosen by the route code', async () => {
  assert.deepEqual([{ interface: 'app', transport: 'managed' }, { connection: 'app-server', interface: 'app', transport: 'managed' }, { transport: 'managed' }, {}].map(route.kind), ['app', 'server', 'managed', 'mailbox']);
  const run = async (session, found) => {
    const elements = new Map(), get = key => { if (!elements.has(key)) elements.set(key, fakeElement()); return elements.get(key); };
    const documentFake = fakeElement(), ui = { state: { sessions: [session], projects: [{ id: 'p', name: 'app' }] } };
    const api = async () => { if (!found) throw new Error('x'); return found; };
    const detail = createSessionDetail({ document: documentFake, window: { scrollY: 0, scrollTo() {} }, $: get, ui, api, toast() {}, refresh: async () => {}, esc: x => x, sessionCard: () => '', updateSessionCard() {}, providerLabels: {} });
    documentFake.handlers.click({ target: { closest: () => ({ dataset: { sessionDetail: session.id } }) } });
    await new Promise(resolve => setTimeout(resolve, 5));
    detail.dispose();
    return `${get('#session-delete-reasons').innerHTML}${get('#session-delete-reasons').textContent}\n${get('#session-delete-open').textContent}`;
  };
  const found = { canDelete: false, blockers: [{ reason: 'r1', projectId: 'p' }, { reason: 'r2', projectId: 'p' }] };
  const draw = async () => [await run({ id: 'a', interface: 'app', transport: 'managed' }, found), await run({ id: 'b', transport: 'managed' }, { canDelete: true, blockers: [] }), await run({ id: 'c' }, null)].join('\n');
  const korean = await draw();
  assert.match(korean, /연결 등록 삭제[\s\S]*에이전트 등록 삭제[\s\S]*삭제 가능 여부를 확인하지 못했습니다/);
  setLocale('en');
  try {
    const english = await draw();
    assert.doesNotMatch(english, /[가-힣]/);
    assert.match(english, /Delete connection registration[\s\S]*Delete agent registration/);
  } finally { setLocale('ko'); }
});

test('agent list rows are English', () => {
  assertEnglish(() => {
    const made = [];
    globalThis.document.createElement = () => { const children = {}; const el = { dataset: {}, textContent: '', querySelector: key => (children[key] ||= { dataset: {}, textContent: '' }), children }; made.push(el); return el; };
    const container = { firstElementChild: null, querySelectorAll: () => [], querySelector: () => null, insertBefore() {}, append() {} };
    updateAgentRows(container, []);
    updateAgentRows(container, [{ id: 'a', name: 'n', meta: 'm', usage: '' }]);
    return made.map(el => el.textContent + (el.children.button?.textContent || '')).join('\n');
  }, /등록된 에이전트가 없습니다[\s\S]*상세 보기/);
});

test('connection list, folder list, detect error and terminal messages are English', async () => {
  const toasts = [], armed = [];
  const { createTerminalController } = await import('../public/views/terminal.js');
  const reply = body => ({ ok: true, status: 200, headers: { get: () => 'application/json' }, json: async () => body, text: async () => JSON.stringify(body) });
  const draw = async () => {
    nodes.clear();toasts.length = 0;armed.length = 0;
    ui.state = { sessions: [], runs: [], deliveries: [] };
    globalThis.fetch = async url => reply(String(url).includes('app-connections')
      ? [{ provider: 'codex', connection: 'desktop', connected: true, reason: 'r' }, { provider: 'claude', connection: 'remote-control', reason: 'r' }]
      : { parent: '/p', cwd: '/p/a', folders: [{ path: '/p/a/b', name: 'b' }] });
    await view.refreshConnections();await view.browseFolder('/p/a');
    globalThis.fetch = async () => ({ ...reply({ error: 'offline' }), ok: false, status: 500 });
    await view.refreshDetect(true);
    const buttons = [{ terminalOpen: 'a' }, { terminalRelease: 'b' }, { reconnect: 'c' }].map(dataset => ({ dataset, textContent: '', setAttribute(name, value) { armed.push(value); }, removeAttribute() {}, querySelector: () => null, getBoundingClientRect: () => ({ left: 0 }) }));
    let click;
    const controller = createTerminalController({ document: { addEventListener(name, fn) { click = fn; }, removeEventListener() {}, querySelectorAll: () => [] }, api: async () => ({}), refresh: async () => {}, toast: text => toasts.push(text), businessDisabled: () => false, setTimer: () => 1, clearTimer() {} });
    for (const button of [buttons[0], buttons[1], buttons[1], buttons[2]]) await click({ target: { closest: () => button } });
    controller.dispose();
    return [node('#app-connections').innerHTML, node('#folder-list').innerHTML, node('#detect-list').innerHTML, ...toasts, ...armed, ...buttons.map(b => b.dataset.armedLabel || '')].join('\n');
  };
  const korean = await draw();
  assert.match(korean, /새 에이전트 만들기[\s\S]*상위 폴더[\s\S]*에이전트를 확인하지 못했습니다[\s\S]*터미널에서 열었습니다/);
  setLocale('en');
  try { assert.doesNotMatch(await draw(), /[가-힣]/); } finally { setLocale('ko'); }
});
