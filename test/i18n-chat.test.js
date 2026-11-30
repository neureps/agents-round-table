import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { assertEnglish, koreanLeft } from './helpers/i18n-english.js';
import { setLocale, t } from '../public/i18n/index.js';
import { renderProjectChatHeader, renderProjectChatFeed, renderProjectChatComposer, renderChatActions, renderChatBundle } from '../public/views/render-project-chat.js';
import { renderLiveWindow } from '../public/views/render-live.js';
import { renderPreparation } from '../public/views/render-preparation.js';
import { openResumeScreen } from '../public/views/resume-navigation.js';

// 화면을 그리지 않는 파일의 DOM 자리: 선택자마다 글을 담는 가짜 요소 하나.
function fakeDom() {
  const made = new Map();
  const element = () => {
    const children = new Map(), appended = [];
    const el = { innerHTML: '', textContent: '', value: '', placeholder: '', hidden: false, disabled: false, checked: true, open: false, isConnected: true,
      dataset: {}, style: {}, classList: { add() {}, remove() {}, toggle() {}, contains: () => false }, appended,
      addEventListener() {}, setAttribute(name, value) { el[name] = value; }, removeAttribute() {}, getAttribute: () => null, hasAttribute: () => false,
      append(...items) { appended.push(...items); }, after() {}, replaceChildren() {}, inserted: [], insertAdjacentHTML(_where, html) { el.inserted.push(html); },
      querySelector(key) { if (!children.has(key)) children.set(key, element()); return children.get(key); }, querySelectorAll: () => [],
      closest: () => null, contains: () => false, matches: () => false, focus() {}, showModal() {}, close() {}, children, click() {} };
    return el;
  };
  const query = key => { if (!made.has(key)) made.set(key, element()); return made.get(key); };
  const document = { querySelector: query, querySelectorAll: () => [], getElementById: id => query('#' + id), createElement: element,
    addEventListener() {}, dispatchEvent() {}, body: element(), documentElement: element(), activeElement: null, hidden: false };
  const text = root => {
    const out = [];
    const walk = el => { out.push(el.innerHTML, ...el.inserted, el.textContent, el.placeholder, el['aria-label'] ?? ''); el.children.forEach(walk); el.appended.forEach(walk); };
    if (root) walk(root);else made.forEach(walk);
    return out.join('\n');
  };
  return { document, query, text, element };
}

const entry = (seq, value) => ({ seq, at: seq, entry: value });

