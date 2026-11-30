import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, writeFile, rm } from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { pathToFileURL } from 'node:url';
import { chromeDump } from './helpers/chrome-slot.js';

const chrome = '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';

// 실제 Chrome: 좁은 칸의 기록 파일 경로가 길어도 칸 밖으로 넘치지 않는다(넘치면 데스크톱 프로젝트 화면이 옆으로 밀렸다).
test('a long history file path wraps inside the narrow side column', async t => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'rt-journal-layout-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const ref = file => pathToFileURL(path.resolve('public', file)).href;
  const html = `<!doctype html><html lang="en"><head><meta name="viewport" content="width=device-width"><link rel="stylesheet" href="${ref('style.css')}"></head>`
    + `<body><div style="width:320px" id="column"><p id="journal-storage" class="hint">History file: /var/folders/${'a1b2c3d4'.repeat(12)}/journal.md</p></div><pre id="result">waiting</pre>`
    + `<script>const p = document.querySelector('#journal-storage'); document.querySelector('#result').textContent = JSON.stringify({ spill: p.scrollWidth - p.clientWidth });</script></body></html>`;
  const page = path.join(dir, 'page.html');
  await writeFile(page, html);
  let out;
  try {
    out = await chromeDump(chrome, ['--headless=new', '--no-sandbox', '--disable-gpu', '--allow-file-access-from-files', '--window-size=1280,900', `--user-data-dir=${dir}/profile`, '--virtual-time-budget=3000', '--dump-dom', pathToFileURL(page).href]);
  } catch (error) { if (error.code === 'ENOENT') return t.skip('Chrome unavailable'); throw error; }
  const found = out.stdout.match(/<pre id="result">(.*?)<\/pre>/s)[1].replace(/&quot;/g, '"');
  assert.deepEqual(JSON.parse(found), { spill: 0 });
});
