import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, writeFile, rm } from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { pathToFileURL } from 'node:url';
import { chromeDump } from './helpers/chrome-slot.js';

// 배포 전 리뷰(2026-11-30): 새 목표 칸에서 끈 허용 체크가 글자를 칠 때마다 기본값(켜짐)으로 돌아와, 끈 권한까지 허용됐다. 글자마다 요청도 나갔다.
const chrome = '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';
test('an access box the user unchecked stays unchecked while the sentence changes, requests wait for typing to pause, and start sends only what is checked', async t => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'rt-quick-b-'));t.after(() => rm(dir, { recursive: true, force: true }));
  const ref = name => pathToFileURL(path.resolve(`public/${name}`)).href;
  const html = `<!doctype html><meta charset="utf-8"><body><div id="quick-spec"></div><textarea id="quick-text"></textarea><div id="quick-options"></div><div id="quick-recent"></div><div id="quick-command-field"><input id="quick-command"></div><div id="quick-plan"></div><div id="wrap"><div id="quick-access"></div></div><p id="quick-status"></p><button id="quick-start">시작</button><div id="toast"></div><pre id="result">waiting</pre>
<script>addEventListener('error',e=>{document.querySelector('#result').textContent=JSON.stringify({error:String(e.message)})})</script><script type="module">
  import {ui} from ${JSON.stringify(ref('ui.js'))};
  import {quickInput,startQuick} from ${JSON.stringify(ref('views/quick.js'))};
  const posts=[];
  globalThis.fetch=async(url,opt)=>{const body=opt?.body?JSON.parse(opt.body):null;posts.push([String(url),body]);let data={};
    if(String(url).includes('access-offer')){const pick=[{index:0,what:'작업 폴더 셸',value:'켜기'},{index:1,what:'테스트 명령',value:'node --test'}];if(body.text.includes('배포'))pick.push({index:2,what:'원격 접속',value:'example-box'});data={offer:{digest:'digest-'+body.text.length+'-0123456789',pick}};}
    if(String(url).endsWith('/goals/quick'))data={project:{id:'p'},run:{id:'r'},started:false,reason:'시험'};
    return new Response(JSON.stringify(data),{status:200,headers:{'content-type':'application/json'}});};
  ui.selectedProject='p';ui.state={projects:[{id:'p'}],sessions:[],runs:[]};ui.detect=[];
  ui.quick={options:{projectRoles:{preset:'solo'},folders:[],recentTexts:[]},selection:{completion:'confirm',minutes:60},requestId:'q1',sent:null};
  const text=document.querySelector('#quick-text'),wait=ms=>new Promise(r=>setTimeout(r,ms)),out={};
  const type=value=>{text.value=value;quickInput();},boxes=()=>[...document.querySelectorAll('#quick-access input')].map(x=>x.checked),asked=()=>posts.filter(p=>p[0].includes('access-offer')).length;
  try{
    type('검색');await wait(900);out.first=boxes();
    const shell=document.querySelector('#quick-access input');shell.click();out.unchecked=boxes();
    const before=asked();for(const value of ['검색 화','검색 화면','검색 화면을','검색 화면을 만','검색 화면을 만든다']){type(value);await wait(60);}await wait(900);
    out.after=boxes();out.requests=asked()-before;
    type('검색 화면을 만들고 배포');await startQuick();await wait(100);
    out.held={allowed:posts.filter(p=>p[0].includes('allow-needs')).length,goals:posts.filter(p=>p[0].endsWith('/goals/quick')).length,note:document.querySelector('#quick-status').textContent.length>0,boxes:boxes()};
    await startQuick();await wait(100);
    out.allowed=posts.filter(p=>p[0].includes('allow-needs')).map(p=>p[1].picks);
  }catch(e){out.error=String(e.stack||e);}
  document.querySelector('#result').textContent=JSON.stringify(out);
  </script></body>`;
  const file = path.join(dir, 'fixture.html');await writeFile(file, html);
  let out;try { out = await chromeDump(chrome, ['--headless=new', '--no-sandbox', '--disable-gpu', '--allow-file-access-from-files', `--user-data-dir=${dir}/profile`, '--virtual-time-budget=20000', '--dump-dom', pathToFileURL(file).href], { attemptMs: 60_000 }); } catch (error) { if (error.code === 'ENOENT') return t.skip('Chrome unavailable');throw error; }
  const data = JSON.parse(out.stdout.match(/<pre id="result">([\s\S]*?)<\/pre>/)[1].replace(/&quot;/g, '"').replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>'));
  assert.equal(data.error, undefined, data.error);
  assert.deepEqual(data.first, [true, true], JSON.stringify(data));
  assert.deepEqual(data.unchecked, [false, true]);
  assert.deepEqual(data.after, [false, true], 'the unchecked box stays unchecked after the sentence changed');
  assert.equal(data.requests, 1, 'one request after typing pauses, not one per change');
  assert.deepEqual(data.held, { allowed: 0, goals: 0, note: true, boxes: [false, true, true] }, 'a newly appeared item is shown before anything is allowed');
  assert.deepEqual(data.allowed, [[1, 2]], JSON.stringify(data));
});
