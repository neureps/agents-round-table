import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, writeFile, rm } from 'node:fs/promises';
import { chromeDump } from './helpers/chrome-slot.js';
import path from 'node:path';
import os from 'node:os';
import { pathToFileURL } from 'node:url';
const chrome = '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';
// 결함 66: 읽기 폴더·읽지 못하게 할 경로 칸은 다시 그려도(역할 버튼·새 총괄·상태 갱신) 남고, 시작 요청에 실리고, 확인 줄에 개수가 보인다.
test('setup read-folder and read-exclude fields survive re-renders and reach the start request', async t => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'rt-setup-read-'));t.after(() => rm(dir, { recursive: true, force: true }));
  const ref = name => pathToFileURL(path.resolve(`public/${name}`)).href;
  const html = `<!doctype html><body><div id="fixture"></div><pre id="result">waiting</pre><script type="module">
  import {ui} from ${JSON.stringify(ref('ui.js'))};import {drafts} from ${JSON.stringify(ref('lib/drafts.js'))};
  import {renderSetupForm} from ${JSON.stringify(ref('views/render-intake-lead.js'))};
  import {restoreSetup,setupRead,setupWorkMode,setupInput,answerSetup} from ${JSON.stringify(ref('views/intake-setup.js'))};
  const models=[{id:'gpt-6-sol',label:'Sol',efforts:['high']}];
  const catalog={codex:{status:'ready',models,efforts:['high'],defaults:{lead:{model:'gpt-6-sol',effort:'high'},actor:{model:'gpt-6-sol',effort:'high'},reviewer:{model:'gpt-6-sol',effort:'high'}}},codexActor:{status:'ready',models,efforts:['high'],defaults:{lead:{model:'gpt-6-sol',effort:'high'},actor:{model:'gpt-6-sol',effort:'high'},reviewer:{model:'gpt-6-sol',effort:'high'}}}};
  ui.models=catalog;ui.detect=[{provider:'codex',usable:true}];ui.csrf='c';ui.setupDraftScope='scope';
  const item={id:'intake:project:setup',projectId:'project',setup:{local:true,folders:[],names:{}}};
  const mount=()=>{document.querySelector('#fixture').innerHTML=renderSetupForm(item,catalog,{providers:ui.detect});return document.querySelector('[data-setup]');};
  let card=mount();restoreSetup(card,{kind:'new',provider:'codex',model:'gpt-6-sol',effort:'high',folder:'/tmp/app',mode:'auto'});
  const f=(c,n)=>c.querySelector('[data-setup-field="'+n+'"]');
  f(card,'readExclude').value='/tmp/app/data/sealed-eval/**\\n  **/sealed*.jsonl ';f(card,'readFolders').value='/tmp/ref';setupInput(f(card,'readExclude'));
  const out={};
  out.config=card.querySelector('[data-setup-config]').textContent;
  setupWorkMode(card.querySelector('[data-setup-workmode="pair"]'));out.afterRole=setupRead(card).readExclude;
  restoreSetup(card,setupRead(card));out.afterRestore=setupRead(card).readExclude;
  card=mount();restoreSetup(card);      // 상태 갱신으로 카드가 새로 그려진 뒤(prior 없음)
  out.afterRerender={exclude:setupRead(card).readExclude,read:setupRead(card).readFolders,text:f(card,'readExclude').value};
  card.querySelector('[data-setup-start]').disabled=false;
  const sent=[];globalThis.fetch=async(url,opt)=>{sent.push(JSON.parse(opt.body));return new Response('{}',{status:200,headers:{'content-type':'application/json'}});};
  try{await answerSetup(card.querySelector('[data-setup-start]'));}catch(e){out.err=String(e);}
  out.request=sent.find(b=>b.setup)?.setup;
  document.querySelector('#result').textContent=JSON.stringify(out);
  </script></body>`;
  const file = path.join(dir, 'fixture.html');await writeFile(file, html);
  let out;try { out = await chromeDump(chrome, ['--headless=new', '--no-sandbox', '--disable-gpu', '--allow-file-access-from-files', `--user-data-dir=${dir}/profile`, '--virtual-time-budget=5000', '--dump-dom', pathToFileURL(file).href]); } catch (error) { if (error.code === 'ENOENT') return t.skip('Chrome unavailable');throw error; }
  const m = out.stdout.match(/<pre id="result">([\s\S]*?)<\/pre>/), data = JSON.parse(m[1].replace(/&quot;/g, '"').replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>'));
  const want = ['/tmp/app/data/sealed-eval/**', '**/sealed*.jsonl'];
  assert.match(data.config, /읽기 제외 2개 · 읽기 폴더 1개/);
  assert.deepEqual(data.afterRole, want);assert.deepEqual(data.afterRestore, want);
  assert.deepEqual(data.afterRerender.exclude, want);assert.deepEqual(data.afterRerender.read, ['/tmp/ref']);
  assert.deepEqual(data.request?.readExclude, want, JSON.stringify(data));assert.deepEqual(data.request?.readFolders, ['/tmp/ref']);
});
