import test from 'node:test';
import assert from 'node:assert/strict';

globalThis.localStorage = { getItem: () => null, setItem() {} };
const { paint, snapshot, restore } = await import('../public/lib/region.js');

// 가짜 영역: innerHTML을 다시 쓰면 자식이 새로 만들어진다.
function region(build) {
  const el = { dataset: {}, nodes: [], tagName: 'DIV', querySelectorAll(selector) { return selector === '[data-k]' ? this.nodes.filter(node => node.dataset.k) : []; } };
  Object.defineProperty(el, 'innerHTML', { set(html) { this.nodes = build(html); }, get() { return ''; } });
  return el;
}
const input = (k, value = '') => ({ dataset: { k }, tagName: 'INPUT', type: 'text', value, selectionStart: 0, selectionEnd: 0, focus() { this.focused = true; }, setSelectionRange(a, b) { this.selectionStart = a; this.selectionEnd = b; } });
const details = (k, open = false) => ({ dataset: { k }, tagName: 'DETAILS', open });
const box = (k, checked = false) => ({ dataset: { k }, tagName: 'INPUT', type: 'checkbox', checked, value: 'on' });

test('F6 region: the same html is skipped; a new html is drawn and remembered', () => {
  let draws = 0;
  const el = region(() => { draws++; return []; });
  assert.equal(paint(el, '<a>'), true);
  assert.equal(paint(el, '<a>'), false);
  assert.equal(paint(el, '<b>'), true);
  assert.equal(draws, 2);
  assert.equal(el.dataset.html, '<b>');
});

test('F6 region: typed text, selection, focus, checkbox and an opened details survive a redraw when they carry data-k; unkeyed inputs show the new value', () => {
  const el = region(() => [input('name', 'server'), details('more', false), box('agree', false), { dataset: {}, tagName: 'INPUT', type: 'text', value: 'server-plain' }]);
  paint(el, 'v1');
  const [name, more, agree, plain] = el.nodes;
  name.value = 'typed by the user'; name.selectionStart = 3; name.selectionEnd = 7; more.open = true; agree.checked = true; plain.value = 'typed too';
  const active = name;
  const states = snapshot(el, active);
  assert.equal(states.length, 3);
  // paint() reads document.activeElement; pass it through the global for this call
  globalThis.document = { activeElement: active };
  paint(el, 'v2');
  const [name2, more2, agree2, plain2] = el.nodes;
  assert.equal(name2.value, 'typed by the user');
  assert.equal(name2.selectionStart, 3);
  assert.equal(name2.selectionEnd, 7);
  assert.equal(name2.focused, true);
  assert.equal(more2.open, true);
  assert.equal(agree2.checked, true);
  assert.equal(plain2.value, 'server-plain');
  delete globalThis.document;
});

test('F6 region: a keyed input that disappears from the new html is simply dropped', () => {
  let round = 0;
  const el = region(() => (++round === 1 ? [input('a', 'x'), input('b', 'y')] : [input('b', 'new')]));
  paint(el, 'v1');
  el.nodes[0].value = 'typed a'; el.nodes[1].value = 'typed b';
  paint(el, 'v2');
  assert.equal(el.nodes.length, 1);
  assert.equal(el.nodes[0].value, 'typed b');
  restore(el, []);
});

test('F6 region: around() wraps the drawing: what the caller saved before draw() can be put back after it, and nothing runs when the html is the same', () => {
  const order = [];
  const el = region(() => { order.push('drawn'); return []; });
  assert.equal(paint(el, 'a', { around: draw => { order.push('save'); draw(); order.push('restore'); }, after: () => order.push('after') }), true);
  assert.deepEqual(order, ['save', 'drawn', 'restore', 'after']);
  assert.equal(paint(el, 'a', { around: () => order.push('never') }), false);
  assert.equal(order.includes('never'), false);
});

test('F6 decisions: every free-text box of a decision card carries data-k with the decision id, so the region keeps its text, caret, direction and focus (without scrolling) across the 10-second redraw', async () => {
  const { renderDecisionCards } = await import('../public/views/render-decisions.js');
  const item = (id, text) => ({ id, kind: 'decision', here: true, title: 't', options: [{ id: 'a', label: 'A', text }, { id: 'b', label: 'B' }] });
  const html = renderDecisionCards([item('one', 'optional'), item('two', 'required')], { catalog: null });
  const boxes = [...html.matchAll(/<textarea[^>]*data-decision-text="([^"]+)"[^>]*>/g)];
  assert.ok(boxes.length >= 2, 'the fixture draws text boxes');
  for (const [tag, id] of boxes) assert.match(tag, new RegExp(`data-k="decision-text:${id}"`), tag);
  const calls = [];
  const area = { dataset: { k: 'decision-text:one' }, tagName: 'TEXTAREA', value: 'hello', selectionStart: 1, selectionEnd: 4, selectionDirection: 'backward', setSelectionRange(a, b, c) { calls.push(['sel', a, b, c]); }, focus(options) { calls.push(['focus', options]); } };
  const el = region(() => [{ ...area, value: '' , setSelectionRange: area.setSelectionRange, focus: area.focus, dataset: area.dataset }]);
  el.nodes = [area];
  globalThis.document = { activeElement: area };
  paint(el, 'next');
  delete globalThis.document;
  assert.equal(el.nodes[0].value, 'hello');
  assert.deepEqual(calls, [['focus', { preventScroll: true }], ['sel', 1, 4, 'backward']]);
});

