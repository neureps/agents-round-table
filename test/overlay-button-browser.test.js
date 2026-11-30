import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, writeFile, rm, readFile } from 'node:fs/promises';
import { existsSync, readFileSync } from 'node:fs';
import { spawn } from 'node:child_process';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { withChromeSlot } from './helpers/chrome-slot.js';

const chrome = '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
// 실제 마우스를 올려야 :hover가 켜지므로 DevTools 프로토콜로 움직인다.
async function withPage(url, dir, run) {
  return withChromeSlot(async () => {
    const profile = path.join(dir, 'profile');
    const child = spawn(chrome, ['--headless=new', '--no-sandbox', '--disable-gpu', '--no-first-run', '--allow-file-access-from-files', '--remote-debugging-port=0', `--user-data-dir=${profile}`, '--window-size=900,700', url], { detached: true, stdio: 'ignore' });
    let socket;
    try {
      const portFile = path.join(profile, 'DevToolsActivePort');
      for (let i = 0; i < 200 && !(existsSync(portFile) && readFileSync(portFile, 'utf8').includes('\n')); i++) await sleep(100);
      const port = (await readFile(portFile, 'utf8')).split('\n')[0];
      let page;
      for (let i = 0; i < 100 && !page; i++) { page = (await (await fetch(`http://127.0.0.1:${port}/json/list`)).json()).find(t => t.type === 'page' && t.url === url); if (!page) await sleep(100); }
      socket = new WebSocket(page.webSocketDebuggerUrl);
      await new Promise((resolve, reject) => { socket.onopen = resolve; socket.onerror = reject; });
      let next = 0; const waiting = new Map();
      socket.onmessage = event => { const message = JSON.parse(event.data); waiting.get(message.id)?.(message); waiting.delete(message.id); };
      const send = (method, params = {}) => new Promise(resolve => { const id = ++next; waiting.set(id, resolve); socket.send(JSON.stringify({ id, method, params })); });
      const evaluate = async expression => (await send('Runtime.evaluate', { expression, returnByValue: true })).result.result.value;
      for (let i = 0; i < 100 && await evaluate('document.readyState') !== 'complete'; i++) await sleep(100);
      return await run({ send, evaluate });
    } finally {
      socket?.close();
      try { process.kill(-child.pid, 'SIGKILL'); } catch { /* 이미 끝남 */ }
      await sleep(200);
    }
  });
}

// 결함 134: 자리 카드를 덮는 투명 버튼이 전역 button:hover의 배경으로 칠해져, 마우스를 올리면 카드 글자가 모두 사라졌다(입력 칸의 화살표 단추도 같았다).
test('buttons that lie over content stay transparent under the mouse, in the light and the dark theme', async t => {
  if (!existsSync(chrome)) return t.skip('Chrome unavailable');
  const dir = await mkdtemp(path.join(os.tmpdir(), 'rt-overlay-'));
  t.after(() => rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }));
  const seatSource = await readFile('public/views/render-ide-shell.js', 'utf8'), fieldSource = await readFile('public/views/render-model-field.js', 'utf8');
  const classOf = (source, name) => source.match(new RegExp(`class="([^"$]*\\b${name}\\b[^"$]*)"`))[1];
  const ref = name => pathToFileURL(path.resolve(`public/${name}`)).href;
  const file = path.join(dir, 'fixture.html');
  await writeFile(file, `<!doctype html><meta charset="utf-8"><link rel="stylesheet" href="${ref('style.css')}"><link rel="stylesheet" href="${ref('ui-layouts.css')}">
<body style="margin:0;padding:20px">
<div class="roundtable-seat-card seat-lead seat-openable" style="width:260px;height:150px"><button type="button" class="${classOf(seatSource, 'seat-open')}" aria-label="a"></button><div class="seat-badge-row"><span class="seat-role">Coordinator</span></div></div>
<div style="position:relative;width:260px;margin-top:40px"><input style="width:100%;height:44px"><button type="button" class="${classOf(fieldSource, 'model-field-caret')}">▾</button></div>
<button type="button" id="plain" style="margin-top:40px">plain</button>
`);
  await withPage(pathToFileURL(file).href, dir, async ({ send, evaluate }) => {
    for (const theme of ['light', 'dark']) {
      await evaluate(`document.documentElement.dataset.theme=${JSON.stringify(theme)}`);
      for (const selector of ['.seat-open', '.model-field-caret', '#plain']) {
        const at = await evaluate(`(()=>{const r=document.querySelector(${JSON.stringify(selector)}).getBoundingClientRect();return {x:r.x+r.width/2,y:r.y+r.height/2}})()`);
        await send('Input.dispatchMouseEvent', { type: 'mouseMoved', ...at });
        await sleep(400);      // 색 전환이 끝나게
        const seen = await evaluate(`(()=>{const e=document.querySelector(${JSON.stringify(selector)});return {hover:e.matches(':hover'),background:getComputedStyle(e).backgroundColor}})()`);
        assert.equal(seen.hover, true, `${theme} ${selector} is under the mouse`);
        if (selector === '#plain') assert.notEqual(seen.background, 'rgba(0, 0, 0, 0)', `${theme}: an ordinary button still shows its hover`);
        else assert.equal(seen.background, 'rgba(0, 0, 0, 0)', `${theme} ${selector} must not paint over what lies under it`);
      }
    }
  });
});