test('the project chat header, feed, cards and composer are English in every state', () => {
  const participants = { coordinator: { provider: 'codex', busy: true }, worker: { provider: 'claude', goalProvider: 'codex' }, reviewer: { state: 'disconnected' } };
  const statuses = ['queued', 'running', 'claimed', 'sending', 'held', 'not_sent', 'failed', 'abandoned', 'closed', 'succeeded', 'uncertain'];
  const deliveries = statuses.map((status, i) => ({ id: 'd' + i, targetRole: i % 2 ? 'worker' : 'coordinator', status, confirmedAt: 1, reason: 'why', kind: 'user_chat',
    entries: [entry(1, { type: 'user', text: 'hello' })] }));
  deliveries.push({ id: 'x', targetRole: 'other', status: 'succeeded', kind: 'decision', decisionCard: { conclusion: 'c', reason: 'r', nextAction: 'n' }, entries: [
    entry(1, { type: 'supervisor' }), entry(2, { type: 'text', decisionJson: true, rawIncomplete: true, text: '{}' }), entry(3, { type: 'text', text: 'body', truncated: true }),
    entry(4, { type: 'tool', hidden: true }), entry(5, { type: 'tool', tool: 'Bash', target: 'ls', toolId: 'a' }), entry(6, { type: 'tool_result', toolId: 'a', code: 0, text: 'ok' }),
    entry(7, { type: 'tool', toolId: 'b' }), entry(8, { type: 'tool_result', toolId: 'b', code: 1, hidden: true }), entry(9, { type: 'tool', tool: 'Read', toolId: 'c' }),
    entry(10, { type: 'tool_result', toolId: 'c', hidden: true }), entry(11, { type: 'tool_result', error: true, text: 'bad' }), entry(12, { type: 'approval', text: 'ask' }),
    entry(13, { type: 'final', text: 'done' }), entry(14, { type: 'omitted' })] },
  { id: 'y', targetRole: 'worker', status: 'succeeded', entries: [entry(1, { type: 'text', decisionJson: true, rawUnknown: true, text: '{}' }), entry(2, { type: 'tool_result', text: 'z' })] });
  const actions = ['applied', 'pending_click', 'waiting', 'refused', 'cancelled', 'pending', 'noted', 'odd'].map(status => ({ id: status, status, summary: 's', reason: 'r' }));
  const bundles = [{ status: 'open', enriching: true }, { status: 'open' }, { status: 'superseded' }, { status: 'closed' }].map((b, i) => ({ id: 'b' + i, at: i, text: 'q', ...b }));
  const render = () => [
    ...[false, true].map(paused => renderProjectChatHeader({ participants, queuedCount: 2 }, { paused })),
    renderProjectChatHeader({ participants: { coordinator: { availability: 'uncertain' }, worker: {} } }),
    renderProjectChatFeed(deliveries, { bundles }), renderProjectChatFeed([{ id: 'z', kind: 'user_chat', chatActions: actions, entries: [] }], { tab: 'decisions' }),
    renderProjectChatFeed([]), renderChatActions(actions), ...bundles.map(renderChatBundle),
    renderProjectChatComposer({ participants }), renderProjectChatComposer({}, { sending: true }),
  ].join('\n');
  assertEnglish(render, /실시간 대화/);
  setLocale('en');
  try {
    const html = render();
    assert.doesNotMatch(html, /chat\.[a-z]/, 'no missing key is shown');
    assert.match(html, /Me → Coordinator/);
    assert.match(html, /Exit code 0/);
  } finally { setLocale('ko'); }
});

// 마지막 회신 상자(reply-summary.js)는 이 영역이 아니라서 그리지 않는다.
test('the goal run log and the remote preparation card are English', () => {
  const sessions = [{ id: 's', name: 'lead', interface: 'app' }, { id: 'w', name: 'hand' }];
  const entries = [{ type: 'text', text: 'a' }, { type: 'tool', hidden: true }, { type: 'tool', tool: 'Bash', target: 'ls' }, { type: 'tool_result', hidden: true },
    { type: 'tool_result', error: true, code: 1, text: 'x' }, { type: 'tool_result', text: 'y' }, { type: 'approval', text: 'ok?' }, { type: 'omitted', text: 'cut' }].map((value, i) => ({ seq: i, at: i, entry: value }));
  const run = { id: 'r', sessionId: 's', workerId: 'w', reviewerId: 'gone', status: 'running' };
  const render = () => [
    renderLiveWindow(run, { sessions, deliveries: [{ id: 'd', runId: 'r', sessionId: 's', status: 'running' }], entriesByDelivery: { d: entries }, state: { tab: 's', paused: true, pending: 3 } }),
    renderLiveWindow({ ...run, workerId: null, status: 'completed' }),
    renderPreparation({ id: 'p', roles: { preset: 'pair' }, intake: { spec: { constraints: 'GPU 금지' } } }).replace('GPU 금지', ''),
    renderPreparation({ id: 'p', intake: { spec: { hardware: 'ssh gpu-box' } } }),
  ].join('\n');
  assertEnglish(render, /목표 실행 기록/);
  // 제한 문구는 사양 글로 판정한다(한국어 판정식은 그대로다). 영어 사양 글의 판정은 바꾸지 않았다.
  assert.match(renderPreparation({ id: 'p', intake: { spec: { constraints: 'GPU 금지' } } }), /warning-box/);
});

