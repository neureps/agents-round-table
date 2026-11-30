import test from 'node:test';
import assert from 'node:assert/strict';
import { renderAutonomyCard, autonomyDraftOf, autonomyDirty } from '../public/views/render-autonomy-policy.js';
import { renderIntakePage } from '../public/views/render-intake-page.js';

// 방해금지 v2 Q2-1 화면: 접수 마지막 단계와 프로젝트 대화창이 같은 카드를 쓴다. 순수 렌더 + 컨트롤러 흐름(가짜 document·fetch).
const HARD = [{ id: 'destroy', title: '되돌릴 수 없는 파괴', text: '작업 폴더 밖의 쓰기·삭제' }, { id: 'export', title: '외부로 내보내기', text: 'git push, 배포' },
  { id: 'secret', title: '비밀·자격', text: '비밀값을 다른 곳에 쓰기' }, { id: 'billing', title: '과금 전환', text: 'API 과금 경로로 바꾸기' }];
const view = (over = {}) => ({ stored: true, editable: true, quietOn: false, hardStops: HARD, history: [],
  policy: { revision: 3, updatedAt: 1, folder: '/work/album', leadMayDecide: ['구현 방식 <b>선택</b>'], mustAsk: ['배포 여부'],
    tools: { writeInFolder: true, safeCommands: ['ls', 'cat'], testCommands: ['npm-test'] }, network: { grantIds: ['g1'] }, reviewRounds: 2, sameFailureLimit: 3, ...over.policy }, ...over.view });
const state = (over = {}) => { const v = view(over.v); return { view: v, draft: autonomyDraftOf(v), ...over.s }; };

test('the card shows editable lists, the folder write switch, the fixed hard stops and the fixed counts, with every text escaped', () => {
  const html = renderAutonomyCard(state(), { projectId: 'p1' });
  assert.match(html, /방해금지 때 총괄이 할 수 있는 일/);
  assert.match(html, /정책 3판/);
  assert.match(html, /총괄이 정해도 되는 것/);assert.match(html, /반드시 물을 것\(내가 추가\)/);
  assert.match(html, /구현 방식 &lt;b&gt;선택&lt;\/b&gt;/);assert.doesNotMatch(html, /<b>선택<\/b>/);
  assert.match(html, /data-autonomy-remove="lead" data-index="0"/);assert.match(html, /data-autonomy-remove="ask" data-index="0"/);
  assert.match(html, /data-autonomy-input="lead"/);assert.match(html, /data-autonomy-add="ask"/);
  assert.match(html, /type="checkbox" data-autonomy-write checked/);
  assert.match(html, /작업 폴더: <code>\/work\/album<\/code>/);
  for (const stop of HARD) assert.match(html, new RegExp(stop.title));
  assert.equal((html.match(/<ul class="autonomy-stops">[\s\S]*?<\/ul>/)[0].match(/<li>/g) || []).length, 4);
  assert.doesNotMatch(html.match(/<ul class="autonomy-stops">[\s\S]*?<\/ul>/)[0], /<button|<input/, 'the hard stops are read-only');
  assert.match(html, /최대 2회/);assert.match(html, /같은 실패: 3회까지/);assert.match(html, /안전 명령 2개 · 테스트 명령 1개/);assert.match(html, /허용된 접근 1개/);
  assert.match(html, /data-autonomy-save disabled/, 'nothing to save yet');
  assert.doesNotMatch(html, /방해금지 중에는 고칠 수 없습니다/);
});

test('an unsaved default is labelled, a typed sentence counts as an edit and enables save, and the switch is part of the draft', () => {
  const fresh = state({ v: { view: { stored: false }, policy: { revision: 0 } } });
  assert.match(renderAutonomyCard(fresh, { projectId: 'p1' }), /아직 저장하지 않은 기본값/);
  assert.equal(autonomyDirty(fresh), false);
  const typed = state();typed.draft.typed.ask = '결제는 묻기';
  assert.equal(autonomyDirty(typed), true);
  assert.match(renderAutonomyCard(typed, { projectId: 'p1' }), /data-autonomy-input="ask" value="결제는 묻기"/);
  assert.doesNotMatch(renderAutonomyCard(typed, { projectId: 'p1' }), /data-autonomy-save disabled/);
  const off = state();off.draft.writeInFolder = false;assert.equal(autonomyDirty(off), true);
  const removed = state();removed.draft.mustAsk = [];assert.equal(autonomyDirty(removed), true);
});

