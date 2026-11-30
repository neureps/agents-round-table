import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, writeFile, rm } from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { pathToFileURL } from 'node:url';
import { chromeDump } from './helpers/chrome-slot.js';

const chrome = '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';
// 2026-11-30 실화면: 「목표 중지」를 한 번 누르고 3~4초 뒤 두 번째를 눌렀는데 화면이 다시 그려지며 확인 대기가 풀려 있었다.
test('the armed stop button survives the goal screen being redrawn, and the second press stops that goal', async t => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'rt-stop-'));t.after(() => rm(dir, { recursive: true, force: true }));
  const ref = name => pathToFileURL(path.resolve(`public/${name}`)).href;
  const html = `<!doctype html><link rel="stylesheet" href="${ref('style.css')}"><meta charset="utf-8"><body><div id="run-detail"></div><dialog id="journal-dialog"></dialog><pre id="result">waiting</pre>
<script>addEventListener('error',e=>{document.querySelector('#result').textContent=JSON.stringify({error:String(e.message)})})</script><script type="module">
  import {ui} from ${JSON.stringify(ref('ui.js'))};
  import {renderRun,configureRun} from ${JSON.stringify(ref('views/run.js'))};
  import {goalClicks} from ${JSON.stringify(ref('views/goal-actions.js'))};
  const sent=[];globalThis.fetch=async(url,opt)=>{if(opt?.method==='POST')sent.push(String(url));return new Response('{}',{status:200,headers:{'content-type':'application/json'}});};
  const run={id:'r1',version:1,projectId:'p',goal:'디자인 적용',status:'waiting_result',reason:'실행 중',criteria:[],iteration:1,messages:1,noProgress:0,limits:{iterations:10,messages:30,noProgress:2,durationMs:3600000},nudge:{enabled:false,intervalMs:60000,sends:0,maxSends:0},sessionId:'s',createdAt:1};
  ui.state={runs:[run],sessions:[],deliveries:[],events:[],projects:[],approvals:[],resources:null};ui.selectedRun='r1';ui.csrf='c';
  configureRun({renderGoals(){},updateSessionOptions(){},redraw:renderRun,syncActions(){}});
  document.addEventListener('click',e=>{const b=e.target.closest('button');if(b)goalClicks.handle(b).catch(()=>{});});
  const stop=()=>document.querySelector('[data-run-action="stop"]'),wait=ms=>new Promise(r=>setTimeout(r,ms));
  const out={};
  try{
    renderRun();stop().click();await wait(10);out.first=stop().dataset.armed||'';
    for(let n=0;n<3;n++){await wait(1000);run.reason='실행 중 '+n;renderRun();}await wait(1500);
    const after=stop();out.redrawn={armed:after.dataset.armed||'',face:getComputedStyle(after,'::before').content,notes:document.querySelectorAll('.confirm-note').length};
    after.click();await wait(10);out.sent=sent.slice();
  }catch(e){out.error=String(e.stack||e);}
  document.querySelector('#result').textContent=JSON.stringify(out);
  </script></body>`;
  const file = path.join(dir, 'fixture.html');await writeFile(file, html);
  let out;try { out = await chromeDump(chrome, ['--headless=new', '--no-sandbox', '--disable-gpu', '--allow-file-access-from-files', `--user-data-dir=${dir}/profile`, '--window-size=900,800', '--virtual-time-budget=20000', '--dump-dom', pathToFileURL(file).href], { attemptMs: 60_000 }); } catch (error) { if (error.code === 'ENOENT') return t.skip('Chrome unavailable');throw error; }
  const data = JSON.parse(out.stdout.match(/<pre id="result">([\s\S]*?)<\/pre>/)[1].replace(/&quot;/g, '"').replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>'));
  assert.equal(data.error, undefined, data.error);
  assert.equal(data.first, '1');
  assert.deepEqual(data.redrawn, { armed: '1', face: '"확인: 중지"', notes: 1 }, JSON.stringify(data));
  assert.deepEqual(data.sent, ['/api/runs/r1/stop'], JSON.stringify(data));
});