test('a blocked resume is reported in English', async () => {
  const messages = [];
  const ports = (extra = {}) => ({ ui: { currentView: 'goals', selectedProject: 'p', selectedRun: null, state: { runs: [] } }, refresh: async () => {}, view() {},
    status: () => ({ resume: { runId: 'r', projectId: 'p', version: 1 } }), document: { querySelector: () => null }, toast: m => messages.push(m), scrollBy() {}, ...extra });
  const target = { runId: 'r', projectId: 'p', version: '1' };
  setLocale('en');
  try {
    await openResumeScreen(target, ports({ refresh: async () => { throw Error('x'); } }));
    await openResumeScreen(target, ports({ status: () => ({}) }));
    await openResumeScreen(target, ports());
    assert.equal(messages.length, 3);
    assert.deepEqual(koreanLeft(messages.join('<br>')), []);
  } finally { setLocale('ko'); }
});

test('the project list, goal screen, journal and memory panel are English', async context => {
  let dom = fakeDom();
  const real = dom.document;
  context.after(() => setLocale('ko'));      // 가짜 화면은 남겨 둔다: 그린 뒤의 비동기 읽기가 계속 쓴다(시험 파일마다 따로 도는 프로세스다).
  Object.assign(globalThis, { document: real, window: { addEventListener() {} }, location: { hash: '', origin: 'http://localhost' },
    fetch: async () => ({ ok: true, status: 200, headers: { get: () => null }, json: async () => ({}) }) });
  const use = () => { dom = fakeDom();real.querySelector = dom.query;real.getElementById = id => dom.query('#' + id); };
  const { ui } = await import('../public/ui.js');
  const { labels } = await import('../public/shared/format.js');
  const { renderGoals } = await import('../public/views/project/goals.js');
  const { journalText, renderJournal, openJournal } = await import('../public/views/project/journal.js');
  const { refreshMemory } = await import('../public/views/memory.js');

  const run = (id, status, extra = {}) => ({ id, status, projectId: 'p', sessionId: 's', workerId: 'w', reviewerId: 'v', goal: 'fix login', reason: 'why', iteration: 1, limits: { iterations: 3 },
    criteria: [{ status: 'passed', evidence: [{ at: 1, detail: 'checked' }] }], createdAt: 1, version: 1, ...extra });
  const state = { sessions: [{ id: 's', name: 'lead', provider: 'claude', state: 'idle', cwd: '/w' }, { id: 'w', name: 'hand', provider: 'claude', state: 'working' }, { id: 'v', name: 'eye', provider: 'codex', state: 'idle' }],
    runs: [run('a', 'paused'), run('b', 'completed'), run('c', 'stopped_hard'),
      ...['HANDOFF_CHECKPOINT_MISSING', 'HANDOFF_SOURCE_CHANGED', 'HANDOFF_TOO_LARGE', 'OTHER'].map(code => run(code, 'blocked', { handoffIssue: { code } }))],
    deliveries: [{ runId: 'a', status: 'uncertain', reason: 'lost' }], journal: [], journalStorage: { error: 'disk' },
    projects: [{ id: 'p', name: 'app', createdAt: 1, quietResume: { count: 2 }, quietMode: { enabled: true, state: 'idle' } }, { id: 'q', name: 'old', quietMode: {} }] };
  // 이 파일들이 직접 쓰는 자리만 본다(목표 카드 안의 배지처럼 다른 영역이 만드는 글은 그 영역 시험이 본다).
  const OWN = ['#project-heading', '#project-list', '#project-quiet-mode', '#goal-summary', '#work-goals-label', '#journal-storage', '#journal-title'];
  const own = () => OWN.flatMap(key => { const el = dom.query(key);return [el.innerHTML, el.textContent, el.value]; }).join('<br>');
  const draw = () => {
    const out = [];
    for (const [selected, data, remote] of [[null, state, false], ['p', state, false], ['unassigned', state, false], [null, { ...state, projects: [], runs: [run('u', 'paused', { projectId: null })] }, false], [null, { ...state, projects: [], runs: [] }, false], [null, state, true]]) {
      use();
      Object.assign(ui, { state: data, currentView: 'goals', decisions: { items: [], counts: { here: 0 } }, remoteOnly: remote, selectedProject: selected, selectedRun: null });
      renderGoals();
      out.push(own());
      if (selected === 'p') {
        out.push(...dom.query('#continuation-card').inserted, dom.query('#goal-list').innerHTML.match(/<div class="meta">[\s\S]*?<\/span><\/div>/)?.[0] ?? '');
      }
    }
    use();Object.assign(ui, { state, selectedProject: 'p', selectedRun: null, remoteOnly: false });
    renderJournal();openJournal(null);
    // 상태 이름(shared/format.js의 labels)은 이 영역이 아니라서 빼고 본다.
    const words = Object.values(labels).sort((a, b) => b.length - a.length);
    const strip = text => words.reduce((value, word) => value.split(word).join('-'), text);
    out.push(strip(journalText()), own());
    ui.state = { ...state, runs: [], journalStorage: null };renderJournal();
    out.push(journalText(), own());
    return out.join('\n');
  };
  assert.match(draw(), /첫 목표를|첫 프로젝트를 등록하세요/);
  setLocale('en');
  const english = draw();
  assert.deepEqual(koreanLeft(english), []);
  for (const expected of [/Register your first project/, /Quiet Mode record/, /Restore handoff/, /Latest handoff note/, /History file/]) assert.match(english, expected);

  // 기억 패널: 주관 기기와 다른 기기, 미리보기.
  for (const localOwner of [true, false]) {
    use();
    const host = dom.query('#project-memory');
    const reply = { items: 2, status: 'ready', nextAction: 'check', updatedAt: 1, localOwner, policy: { shareProjectMemory: true },
      connections: [{ id: 'c', name: 'tool', scopes: ['project:read', 'context:write', 'x'] }, { id: 'd', name: 'old', scopes: [], revoked: true }],
      externalProcessing: { reports: localOwner ? [{ connectionName: 'tool', status: 'accepted', receivedAt: 1 }, { connectionName: 'tool', status: 'odd', receivedAt: 1 }] : [] } };
    const preview = { hasMore: true, items: [{ kind: 'note', revision: 1, facts: [{ text: 'f' }], hypotheses: [{ text: 'h' }], changedConditions: [{ text: 'c' }], nextActions: [{ text: 'n' }],
      verification: { limitations: [] }, sourceRefs: [{ sourceType: 'run' }] }] };
    globalThis.fetch = async url => ({ ok: true, status: 200, headers: { get: () => null }, json: async () => (String(url).includes('/items') ? preview : reply) });
    refreshMemory(null);refreshMemory('p' + localOwner);
    await new Promise(resolve => setImmediate(resolve));
    await host.onclick({ target: { closest: () => ({ dataset: {}, hasAttribute: name => name === 'data-memory-preview' }) } });
    assert.match(dom.text(host), /Notes agents refer to · 2/);
    assert.deepEqual(koreanLeft(dom.text(host)), []);
  }
});

