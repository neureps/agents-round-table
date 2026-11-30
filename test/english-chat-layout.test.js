import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, writeFile, rm } from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { pathToFileURL } from 'node:url';
import { chromeDump } from './helpers/chrome-slot.js';

const chrome = '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';

// 결함 118(실제 Chrome): 영어 대화에서 화자 이름이 낱말 중간에서 끊기지 않고, 지시 기록 카드는 전체 폭을 쓰며, 가로로 넘치지 않는다.
for (const width of [1280, 500]) {
  test(`English chat rows at ${width}px: no word is cut in the speaker column, the instruction card uses the full width, nothing overflows`, async t => {
    const dir = await mkdtemp(path.join(os.tmpdir(), 'rt-chat-layout-'));
    t.after(() => rm(dir, { recursive: true, force: true }));
    const ref = file => pathToFileURL(path.resolve('public', file)).href;
    const html = `<!doctype html><html lang="en"><head><meta name="viewport" content="width=device-width">`
      + `<link rel="stylesheet" href="${ref('style.css')}"><link rel="stylesheet" href="${ref('ui-layouts.css')}"></head>`
      + `<body data-layout="ide"><pre id="result">waiting</pre><div id="feed" class="chat-feed-box"></div><script type="module">
    import { setLocale } from ${JSON.stringify(ref('i18n/index.js'))};
    import { renderProjectChatFeed } from ${JSON.stringify(ref('views/render-project-chat.js'))};
    setLocale('en');
    const deliveries = [
      { id: 'a', kind: 'decision', targetRole: 'coordinator', status: 'succeeded', createdAt: 1, entries: [{ seq: 1, at: 1, entry: { type: 'supervisor', summary: 'Asking the Coordinator to judge completion', text: 'x' } }, { seq: 2, at: 2, entry: { type: 'final', text: 'Done' } }] },
      { id: 'b', kind: 'user_chat', targetRole: 'coordinator', status: 'succeeded', createdAt: 3, finishedAt: 4, entries: [], chatActions: [{ id: 'c1', status: 'waiting', summary: 'Reopen the statistics tool fix and correct the large file crash' }] }
    ];
    const feed = document.querySelector('#feed');
    feed.innerHTML = renderProjectChatFeed(deliveries);
    await new Promise(resolve => setTimeout(resolve, 300));
    const cut = [];
    for (const box of feed.querySelectorAll('.chat-sender, .chat-sup-badge')) {
      const node = box.firstChild;
      for (const match of node.textContent.matchAll(/[A-Za-z]+/g)) {
        const range = document.createRange(); range.setStart(node, match.index); range.setEnd(node, match.index + match[0].length);
        if (range.getClientRects().length > 1) cut.push(match[0]);
      }
    }
    const card = feed.querySelector('.chat-actions'), row = card.closest('.chat-msg');
    document.querySelector('#result').textContent = JSON.stringify({ senders: feed.querySelectorAll('.chat-sender').length > 0, cut, cardWide: card.getBoundingClientRect().width > row.getBoundingClientRect().width * 0.8,
      overflow: document.documentElement.scrollWidth > innerWidth });
    </script></body></html>`;
    const file = path.join(dir, 'fixture.html');
    await writeFile(file, html);
    let out;
    try {
      out = await chromeDump(chrome, ['--headless=new', '--no-sandbox', '--disable-gpu', '--allow-file-access-from-files', `--window-size=${width},900`, `--user-data-dir=${dir}/profile`, '--virtual-time-budget=5000', '--dump-dom', pathToFileURL(file).href]);
    } catch (error) { if (error.code === 'ENOENT') return t.skip('Chrome unavailable'); throw error; }
    const result = JSON.parse(out.stdout.match(/<pre id="result">(.*?)<\/pre>/s)[1].replace(/&quot;/g, '"'));
    assert.deepEqual(result, { senders: true, cut: [], cardWide: true, overflow: false });
  });
}