test('while quiet mode is on everything is locked and says why; the same applies when the server marks the view not editable', () => {
  for (const [s, quietOn] of [[state(), true], [state({ v: { view: { editable: false } } }), false]]) {
    s.draft.typed.lead = '적다 만 글';
    const html = renderAutonomyCard(s, { projectId: 'p1', quietOn });
    assert.match(html, /방해금지 중에는 고칠 수 없습니다. 끄고 고친 뒤 다시 켜세요/);
    assert.doesNotMatch(html.replace(/<ul class="autonomy-stops">[\s\S]*?<\/ul>/, ''), /<(?:input|button)(?![^>]*disabled)[^>]*data-autonomy-(?:input|add|remove|write|save|discard)/, 'no enabled control');
  }
});

test('loading, a failed read and a save conflict render their own state', () => {
  assert.match(renderAutonomyCard(null, { projectId: 'p1' }), /불러오는 중/);
  const failed = renderAutonomyCard({ error: '서버 오류 <x>' }, { projectId: 'p1' });
  assert.match(failed, /role="alert">서버 오류 &lt;x&gt;/);assert.match(failed, /data-autonomy-reload/);
  const conflict = renderAutonomyCard(state({ s: { error: '정책이 바뀌었습니다. 다시 불러온 뒤 고치세요.', conflict: true } }), { projectId: 'p1' });
  assert.match(conflict, /role="alert">정책이 바뀌었습니다/);assert.match(conflict, /data-autonomy-reload/);
  assert.match(renderAutonomyCard(state({ s: { saving: true } }), { projectId: 'p1' }), /저장하는 중…/);
});

test('the intake page shows the card only after the spec is confirmed and passes the loaded state through', () => {
  const project = status => ({ id: 'p1', name: 'Album', intake: { status, requirement: '요구', round: 1, questions: [], spec: {}, sources: {}, goalChoices: [], firstGoals: [] },
    quietMode: { enabled: false }, autopilot: {} });
  const confirmed = renderIntakePage(project('confirmed'), { autonomy: state() });
  assert.match(confirmed, /data-autonomy-card="p1"/);assert.match(confirmed, /<h2>방해금지<\/h2>/);
  assert.match(confirmed, /data-quiet-mode="on"[^>]*>방해금지 켜기/, 'the switch is offered next to the policy');
  assert.ok(confirmed.indexOf('<h2>방해금지</h2>') < confirmed.indexOf('data-autonomy-card'), 'the policy card sits right under the quiet switch');
  const running = project('confirmed');running.quietMode = { enabled: true, policyRevision: 1, startedAt: 1, endedAt: null, state: 'idle', idleReason: '일이 없음', generation: 1 };
  assert.match(renderIntakePage(running, { autonomy: state() }), /켜짐 · 쉬는 중/);assert.match(renderIntakePage(running, { autonomy: state() }), /data-quiet-mode="off"/);
  assert.doesNotMatch(confirmed, /작업지시서/, 'the work order is gone');
  assert.match(renderIntakePage(project('confirmed'), { autonomy: null }), /정책을 불러오는 중/);
  assert.doesNotMatch(renderIntakePage(project('review'), { autonomy: state() }), /data-autonomy-card/);
  const quiet = project('confirmed');quiet.quietMode.enabled = true;
  assert.match(renderIntakePage(quiet, { autonomy: state() }), /방해금지 중에는 고칠 수 없습니다/);
});