test('F7 drafts: values live in one store by scope and name; clear() drops everything, clear(scope) only that scope', async () => {
  const { drafts, SETUP_ROLES, SETUP_VALUES } = await import('../public/lib/drafts.js');
  drafts.clear();
  assert.equal(drafts.get(SETUP_ROLES, 'a'), undefined);
  const roles = drafts.set(SETUP_ROLES, 'a', { workMode: 'pair' });
  assert.equal(drafts.get(SETUP_ROLES, 'a'), roles);      // the same object: callers edit it in place
  drafts.set(SETUP_VALUES, 'a', { kind: 'new' });
  assert.deepEqual(drafts.all(SETUP_ROLES), { a: { workMode: 'pair' } });
  drafts.delete(SETUP_VALUES, 'a');
  assert.equal(drafts.has(SETUP_VALUES, 'a'), false);
  drafts.set(SETUP_VALUES, 'b', 1);
  drafts.clear(SETUP_VALUES);
  assert.equal(drafts.has(SETUP_VALUES, 'b'), false);
  assert.equal(drafts.has(SETUP_ROLES, 'a'), true);
  drafts.clear();
  assert.equal(drafts.has(SETUP_ROLES, 'a'), false);
});

// 결함 D23: 다시 그릴 때 사라지는 입력(승인 묶음 체크박스, 자동 진행 예산 입력과 접힘, 카드의 눌러 둔 버튼 포커스, 열린 모델 목록).
test('D23: approval-group checkboxes, decision option buttons and the autopilot budget inputs carry data-k so a redraw keeps them', async () => {
  const { renderDecisionCards } = await import('../public/views/render-decisions.js');
  const { renderAutopilotCard } = await import('../public/views/render-autopilot.js');
  const group = renderDecisionCards([{ id: 'g1', kind: 'approvalgroup', here: true, who: '총괄', title: 't', options: [{ id: 'accept_selected', label: '선택 허용' }],
    requests: [{ id: 'r1', tool: 'Bash', command: 'ls', always: true }, { id: 'r2', tool: 'Edit', command: 'x' }] }], {});
  for (const k of ['approval-pick:g1:r1', 'approval-pick:g1:r2', 'approval-always:g1:r1']) assert.match(group, new RegExp(`data-k="${k}"`), k);
  const card = renderDecisionCards([{ id: 'd1', kind: 'decision', here: true, title: 't', options: [{ id: 'a', label: 'A', text: 'none' }, { id: 'b', label: 'B', text: 'none' }] }], {});
  for (const k of ['decision-option:d1:a', 'decision-option:d1:b']) assert.match(card, new RegExp(`data-k="${k}"`), k);
  const auto = renderAutopilotCard({ id: 'p1', intake: { status: 'confirmed' }, autopilot: { mode: 'auto', budget: { rounds: 3 }, budgetBase: {} } });
  for (const k of ['auto-budget:rounds', 'auto-budget:goals', 'auto-budget:minutes', 'auto-budget-fold']) assert.match(auto, new RegExp(`data-k="${k}"`), k);
});
test('D23: the decision panel waits while a model list is open, and the goal screen intake card is drawn through the region (so data-k applies)', async () => {
  const { readFile } = await import('node:fs/promises');
  const decisions = await readFile(new URL('../public/views/project/decisions.js', import.meta.url), 'utf8');
  const goals = await readFile(new URL('../public/views/project/goals.js', import.meta.url), 'utf8');
  assert.match(decisions, /panel\.dataset\.html!==html&&deferWhileBusy\(renderAttention\)/);
  assert.match(goals, /paint\(intakeCard, intakeHtml/);
  assert.doesNotMatch(goals, /intakeCard\.innerHTML = intakeHtml/);
});

test('F6 records: run-detail record folds carry data-k (the region restores them); no hand-written restore list remains', async () => {
  const { readFileSync } = await import('node:fs');
  const src = name => readFileSync(new URL(`../public/views/${name}`, import.meta.url), 'utf8');
  assert.match(src('delivery-records.js'), /<details class="work-record" data-k="record:\$\{esc\(d\.id\)\}"/);
  assert.match(src('criterion-records.js'), /<details data-k="criterion:\$\{esc\(c\.id\)\}"/);
  assert.doesNotMatch(src('run.js'), /opened = \[|restoreDeliveryRecords|restoreCriterionRecords/);
  assert.match(src('run.js'), /after: el => \{ loadOpenDeliveryRecords\(el\);loadOpenCriterionRecords\(el\); \}/);
  const { criterionRecord } = await import('../public/views/criterion-records.js').catch(() => ({}));
  if (criterionRecord) assert.match(criterionRecord({ id: 'r1' }, { id: 'c1', evidence: [] }), /data-k="criterion:c1"/);
});
