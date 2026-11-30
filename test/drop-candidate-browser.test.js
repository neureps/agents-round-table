import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, writeFile, rm } from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { pathToFileURL } from 'node:url';
import { chromeDump } from './helpers/chrome-slot.js';

const chrome = '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';
test('the sidebar remove button stays armed through a redraw, does not change size, and the second press removes that candidate', async t => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'rt-drop-b-'));t.after(() => rm(dir, { recursive: true, force: true }));
  const ref = name => pathToFileURL(path.resolve(`public/${name}`)).href;
  const html = `<!doctype html><meta charset="utf-8"><link rel="stylesheet" href="${ref('style.css')}"><link rel="stylesheet" href="${ref('ui-layouts.css')}"><body data-layout="ide"><div id="ide-explorer" style="width:260px"></div><div id="spec-card"></div><div id="toast"></div><pre id="result">waiting</pre>
<script>addEventListener('error',e=>{document.querySelector('#result').textContent=JSON.stringify({error:String(e.message)})})</script><script type="module">
  import {renderIdeExplorer} from ${JSON.stringify(ref('views/render-ide-shell.js'))};
  import {renderIntakeCard} from ${JSON.stringify(ref('views/render-intake.js'))};
  import ${JSON.stringify(ref('views/drop-candidate.js'))};
  const sent=[];globalThis.fetch=async(url,opt)=>{if(opt?.method==='POST')sent.push([String(url),JSON.parse(opt.body)]);return new Response('{"title":"설정"}',{status:200,headers:{'content-type':'application/json'}});};
  const project={id:'p',name:'게임',intake:{status:'confirmed',firstGoals:[{title:'규칙'},{title:'설정 화면 디자인 적용'},{title:'시험 보강'}],goalChoices:[{id:'a',index:0,status:'created',runId:'r'},{id:'b',index:1,status:'proposed'},{id:'c',index:2,status:'proposed'}]}};
  const box=document.querySelector('#ide-explorer');
  const draw=()=>{box.innerHTML=renderIdeExplorer({projects:[project],runs:[{id:'r',projectId:'p',status:'completed',goal:'규칙',createdAt:1}],sessions:[],deliveries:[]},{selectedProject:'p'});};
  const button=()=>document.querySelector('[data-drop-candidate="b"]'),wait=ms=>new Promise(r=>setTimeout(r,ms)),out={};
  try{
    draw();const before=button().getBoundingClientRect();out.visible=before.width>0&&before.right<=box.getBoundingClientRect().right+1;
    button().click();await wait(10);out.first=button().dataset.armed||'';
    for(let n=0;n<3;n++){await wait(1000);draw();}await wait(0);
    const after=button().getBoundingClientRect();
    out.redrawn={armed:button().dataset.armed||'',same:Math.round(after.width)===Math.round(before.width)&&Math.round(after.top)===Math.round(before.top),notes:document.querySelectorAll('.confirm-note').length,sent:sent.length};
    button().click();await wait(50);out.sent=sent.slice();
    // 앱의 실제 순서: 사이드바와 프로젝트 카드에 같은 후보의 단추가 있고, 갱신 때마다 카드가 다시 그려진다.
    const card=document.querySelector('#spec-card'),drawCard=()=>{card.innerHTML=renderIntakeCard(project,{open:true});};
    draw();drawCard();button().click();await wait(300);drawCard();await wait(300);
    out.twin={here:button().dataset.armed||'',other:card.querySelector('[data-drop-candidate="b"]').dataset.armed||''};
    button().click();await wait(50);
    draw();button().click();await wait(300);box.innerHTML=box.innerHTML.replaceAll('data-armed','data-old');await wait(300);
    out.bare={armed:button().dataset.armed||'',notes:document.querySelectorAll('.confirm-note').length};
    button().click();await wait(50);out.sentTwin=sent.length-out.sent.length;
  }catch(e){out.error=String(e.stack||e);}
  document.querySelector('#result').textContent=JSON.stringify(out);
  </script></body>`;
  const file = path.join(dir, 'fixture.html');await writeFile(file, html);
  let out;try { out = await chromeDump(chrome, ['--headless=new', '--no-sandbox', '--disable-gpu', '--allow-file-access-from-files', `--user-data-dir=${dir}/profile`, '--window-size=900,800', '--virtual-time-budget=20000', '--dump-dom', pathToFileURL(file).href]); } catch (error) { if (error.code === 'ENOENT') return t.skip('Chrome unavailable');throw error; }
  const data = JSON.parse(out.stdout.match(/<pre id="result">([\s\S]*?)<\/pre>/)[1].replace(/&quot;/g, '"').replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>'));
  assert.equal(data.error, undefined, data.error);
  assert.equal(data.visible, true, JSON.stringify(data));
  assert.equal(data.first, '1');
  assert.deepEqual(data.redrawn, { armed: '1', same: true, notes: 1, sent: 0 }, JSON.stringify(data));
  assert.deepEqual(data.sent, [['/api/projects/p/intake/plan-drop', { candidateId: 'b' }]], JSON.stringify(data));
  assert.deepEqual(data.twin, { here: '1', other: '' }, 'the same candidate in the project card does not take over the armed state');
  assert.deepEqual(data.bare, { armed: '1', notes: 1 }, 'a redraw that nobody told about keeps it armed');
  assert.equal(data.sentTwin, 2, JSON.stringify(data));
});
