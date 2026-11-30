import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, writeFile, rm } from 'node:fs/promises';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { chromeDump } from './helpers/chrome-slot.js';
import path from 'node:path';
import os from 'node:os';
import { pathToFileURL } from 'node:url';

const exec = promisify(execFile), chrome = '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';

// 실제 브라우저에서: 숨겨 그려진 입력칸을 다시 보이게 한 뒤에 포커스·선택(방향 포함)·값이 새 칸에 돌아와야 한다(결정함의 글칸이 쓰는 순서).
test('F6 region in a real browser: after a redraw the new keyed box has the value, the selection with its direction and the focus, even when its wrapper is revealed after drawing', async t => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'rt-region-browser-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const module = pathToFileURL(path.resolve('public/lib/region.js')).href;
  const html = `<!doctype html><body><pre id="result">waiting</pre><div id="panel"></div><script type="module">
  import { paint, refocus } from ${JSON.stringify(module)};
  const panel = document.querySelector('#panel'), markup = '<div data-decision-field hidden><textarea data-k="decision-text:one"></textarea></div>';
  paint(panel, markup);
  panel.querySelector('[data-decision-field]').hidden = false;
  const old = panel.querySelector('textarea');
  old.focus(); old.value = '가짜 수정 지시 문장입니다'; old.setSelectionRange(9, 12, 'backward');
  panel.dataset.html = 'stale';
  const wasOpen = !panel.querySelector('[data-decision-field]').hidden;
  paint(panel, markup, { around: draw => { draw(); if (wasOpen) panel.querySelector('[data-decision-field]').hidden = false; refocus(panel); } });
  const now = panel.querySelector('textarea');
  document.querySelector('#result').textContent = JSON.stringify({ newNode: now !== old, active: document.activeElement === now, start: now.selectionStart, end: now.selectionEnd, direction: now.selectionDirection, value: now.value });
  </script></body>`;
  const file = path.join(dir, 'fixture.html');
  await writeFile(file, html);
  let out;
  try {
    out = await chromeDump(chrome, ['--headless=new', '--no-sandbox', '--disable-gpu', '--allow-file-access-from-files', `--user-data-dir=${dir}/profile`, '--virtual-time-budget=5000', '--dump-dom', pathToFileURL(file).href]);
  } catch (error) { if (error.code === 'ENOENT') return t.skip('Chrome unavailable'); throw error; }
  const result = JSON.parse(out.stdout.match(/<pre id="result">(.*?)<\/pre>/s)[1].replace(/&quot;/g, '"'));
  assert.deepEqual(result, { newNode: true, active: true, start: 9, end: 12, direction: 'backward', value: '가짜 수정 지시 문장입니다' });
});

// 결함 D23(실제 Chrome): 다시 그려도 자동 진행 예산(접힘·값·커서)과 결정 카드의 눌러 둔 선택 버튼 포커스가 남는다.
test('D23 in a real browser: the autopilot budget fold, its typed value and focus, and the focused decision option button survive a redraw of the region', async t => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'rt-region-d23-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const ref = file => pathToFileURL(path.resolve('public', file)).href;
  const html = `<!doctype html><body><pre id="result">waiting</pre><div id="auto"></div><div id="cards"></div><script type="module">
  import { paint } from ${JSON.stringify(ref('lib/region.js'))};
  import { renderAutopilotCard } from ${JSON.stringify(ref('views/render-autopilot.js'))};
  import { renderDecisionCards } from ${JSON.stringify(ref('views/render-decisions.js'))};
  const auto = document.querySelector('#auto'), cards = document.querySelector('#cards');
  const project = { id: 'p1', intake: { status: 'confirmed' }, autopilot: { mode: 'auto', budget: { rounds: 3 }, budgetBase: {} } };
  const decisions = [{ id: 'd1', kind: 'decision', here: true, title: '결정', options: [{ id: 'a', label: 'A', text: 'none' }, { id: 'b', label: 'B', text: 'none' }] }];
  const draw = () => { paint(auto, '<details class="advanced-fold" data-adv="work-autopilot" open><summary>자동 진행과 한도</summary>' + renderAutopilotCard(project) + '</details>', { folds: true }); paint(cards, renderDecisionCards(decisions, {})); };
  draw();
  const fold = auto.querySelector('[data-k="auto-budget-fold"]'), rounds = auto.querySelector('[data-k="auto-budget:rounds"]'), optionB = cards.querySelector('[data-k="decision-option:d1:b"]');
  fold.open = true; rounds.focus(); rounds.value = '12345';      // number inputs have no caret API, so the value and the focus are what is kept
  const spare = { fold, rounds, optionB };
  auto.dataset.html = 'stale'; draw();      // the same redraw the goal screen does every state read
  const fold2 = auto.querySelector('[data-k="auto-budget-fold"]'), rounds2 = auto.querySelector('[data-k="auto-budget:rounds"]');
  const result = { newNodes: fold2 !== spare.fold && rounds2 !== spare.rounds, foldOpen: fold2.open, value: rounds2.value, focus: document.activeElement === rounds2 };
  const b1 = cards.querySelector('[data-k="decision-option:d1:b"]'); b1.focus();
  cards.dataset.html = 'stale'; draw();
  const b2 = cards.querySelector('[data-k="decision-option:d1:b"]');
  result.button = { newNode: b2 !== b1, focus: document.activeElement === b2 };
  document.querySelector('#result').textContent = JSON.stringify(result);
  </script></body>`;
  const file = path.join(dir, 'fixture.html');
  await writeFile(file, html);
  let out;
  try {
    out = await chromeDump(chrome, ['--headless=new', '--no-sandbox', '--disable-gpu', '--allow-file-access-from-files', `--user-data-dir=${dir}/profile`, '--virtual-time-budget=5000', '--dump-dom', pathToFileURL(file).href]);
  } catch (error) { if (error.code === 'ENOENT') return t.skip('Chrome unavailable'); throw error; }
  const result = JSON.parse(out.stdout.match(/<pre id="result">(.*?)<\/pre>/s)[1].replace(/&quot;/g, '"'));
  assert.deepEqual(result, { newNodes: true, foldOpen: true, value: '12345', focus: true, button: { newNode: true, focus: true } });
});