// 결함 122(실제 Chrome): 모달 창이 열려 있어도 새 버전 배너를 누를 수 있고, 닫으면 문서로 돌아간다.
test('the new version banner stays clickable while a modal dialog is open', async t => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'rt-new-version-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const ref = file => pathToFileURL(path.resolve('public', file)).href;
  const html = `<!doctype html><html><head><link rel="stylesheet" href="${ref('style.css')}"></head><body><pre id="result">waiting</pre><dialog id="d"><form><p>Check the work result</p></form></dialog><script type="module">
  import { showNewVersion } from ${JSON.stringify(ref('lib/new-version.js'))};
  const dialog = document.querySelector('#d'), tick = () => new Promise(resolve => setTimeout(resolve, 50));
  let reloads = 0;
  const show = () => showNewVersion(true, { label: 'A new version is available', reload: () => { reloads += 1; } });
  const press = () => { const box = document.getElementById('new-version').getBoundingClientRect(); const hit = document.elementFromPoint(box.left + box.width / 2, box.top + box.height / 2); if (hit?.id === 'new-version') hit.click(); return hit?.id === 'new-version'; };
  const result = {};
  show(); result.page = press();
  dialog.showModal(); await tick(); result.openedAfter = press();
  dialog.close(); await tick(); result.closed = document.getElementById('new-version').parentNode === document.body && press();
  showNewVersion(false); dialog.showModal(); show(); await tick(); result.openedBefore = press();
  result.one = document.querySelectorAll('#new-version').length; result.reloads = reloads;
  document.querySelector('#result').textContent = JSON.stringify(result);
  </script></body></html>`;
  const file = path.join(dir, 'fixture.html');
  await writeFile(file, html);
  let out;
  try {
    out = await chromeDump(chrome, ['--headless=new', '--no-sandbox', '--disable-gpu', '--allow-file-access-from-files', `--user-data-dir=${dir}/profile`, '--virtual-time-budget=5000', '--dump-dom', pathToFileURL(file).href]);
  } catch (error) { if (error.code === 'ENOENT') return t.skip('Chrome unavailable'); throw error; }
  const result = JSON.parse(out.stdout.match(/<pre id="result">(.*?)<\/pre>/s)[1].replace(/&quot;/g, '"'));
  assert.deepEqual(result, { page: true, openedAfter: true, closed: true, openedBefore: true, one: 1, reloads: 4 });
});

// 휴대폰 폭(실제 Chrome): 영어 승인 창의 완료 조건 표에서 낱말이 중간에 끊기지 않고 넘치지 않는다.
test('the verdict table of the approval dialog cuts no word at phone width', async t => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'rt-verdicts-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const ref = file => pathToFileURL(path.resolve('public', file)).href;
  const html = `<!doctype html><html lang="en"><head><link rel="stylesheet" href="${ref('style.css')}"></head><body><pre id="result">waiting</pre><div id="manual-body" style="width:300px"></div><script type="module">
  import { setLocale } from ${JSON.stringify(ref('i18n/index.js'))};
  import { renderManualBody } from ${JSON.stringify(ref('views/render-manual.js'))};
  setLocale('en');
  const criteria = [{ id: 'check', label: 'Check command passes: node --test', status: 'passed', evidence: [{ detail: 'prints count, min, max and mean for numbers in a file (68.510959ms)', hash: 'abcdef0123456789' }] },
    { id: 'decision', label: 'Check the Coordinator’s assessment of the external review and decide whether the work is complete', status: 'pending', evidence: [] }];
  const box = document.querySelector('#manual-body');
  box.innerHTML = renderManualBody({ run: { id: 'r', goal: 'g', criteria }, criterion: criteria[1] });
  await new Promise(resolve => setTimeout(resolve, 300));
  const cut = [];
  for (const cell of box.querySelectorAll('.criteria-table td, .criteria-table tbody th')) for (const node of cell.childNodes) if (node.nodeType === 3)
    for (const match of node.textContent.matchAll(/(?<![\\w.\\-])[A-Za-z]{3,18}(?![\\w.\\-])/g)) { const range = document.createRange(); range.setStart(node, match.index); range.setEnd(node, match.index + match[0].length); if (range.getClientRects().length > 1) cut.push(match[0]); }
  const table = box.querySelector('.criteria-table');
  document.querySelector('#result').textContent = JSON.stringify({ rows: box.querySelectorAll('tbody tr').length, cut, overflow: table.scrollWidth > table.clientWidth + 1 });
  </script></body></html>`;
  const file = path.join(dir, 'fixture.html');
  await writeFile(file, html);
  let out;
  try {
    out = await chromeDump(chrome, ['--headless=new', '--no-sandbox', '--disable-gpu', '--allow-file-access-from-files', '--window-size=500,900', `--user-data-dir=${dir}/profile`, '--virtual-time-budget=5000', '--dump-dom', pathToFileURL(file).href]);
  } catch (error) { if (error.code === 'ENOENT') return t.skip('Chrome unavailable'); throw error; }
  const result = JSON.parse(out.stdout.match(/<pre id="result">(.*?)<\/pre>/s)[1].replace(/&quot;/g, '"'));
  assert.deepEqual(result, { rows: 2, cut: [], overflow: false });
});