// ---- 컨트롤러: 가짜 document·fetch로 추가·삭제·저장·충돌을 돌린다 ----
async function controller(t) {
  const listeners = {}, requests = [];
  const slot = { innerHTML: '' }, toastEl = {};
  const cardStub = { dataset: { autonomyCard: 'p1' }, querySelectorAll: () => [] };
  const priorDocument = globalThis.document, priorFetch = globalThis.fetch, priorCSS = globalThis.CSS;
  globalThis.document = { addEventListener: (type, fn) => { (listeners[type] ||= []).push(fn); }, removeEventListener() {}, dispatchEvent: event => { for (const fn of listeners[event.type] || []) fn(event); return true; },
    querySelector: selector => selector === '#toast' ? toastEl : null, querySelectorAll: () => [], body: { append() {} }, createElement: () => ({}) };
  globalThis.CSS = { escape: value => value };
  const server = { view: view(), conflictOnNextPut: false };
  globalThis.fetch = async (endpoint, init = {}) => {
    requests.push({ endpoint, method: init.method, body: init.body ? JSON.parse(init.body) : null });
    const reply = (status, body) => ({ ok: status < 400, status, json: async () => body });
    if (init.method === 'PUT') {
      if (server.conflictOnNextPut) { server.conflictOnNextPut = false; return reply(409, { error: '정책이 바뀌었습니다. 다시 불러온 뒤 고치세요.' }); }
      const body = JSON.parse(init.body);
      server.view = view({ policy: { revision: server.view.policy.revision + 1, leadMayDecide: body.leadMayDecide, mustAsk: body.mustAsk, tools: { ...server.view.policy.tools, writeInFolder: body.tools.writeInFolder } } });
      return reply(200, { ...server.view, changed: true });
    }
    return reply(200, server.view);
  };
  t.after(() => { globalThis.document = priorDocument; globalThis.fetch = priorFetch; globalThis.CSS = priorCSS; });
  const { ui } = await import('../public/ui.js');
  ui.autonomy = {};ui.state = { projects: [{ id: 'p1', quietMode: { enabled: false } }] };ui.csrf = 'token';
  const mod = await import(`../public/views/autonomy-policy.js?case=${Math.random()}`);
  const fire = (type, target) => { for (const fn of listeners[type] || []) fn({ type, target, key: target.key, isComposing: false, preventDefault() {} }); };
  const button = (attr, extra = {}) => ({ closest: selector => selector === '[data-autonomy-card]' ? cardStub : selector === 'button' ? button(attr, extra) : null,
    hasAttribute: name => name === attr, dataset: extra, ...extra });
  const click = (attr, dataset = {}) => { const b = { dataset, hasAttribute: name => name === attr, closest: selector => selector === 'button' ? b : selector === '[data-autonomy-card]' ? cardStub : null };
    fire('click', { closest: selector => selector === '[data-autonomy-card]' ? cardStub : selector === 'button' ? b : null }); };
  const typeInto = (kind, value) => fire('input', { value, dataset: { autonomyInput: kind },
    closest: selector => selector === '[data-autonomy-card]' ? cardStub : selector === '[data-autonomy-input]' ? { value, dataset: { autonomyInput: kind } } : null });
  return { ui, mod, server, requests, slot, click, typeInto, listeners };
}

test('controller: load once, add and remove sentences in the draft, save with the shown revision and show the new revision', async t => {
  const c = await controller(t);
  await c.mod.loadAutonomy('p1');
  await c.mod.loadAutonomy('p1');      // second call is a no-op
  assert.equal(c.requests.filter(r => !r.method || r.method === 'GET').length, 1, 'read once');
  let state = c.mod.autonomyStateOf('p1');assert.equal(state.view.policy.revision, 3);
  c.typeInto('ask', '  결제는   사람이 정한다 ');c.click('data-autonomy-add', { autonomyAdd: 'ask' });
  state = c.mod.autonomyStateOf('p1');assert.deepEqual(state.draft.mustAsk, ['배포 여부', '결제는 사람이 정한다']);assert.equal(state.draft.typed.ask, '');
  c.typeInto('ask', '결제는 사람이 정한다');c.click('data-autonomy-add', { autonomyAdd: 'ask' });
  assert.match(c.mod.autonomyStateOf('p1').error, /이미 있는/);
  c.click('data-autonomy-remove', { autonomyRemove: 'lead', index: '0' });
  assert.deepEqual(c.mod.autonomyStateOf('p1').draft.leadMayDecide, []);
  c.typeInto('lead', '파일 이름');   // typed text is flushed by save
  c.click('data-autonomy-save');
  await new Promise(resolve => setTimeout(resolve, 10));
  const put = c.requests.find(r => r.method === 'PUT');
  assert.equal(put.endpoint, '/api/projects/p1/autonomy-policy');
  assert.deepEqual(put.body, { expectedRevision: 3, leadMayDecide: ['파일 이름'], mustAsk: ['배포 여부', '결제는 사람이 정한다'], readFolders: [], readExclude: [], tools: { writeInFolder: true, safeCommands: ['ls', 'cat'], testCommands: ['npm-test'] } });
  state = c.mod.autonomyStateOf('p1');assert.equal(state.view.policy.revision, 4);assert.equal(state.error ?? null, null);assert.equal(autonomyDirty(state), false);
});

