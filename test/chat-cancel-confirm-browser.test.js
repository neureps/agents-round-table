import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, writeFile, rm } from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { pathToFileURL } from 'node:url';
import { chromeDump } from './helpers/chrome-slot.js';

// 배포 전 리뷰(2026-11-30): 대화창의 「기다리는 지시」 취소는 한 번 눌러 바로 실행됐다(결정함의 같은 취소는 두 번 누른다).
const chrome = '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';
test('cancelling a waiting instruction from the chat takes two presses, also when the chat redraws in between', async t => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'rt-chat-b-'));t.after(() => rm(dir, { recursive: true, force: true }));
  const ref = name => pathToFileURL(path.resolve(`public/${name}`)).href;
  const html = `<!doctype html><meta charset="utf-8"><link rel="stylesheet" href="${ref('style.css')}"><body><section id="project-chat-panel"></section><div id="toast"></div><pre id="result">waiting</pre>
<script>addEventListener('error',e=>{document.querySelector('#result').textContent=JSON.stringify({error:String(e.message)})})</script><script type="module">
  import {mountProjectChat} from ${JSON.stringify(ref('views/project-chat.js'))};
  import {ui} from ${JSON.stringify(ref('ui.js'))};
  const sent=[];let version=0;
  globalThis.fetch=async(url,opt)=>{if(opt?.method==='POST'){sent.push([String(url),JSON.parse(opt.body)]);return new Response('{}',{status:200,headers:{'content-type':'application/json'}});}
    version++;return new Response(JSON.stringify({deliveries:[{id:'d'+version,kind:'user_chat',targetRole:'coordinator',status:'succeeded',body:'해 줘',result:'네',createdAt:1,finishedAt:2,chatActions:[{id:'chat-action:x:0',status:'waiting',summary:'수정 지시'}]}],participants:{},bundles:[],notes:[]}),{status:200,headers:{'content-type':'application/json'}});};
  ui.state={projects:[{id:'p'}],runs:[],sessions:[],deliveries:[]};
  const panel=document.querySelector('#project-chat-panel'),button=()=>panel.querySelector('[data-chat-action-cancel]'),wait=ms=>new Promise(r=>setTimeout(r,ms)),out={};
  try{
    await mountProjectChat(panel,'p');await wait(50);
    button().click();await wait(300);out.first={armed:button().dataset.armed||'',sent:sent.length};
    await mountProjectChat(panel,'p');await wait(400);out.redrawn=button().dataset.armed||'';
    button().click();await wait(300);out.sent=sent;
  }catch(e){out.error=String(e.stack||e);}
  document.querySelector('#result').textContent=JSON.stringify(out);
  </script></body>`;
  const file = path.join(dir, 'fixture.html');await writeFile(file, html);
  let out;try { out = await chromeDump(chrome, ['--headless=new', '--no-sandbox', '--disable-gpu', '--allow-file-access-from-files', `--user-data-dir=${dir}/profile`, '--virtual-time-budget=20000', '--dump-dom', pathToFileURL(file).href], { attemptMs: 60_000 }); } catch (error) { if (error.code === 'ENOENT') return t.skip('Chrome unavailable');throw error; }
  const data = JSON.parse(out.stdout.match(/<pre id="result">([\s\S]*?)<\/pre>/)[1].replace(/&quot;/g, '"').replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>'));
  assert.equal(data.error, undefined, data.error);
  assert.deepEqual(data.first, { armed: '1', sent: 0 }, JSON.stringify(data));
  assert.equal(data.redrawn, '1', JSON.stringify(data));
  assert.deepEqual(data.sent, [['/api/projects/p/chat/actions/chat-action%3Ax%3A0', { decision: 'cancel' }]], JSON.stringify(data));
});
