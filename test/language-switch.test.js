import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, writeFile, rm, cp } from 'node:fs/promises';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { pathToFileURL } from 'node:url';
import { chromeDump } from './helpers/chrome-slot.js';
import { detectLocale, keepLocale } from '../public/i18n/index.js';
import { readSaved, SWITCH_KEY } from '../public/lib/language-switch.js';

const chrome = '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';

// 「한 / EN」 단추: 주소의 ?lang=이 저장값보다 앞서므로 단추는 그것을 지운다. 쓰던 입력은 화면을 다시 열어도 남는다.
test('?lang= wins over the saved choice, and choosing a language removes it from the address', () => {
  assert.equal(detectLocale({ search: '?lang=en', saved: 'ko', languages: ['ko-KR'] }), 'en');
  assert.equal(detectLocale({ search: '', saved: 'ko', languages: ['en-US'] }), 'ko');
  const before = globalThis.location, kept = new Map();
  globalThis.location = new URL('http://127.0.0.1:4317/?lang=en&x=1#project/a');
  globalThis.localStorage = { setItem: (k, v) => kept.set(k, v), removeItem: k => kept.delete(k) };
  try {
    assert.equal(keepLocale('ko'), 'http://127.0.0.1:4317/?x=1#project/a');
    assert.deepEqual([...kept.values()], ['ko']);
  } finally { globalThis.location = before;delete globalThis.localStorage; }
});
test('the saved screen is read once and removed', () => {
  const box = new Map([[SWITCH_KEY, '{"view":"goals"}']]), storage = { getItem: k => box.get(k) ?? null, removeItem: k => box.delete(k) };
  assert.deepEqual(readSaved(storage), { view: 'goals' });
  assert.equal(readSaved(storage), null);
});
test('the top bar has the language buttons with a two-language name and note', () => {
  const html = readFileSync(new URL('../public/index.html', import.meta.url), 'utf8');
  assert.match(html, /id="language-toggle"[^>]*aria-label="Language: English · 언어: 한국어"/);
  assert.match(html, /에이전트 답 언어는 프로젝트 관리에서 정합니다\.&#10;This changes the screen language only\./);
});
test('typed text and choices come back on a redrawn screen; passwords and files are not kept', async t => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'rt-lang-switch-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  await cp('public/lib/language-switch.js', path.join(dir, 'switch.mjs'));
  const module = readFileSync(path.join(dir, 'switch.mjs'), 'utf8').replace(/^export /gm, '');
  const form = `<input id="name"><input type="password" id="pw"><input type="file" id="f"><select id="pick"><option value="a" selected>a</option><option value="b">b</option></select>`
    + `<input type="checkbox" id="box"><div id="chat"><textarea data-chat-input></textarea></div><div id="cards"><div data-item="7"><textarea data-intake-text="q1"></textarea></div></div><input id="untouched" value="same">`;
  const html = `<!doctype html><body><div id="root">${form}</div><pre id="result">waiting</pre><script>${module}
    const root = document.querySelector('#root'), q = s => root.querySelector(s);
    q('#name').value = 'Ada'; q('#pw').value = 'secret'; q('#pick').value = 'b'; q('#box').checked = true; q('[data-chat-input]').value = 'half a message'; q('[data-intake-text]').value = 'my answer';
    const saved = captureInputs(document);
    root.innerHTML = ${JSON.stringify(form)};
    let events = 0; root.addEventListener('input', () => events++);
    const lateChat = q('[data-chat-input]'); lateChat.disabled = true;
    setTimeout(() => { lateChat.disabled = false; }, 50);
    restoreInputs(document, { inputs: saved }, { tries: 20, wait: () => new Promise(r => setTimeout(r, 20)) }).then(left => {
      document.querySelector('#result').textContent = JSON.stringify({ left, kept: saved.length, secret: JSON.stringify(saved).includes('secret'), events,
        values: [q('#name').value, q('#pw').value, q('#pick').value, q('#box').checked, q('[data-chat-input]').value, q('[data-intake-text]').value, q('#untouched').value] });
    });
  </script></body>`;
  const page = path.join(dir, 'page.html');
  await writeFile(page, html);
  let out;
  try {
    out = await chromeDump(chrome, ['--headless=new', '--no-sandbox', '--disable-gpu', `--user-data-dir=${dir}/profile`, '--virtual-time-budget=5000', '--dump-dom', pathToFileURL(page).href]);
  } catch (error) { if (error.code === 'ENOENT') return t.skip('Chrome unavailable'); throw error; }
  const found = JSON.parse(out.stdout.match(/<pre id="result">(.*?)<\/pre>/s)[1].replace(/&quot;/g, '"'));
  assert.deepEqual(found, { left: 0, kept: 5, secret: false, events: 5, values: ['Ada', '', 'b', true, 'half a message', 'my answer', 'same'] });
});
