import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,writeFile,rm} from 'node:fs/promises';
import {execFile} from 'node:child_process';
import {promisify} from 'node:util';
import { chromeDump } from './helpers/chrome-slot.js';
import path from 'node:path';
import os from 'node:os';
import {pathToFileURL} from 'node:url';
const exec=promisify(execFile),chrome='/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';
test('browser reload keeps the chosen independent roles without storing the CSRF token',async t=>{
 const dir=await mkdtemp(path.join(os.tmpdir(),'rt-setup-browser-'));t.after(()=>rm(dir,{recursive:true,force:true}));
 const module=pathToFileURL(path.resolve('public/views/setup-role-draft.js')).href;
 const html=`<!doctype html><body><pre id="result">waiting</pre><script type="module">
 import {saveSetupDraft,readSetupDraft} from ${JSON.stringify(module)};
 const k='test-reloaded';if(!sessionStorage.getItem(k)){
   saveSetupDraft(sessionStorage,'server-nonsecret-fingerprint','project','intake',
     {kind:'existing',sessionId:'lead',snapshot:{instance:'private-instance',selectionKey:'private-key'},csrf:'private-csrf'},
     {workMode:'lead',worker:{provider:'codex',model:'gpt-6-luna',effort:'medium'},reviewer:{provider:'codex',model:'gpt-6-astra',effort:'high'}});
   sessionStorage.setItem(k,'1');location.reload();
 }else{const v=readSetupDraft(sessionStorage,'server-nonsecret-fingerprint','project','intake');
   document.querySelector('#result').textContent=JSON.stringify({roles:v?.roles,leak:JSON.stringify(sessionStorage).includes('private-'),other:readSetupDraft(sessionStorage,'another-session','project','intake')});}
 </script></body>`;
 const file=path.join(dir,'fixture.html');await writeFile(file,html);
 let out;try{out=await chromeDump(chrome, ['--headless=new','--no-sandbox','--disable-gpu','--allow-file-access-from-files',`--user-data-dir=${dir}/profile`,'--virtual-time-budget=5000','--dump-dom',pathToFileURL(file).href]);}
 catch(error){if(error.code==='ENOENT')return t.skip('Chrome unavailable');throw error;}
 assert.match(out.stdout,/gpt-6-luna/);assert.match(out.stdout,/gpt-6-astra/);assert.match(out.stdout,/&quot;effort&quot;:&quot;high&quot;|"effort":"high"/);
 assert.match(out.stdout,/"leak":false/);assert.match(out.stdout,/"other":null/);
});
test('actual setup form retains three seats after reload, late catalog and lead model change',async t=>{
 const dir=await mkdtemp(path.join(os.tmpdir(),'rt-setup-form-'));t.after(()=>rm(dir,{recursive:true,force:true}));
 const ref=name=>pathToFileURL(path.resolve(`public/${name}`)).href;
 const html=`<!doctype html><body><div id="fixture"></div><pre id="result">waiting</pre><script type="module">
 import {ui} from ${JSON.stringify(ref('ui.js'))};import {drafts} from ${JSON.stringify(ref('lib/drafts.js'))};
 import {renderSetupForm} from ${JSON.stringify(ref('views/render-intake-lead.js'))};
 import {restoreSetup,setupRead,setupWorkMode,setupRoleChange,setupInput} from ${JSON.stringify(ref('views/intake-setup.js'))};
 const models=[{id:'gpt-6-sol',label:'Sol',efforts:['high']},{id:'gpt-6-luna',label:'Luna',efforts:['medium']},{id:'gpt-6-astra',label:'Astra',efforts:['high']}];
 const catalog={codex:{status:'ready',models,efforts:['medium','high'],defaults:{lead:{model:'gpt-6-sol',effort:'high'},actor:{model:'gpt-6-luna',effort:'medium'},reviewer:{model:'gpt-6-astra',effort:'high'}}},codexActor:{status:'ready',models,efforts:['medium','high']}};
 ui.models=catalog;ui.detect=[{provider:'codex',usable:true}];ui.csrf='private-csrf';ui.setupDraftScope='public-fingerprint';
 const item={id:'intake:project:setup',projectId:'project',setup:{local:true,folders:[],names:{}}};
 document.querySelector('#fixture').innerHTML=renderSetupForm(item,catalog,{providers:ui.detect});const card=document.querySelector('[data-setup]');
 if(!sessionStorage.getItem('reloaded')) {
  restoreSetup(card,{folder:'/tmp',mode:'auto'});setupWorkMode(card.querySelector('[data-setup-workmode="lead"]'));
  restoreSetup(card,{kind:'new',provider:'codex',model:'gpt-6-sol',effort:'high',folder:'/tmp',mode:'auto'});
  if(!drafts.get('setup-roles',card.dataset.setup).worker || !drafts.get('setup-roles',card.dataset.setup).reviewer)throw Error('team seats did not initialize after lead selection');
  for(const [role,model,effort] of [['worker','gpt-6-luna','medium'],['reviewer','gpt-6-astra','high']]) {
   const state=drafts.get('setup-roles',card.dataset.setup);state[role]={provider:'codex',model,effort};
  }
  setupWorkMode(card.querySelector('[data-setup-workmode="pair"]'));setupWorkMode(card.querySelector('[data-setup-workmode="lead"]'));
  sessionStorage.setItem('reloaded','1');location.reload();
 } else {
  restoreSetup(card);const values=setupRead(card);ui.models={...catalog};restoreSetup(card,values);
  const lead=card.querySelector('[data-setup-field="model"]');lead.value='removed';setupInput(lead);const invalidLead=card.querySelector('[data-setup-start]').disabled;
  lead.value='gpt-6-sol';setupInput(lead);
  ui.models={...catalog,codexActor:{...catalog.codexActor,models:models.filter(x=>x.id!=='gpt-6-astra')}};restoreSetup(card,setupRead(card));
  const invalidReviewer=card.querySelector('[data-setup-start]').disabled;ui.models=catalog;restoreSetup(card,setupRead(card));
  document.querySelector('#result').textContent=JSON.stringify({values:setupRead(card),roles:drafts.get('setup-roles',card.dataset.setup),invalidLead,invalidReviewer,leak:JSON.stringify(sessionStorage).includes('private-csrf')});
 }
 </script></body>`;
 const file=path.join(dir,'fixture.html');await writeFile(file,html);
 let out;try{out=await chromeDump(chrome, ['--headless=new','--no-sandbox','--disable-gpu','--allow-file-access-from-files',`--user-data-dir=${dir}/profile`,'--virtual-time-budget=5000','--dump-dom',pathToFileURL(file).href]);}
 catch(error){if(error.code==='ENOENT')return t.skip('Chrome unavailable');throw error;}
 assert.match(out.stdout,/"workMode":"lead"/);assert.match(out.stdout,/gpt-6-luna/);assert.match(out.stdout,/gpt-6-astra/);
 assert.match(out.stdout,/"effort":"medium"/);assert.match(out.stdout,/"effort":"high"/);assert.match(out.stdout,/"leak":false/);
 assert.match(out.stdout,/"invalidLead":true/);assert.match(out.stdout,/"invalidReviewer":true/);
});
test('restored existing lead triggers fresh model lookup under the same authentication',async t=>{
 const dir=await mkdtemp(path.join(os.tmpdir(),'rt-setup-existing-'));t.after(()=>rm(dir,{recursive:true,force:true}));
 const ref=name=>pathToFileURL(path.resolve(`public/${name}`)).href;
 const html=`<!doctype html><body><div id="fixture"></div><pre id="result">waiting</pre><script type="module">
 import {ui} from ${JSON.stringify(ref('ui.js'))};import {saveSetupDraft} from ${JSON.stringify(ref('views/setup-role-draft.js'))};
 import {renderSetupForm} from ${JSON.stringify(ref('views/render-intake-lead.js'))};import {restoreSetup,loadSetupCandidates,setupRead} from ${JSON.stringify(ref('views/intake-setup.js'))};
 const models=[{id:'gpt-6-sol',label:'Sol',efforts:['high']},{id:'gpt-6-luna',label:'Luna',efforts:['medium']},{id:'gpt-6-astra',label:'Astra',efforts:['high']}];
 const catalog={codex:{status:'ready',models,efforts:['high','medium']},codexActor:{status:'ready',models,efforts:['high','medium']}};let modelCalls=0;
 const selected={id:'lead',instance:'new-instance',revision:1,selectionKey:'fresh-key',name:'Lead',provider:'codex',model:'gpt-6-sol',effort:'high',canUse:true,role:'coordinator',mode:'read-only',state:'idle',changes:{instructionsChanged:false,instructions:''}};
 globalThis.fetch=async url=>new Response(JSON.stringify(String(url).includes('/agents/models')?(modelCalls++,{catalog}):{candidates:[selected]}),{status:200,headers:{'Content-Type':'application/json'}});
 ui.models=catalog;ui.detect=[{provider:'codex',usable:true}];ui.csrf='private-csrf';ui.setupDraftScope='public-fingerprint';
 saveSetupDraft(sessionStorage,ui.setupDraftScope,'project','intake:project:setup',{kind:'existing',sessionId:'lead',provider:'codex',model:'gpt-6-sol',effort:'high',folder:'/tmp',mode:'auto'},
  {workMode:'lead',worker:{provider:'codex',model:'gpt-6-luna',effort:'medium'},reviewer:{provider:'codex',model:'gpt-6-astra',effort:'high'}});
 document.querySelector('#fixture').innerHTML=renderSetupForm({id:'intake:project:setup',projectId:'project',setup:{local:true,folders:[],names:{}}},catalog,{providers:ui.detect});
 const card=document.querySelector('[data-setup]');restoreSetup(card);await loadSetupCandidates(card,true);await new Promise(resolve=>setTimeout(resolve,50));
 const v=setupRead(card);document.querySelector('#result').textContent=JSON.stringify({modelCalls,provider:v.provider,model:v.model,session:v.sessionId,role:v.roles?.workMode,ready:v.rolesOk,stored:JSON.stringify(sessionStorage).includes('private-csrf')});
 </script></body>`;
 const file=path.join(dir,'fixture.html');await writeFile(file,html);
 let out;try{out=await chromeDump(chrome, ['--headless=new','--no-sandbox','--disable-gpu','--allow-file-access-from-files',`--user-data-dir=${dir}/profile`,'--virtual-time-budget=5000','--dump-dom',pathToFileURL(file).href]);}
 catch(error){if(error.code==='ENOENT')return t.skip('Chrome unavailable');throw error;}
 assert.match(out.stdout,/"modelCalls":1/);assert.match(out.stdout,/"session":"lead"/);assert.match(out.stdout,/"role":"lead"/);assert.match(out.stdout,/"stored":false/);
});