// DOM에 붙어 그리지 못한 파일: 주석을 뺀 코드에 한글이 남지 않았는지 본다. 남긴 줄은 사용자·에이전트가 쓴 글을 읽는 판정식뿐이다.
test('the screen files of this area keep no Korean text outside comments', async () => {
  const files = ['render-project-chat', 'project-chat', 'project/goals', 'project/journal', 'project/live', 'project/decisions', 'project/actions', 'project/intake-dialog',
    'intake-page', 'attachments', 'project-delete', 'project-title', 'backlog', 'resume-navigation', 'render-live', 'live', 'memory', 'render-preparation'];
  const left = [];
  for (const file of files) {
    const source = await readFile(new URL(`../public/views/${file}.js`, import.meta.url), 'utf8');
    for (const line of source.split('\n')) {
      const code = line.replace(/\/\*.*?\*\//g, '').replace(/(^|[;{}(),]\s*)\/\/.*$/, '$1').replace(/\s{2,}\/\/.*$/, '');
      if (/[가-힣]/.test(code)) left.push(`${file}: ${code.trim().slice(0, 40)}`);
    }
  }
  assert.deepEqual(left.map(item => item.split(':')[0]), ['render-preparation', 'render-preparation'], left.join('\n'));
  assert.equal(t('chat.attach.max', 5), '첨부는 5개까지입니다.');
});