test('controller: a stale save shows the conflict and offers a reload that fetches the latest; quiet mode refuses to save', async t => {
  const c = await controller(t);
  await c.mod.loadAutonomy('p1');
  c.typeInto('ask', '새 문장');c.click('data-autonomy-add', { autonomyAdd: 'ask' });
  c.server.conflictOnNextPut = true;c.click('data-autonomy-save');
  await new Promise(resolve => setTimeout(resolve, 10));
  let state = c.mod.autonomyStateOf('p1');assert.equal(state.conflict, true);assert.match(state.error, /바뀌었습니다/);assert.equal(state.view.policy.revision, 3, 'nothing was applied');
  assert.equal(state.draft.mustAsk.includes('새 문장'), true, 'the draft is kept');
  c.server.view = view({ policy: { revision: 9, mustAsk: ['서버의 최신'] } });
  c.click('data-autonomy-reload');
  await new Promise(resolve => setTimeout(resolve, 10));
  state = c.mod.autonomyStateOf('p1');assert.equal(state.view.policy.revision, 9);assert.deepEqual(state.draft.mustAsk, ['서버의 최신']);assert.equal(state.conflict ?? false, false);
  c.ui.state.projects[0].quietMode.enabled = true;
  const before = c.requests.length;c.typeInto('ask', '또 새 문장');c.click('data-autonomy-save');
  await new Promise(resolve => setTimeout(resolve, 5));
  assert.equal(c.requests.length, before, 'no request while quiet mode is on');
});

test('controller: a newer revision in the state summary reloads, but never over unsaved edits, and an equal one never loops', async t => {
  const c = await controller(t);
  await c.mod.loadAutonomy('p1', { summaryRevision: 3 });
  await c.mod.loadAutonomy('p1', { summaryRevision: 3 });
  assert.equal(c.requests.length, 1, 'same revision: no reload');
  c.server.view = view({ policy: { revision: 5 } });
  c.typeInto('lead', '쓰던 글');
  await c.mod.loadAutonomy('p1', { summaryRevision: 5 });
  assert.equal(c.mod.autonomyStateOf('p1').view.policy.revision, 3, 'unsaved edits are not overwritten');
  c.click('data-autonomy-discard');
  await c.mod.loadAutonomy('p1', { summaryRevision: 5 });
  assert.equal(c.mod.autonomyStateOf('p1').view.policy.revision, 5);
});

test('controller: a failed read is not retried by itself and the reload button retries', async t => {
  const c = await controller(t);
  let fail = true;const original = globalThis.fetch;
  globalThis.fetch = async (...args) => fail ? { ok: false, status: 500, json: async () => ({ error: '읽지 못했습니다' }) } : original(...args);
  await c.mod.loadAutonomy('p1');await c.mod.loadAutonomy('p1');
  assert.match(c.mod.autonomyStateOf('p1').error, /읽지 못했습니다/);
  fail = false;c.click('data-autonomy-reload');
  await new Promise(resolve => setTimeout(resolve, 10));
  assert.equal(c.mod.autonomyStateOf('p1').view.policy.revision, 3);
});

test('Q2-6 E: the fixed-limits area lists the pre-allowed safe and test commands as checkboxes; toggling is a draft edit and part of the save', () => {
  const v = view({ view: { toolCatalog: [{ id: 'ls', label: 'ls', group: 'read', kind: 'safe' }, { id: 'find', label: 'find', group: 'read', kind: 'safe', defaultOff: true, unmeasured: true },
    { id: 'npm-test', label: 'npm test', group: 'check', kind: 'test', defaultOff: true, warn: '폴더의 스크립트가 실행 내용을 정합니다' }] }, policy: { ...view().policy, tools: { writeInFolder: true, safeCommands: ['ls'], testCommands: [] } } });
  const draft = autonomyDraftOf(v), html = renderAutonomyCard({ view: v, draft }, { projectId: 'p1' });
  assert.match(html, /data-autonomy-tool="safe" data-id="ls" checked/);assert.match(html, /data-autonomy-tool="safe" data-id="find"(?! checked)/);assert.match(html, /미실측/);assert.match(html, /data-autonomy-tool="test" data-id="npm-test"(?! checked)/);assert.match(html, /폴더의 스크립트/);
  assert.equal(autonomyDirty({ view: v, draft }), false);draft.testCommands = ['npm-test'];assert.equal(autonomyDirty({ view: v, draft }), true, 'a checkbox is an edit');
  assert.match(renderAutonomyCard({ view: v, draft }, { projectId: 'p1', quietOn: true }).replace(/<fieldset[\s\S]*?<\/fieldset>/g, m => (/disabled/.test(m) ? 'LOCKED' : 'OPEN')), /LOCKED/, 'locked while quiet is on');
});

