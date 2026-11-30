import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, writeFile, rm } from 'node:fs/promises';
import { chromeDump } from './helpers/chrome-slot.js';
import path from 'node:path';
import os from 'node:os';
import { pathToFileURL } from 'node:url';
const chrome = '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';
// 결함 72: 「한 번 더 누르면 실행합니다」 확인 대기는 목록이 다시 그려져도(상태 갱신) 남아, 두 번째 클릭이 실행된다.
test('confirm-armed decision button still runs on the second click after the list is re-rendered', async t => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'rt-armed-'));t.after(() => rm(dir, { recursive: true, force: true }));
  const ref = name => pathToFileURL(path.resolve(`public/${name}`)).href;
  const html = `<!doctype html><link rel="stylesheet" href="${ref('style.css')}"><meta charset="utf-8"><body style="width:360px"><div id="decision-alerts"></div><pre id="result">waiting</pre><script>addEventListener('error',e=>{document.querySelector('#result').textContent=JSON.stringify({error:String(e.message)})});addEventListener('unhandledrejection',e=>{document.querySelector('#result').textContent=JSON.stringify({error:String(e.reason?.stack||e.reason)})});</script><script type="module">
  import {ui} from ${JSON.stringify(ref('ui.js'))};
  import {renderDecisionCards} from ${JSON.stringify(ref('views/render-decisions.js'))};
  import {answerDecision} from ${JSON.stringify(ref('views/project/decisions.js'))};
  ui.csrf='c';
  const item={id:'blocked:r1:i1',kind:'blocked',here:true,notify:true,runId:'r1',projectId:'p',title:'막힘',detail:'x',options:[{id:'ok',label:'이번만 허용',text:'none'},{id:'stop',label:'항상 허용(이 프로젝트의 이 명령만)',text:'none',confirm:true},{id:'no',label:'거절',text:'none'}]};
  const panel=document.querySelector('#decision-alerts');
  const mount=()=>{panel.innerHTML=renderDecisionCards([item],{catalog:ui.models});return panel.querySelector('[data-decision-option="stop"]');};
  const sent=[];globalThis.fetch=async(url,opt)=>{sent.push(String(url));return new Response('{}',{status:200,headers:{'content-type':'application/json'}});};
  const out={};
  const rects=()=>[...panel.querySelectorAll('button')].map(x=>{const r=x.getBoundingClientRect();return [r.x,r.y,r.width,r.height].map(Math.round).join(',')}).join(' | ');
  const seen=button=>{const note=document.querySelector('.confirm-note'),r=button.getBoundingClientRect(),n=note?.getBoundingClientRect(),face=getComputedStyle(button,'::before');
    return {label:face.content,faceFits:parseFloat(face.width)<=r.width+3,note:note?.textContent??null,live:note?.getAttribute('aria-live')??null,below:n?n.top>=r.bottom:false,inside:n?n.left>=0&&n.right<=innerWidth:false};};
  const restored=button=>({armed:button.dataset.armed||'',face:getComputedStyle(button,'::before').content,notes:document.querySelectorAll('.confirm-note').length});
  let b=mount();out.label=b.textContent;out.before=rects();
  await answerDecision(b);out.armed=seen(b);out.after=rects();out.sentAfterFirst=sent.filter(u=>u.includes('decisions/answer')).length;
  document.dispatchEvent(new KeyboardEvent('keydown',{key:'Escape',bubbles:true}));out.escape=restored(b);
  await answerDecision(b);document.querySelector('#result').click();out.outside=restored(b);
  await answerDecision(b);await new Promise(r=>setTimeout(r,6200));out.expired=restored(b);
  out.sentAfterCancels=sent.filter(u=>u.includes('decisions/answer')).length;
  await answerDecision(b);
  b=mount();      // 상태 갱신으로 목록이 새로 그려져 단추가 바뀐다
  try{await answerDecision(b);}catch(e){out.err=String(e);}
  out.sentAfterSecond=sent.filter(u=>u.includes('decisions/answer')).length;
  document.querySelector('#result').textContent=JSON.stringify(out);
  </script></body>`;
  const file = path.join(dir, 'fixture.html');await writeFile(file, html);
  let out;try { out = await chromeDump(chrome, ['--headless=new', '--no-sandbox', '--disable-gpu', '--allow-file-access-from-files', `--user-data-dir=${dir}/profile`, '--window-size=390,800', '--virtual-time-budget=20000', '--dump-dom', pathToFileURL(file).href]); } catch (error) { if (error.code === 'ENOENT') return t.skip('Chrome unavailable');throw error; }
  const m = out.stdout.match(/<pre id="result">([\s\S]*?)<\/pre>/), data = JSON.parse(m[1].replace(/&quot;/g, '"').replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>'));
  assert.equal(data.error, undefined, data.error);
  assert.equal(data.armed.label, '"확인"', 'a long option name: the button says just 「확인」: ' + JSON.stringify(data));
  assert.deepEqual([data.armed.faceFits, data.armed.note, data.armed.live, data.armed.below, data.armed.inside], [true, '아직 실행되지 않았습니다. 「확인」을 누르면 실행합니다.', 'polite', true, true], JSON.stringify(data));
  assert.equal(data.after, data.before, 'no button in the card moves or resizes while armed');assert.equal(data.sentAfterFirst, 0, 'the first click only arms');
  for (const way of ['escape', 'outside', 'expired']) assert.deepEqual(data[way], { armed: '', face: 'none', notes: 0 }, way);
  assert.equal(data.sentAfterCancels, 0, 'a cancelled confirmation sends nothing and the next click only arms again');
  assert.equal(data.sentAfterSecond, 1, 'the second click on the re-drawn button runs: ' + JSON.stringify(data));
});