test('read folders: the card lists the reference folders with an add field, a typed path counts as an edit, the limit is five, and the save carries them', async t => {
  const v = view({ policy: { ...view().policy, readFolders: ['/ref/a'] } });
  const draft = autonomyDraftOf(v), html = renderAutonomyCard({ view: v, draft }, { projectId: 'p1' });
  assert.match(html, /읽기 전용 참고 폴더/);assert.match(html, /\/ref\/a/);assert.match(html, /data-autonomy-input="read"/);assert.equal(autonomyDirty({ view: v, draft }), false);
  draft.typed.read = '/ref/b';assert.equal(autonomyDirty({ view: v, draft }), true, 'a typed path is an edit');draft.typed.read = '';draft.readFolders.push('/ref/b');assert.equal(autonomyDirty({ view: v, draft }), true);
  assert.match(renderAutonomyCard({ view: v, draft }, { projectId: 'p1', quietOn: true }).replace(/<div class="autonomy-add">[\s\S]*?<\/div>/g, m => (/disabled/.test(m) ? 'LOCKED' : 'OPEN')), /LOCKED/);
  const c = await controller(t);await c.mod.loadAutonomy('p1');
  for (const path of ['/r/1', '/r/2', '/r/3', '/r/4', '/r/5', '/r/6']) { c.typeInto('read', path);c.click('data-autonomy-add', { autonomyAdd: 'read' }); }
  const state = c.mod.autonomyStateOf('p1');assert.equal(state.draft.readFolders.length, 5);assert.match(state.error, /5개까지/);
  c.click('data-autonomy-save');await new Promise(resolve => setTimeout(resolve, 10));
  assert.deepEqual(c.requests.find(r => r.method === 'PUT').body.readFolders, ['/r/1', '/r/2', '/r/3', '/r/4', '/r/5']);
});

test('R9: a typed reference folder path keeps inner spaces, is trimmed at the ends only and is cut at 300 characters', async t => {
  const c = await controller(t);await c.mod.loadAutonomy('p1');
  c.typeInto('read', '  /Users/x/My Project/data  ');c.click('data-autonomy-add', { autonomyAdd: 'read' });
  c.typeInto('read', `/${'a'.repeat(400)}`);c.click('data-autonomy-add', { autonomyAdd: 'read' });
  const list = c.mod.autonomyStateOf('p1').draft.readFolders;
  assert.equal(list[0], '/Users/x/My Project/data');assert.equal(list[1].length, 300);
});

test('hotfix: values being edited (an added reference folder, typed text, an unchecked tool) survive the periodic refresh', async t => {
  const c = await controller(t);await c.mod.loadAutonomy('p1');
  c.typeInto('read', '/ref/a');c.click('data-autonomy-add', { autonomyAdd: 'read' });c.typeInto('read', '/ref/typed-not-added');
  const state = () => c.mod.autonomyStateOf('p1');
  state().draft.writeInFolder = false;state().draft.safeCommands = state().draft.safeCommands.filter(id => id !== 'ls');
  const before = JSON.stringify([state().draft.readFolders, state().draft.typed.read, state().draft.writeInFolder, state().draft.safeCommands]);
  for (const revision of [null, 3, 4, 99]) await c.mod.loadAutonomy('p1', { summaryRevision: revision });      // 10초 상태 갱신이 부르는 경로: 고치던 내용이 있으면 덮어쓰지 않는다
  c.listeners['autonomy-policy-changed']?.forEach(fn => fn({ type: 'autonomy-policy-changed', detail: { projectId: 'p1' } }));
  assert.equal(JSON.stringify([state().draft.readFolders, state().draft.typed.read, state().draft.writeInFolder, state().draft.safeCommands]), before, 'the edits are still there');
  const html = c.mod.autonomyCardHtml('p1');
  assert.match(html, /\/ref\/a/);assert.match(html, /value="\/ref\/typed-not-added"/);
});
