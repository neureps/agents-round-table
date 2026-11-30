// Registration/focus/delete UI in disposable fixtures only; never run this against production.
import {mkdir,writeFile} from 'node:fs/promises';
import path from 'node:path';
import {openFixture,sleep} from './ui-fixture.mjs';
const repo=path.resolve(process.argv[2]||'.'),out=path.resolve(process.argv[3]||'artifacts/agent-management');await mkdir(out,{recursive:true});
const failures=[],shots=[];let checks=0;
const expect=(name,ok,detail='')=>{checks++;console.log(`${ok?'PASS':'FAIL'} ${name}${ok?'':' '+detail}`);if(!ok)failures.push(name);};
for(const[label,size]of[['mobile-390',{width:390,height:844,mobile:true}],['desktop-1280',{width:1280,height:900}],['mobile-360',{width:360,height:800,mobile:true}]]){
 const f=await openFixture({repo,...size}),{engine,store,evaluate,send,click}=f;
 try{
  f.fake.settleRequests();
  const s=await engine.createSession({provider:'codex',cwd:f.dir,mode:'read-only',model:'gpt-6-sol',name:'예시 · 정리할 관리 에이전트'});
  Object.assign(s,{nativeId:crypto.randomUUID(),state:'idle',connectionTest:{status:'succeeded',finishedAt:Date.now(),reason:'예시: 연결 준비 확인',modelCalls:0}});store.put('sessions',s);
  await send('Page.navigate',{url:f.link});await sleep(1100);await click('[data-view="sessions"]');await sleep(250);
  const refresh=()=>evaluate(`(async()=>{const{refresh}=await import('/core.js');await refresh()})()`);
  const shot=async name=>{
   await evaluate(`document.getElementById('toast').hidden=true;window.scrollTo(0,0)`);await sleep(120);
   const layout=await evaluate(`({client:document.documentElement.clientWidth,scroll:document.documentElement.scrollWidth,width:innerWidth})`);
   expect(`${label} ${name} viewport`,layout.client===size.width&&layout.scroll===size.width&&layout.width===size.width,JSON.stringify(layout));
   const result=await send('Page.captureScreenshot',{format:'png',captureBeyondViewport:true}),png=Buffer.from(result.result.data,'base64');
   expect(`${label} ${name} PNG width`,png.readUInt32BE(16)===size.width*(size.mobile?2:1));
   const file=path.join(out,`${name}-${label}.png`);await writeFile(file,png);shots.push(file);console.log('SHOT '+file);
  };
  expect(`${label} compact list hides management controls`,await evaluate(`!document.querySelector('#session-list [data-session-mode]')&&!!document.querySelector('[data-session-detail="${s.id}"]')`));
  await shot('agent-list');
  await evaluate(`document.querySelector('[data-session-detail="${s.id}"]').scrollIntoView({block:'center'})`);
  const oldScroll=await evaluate('window.scrollY');
  await click(`[data-session-detail="${s.id}"]`);await sleep(180);
  expect(`${label} selected detail has original controls`,await evaluate(`!!document.querySelector('#agent-detail [data-session-model]')&&!document.getElementById('session-delete-open').disabled`));
  await shot('agent-detail-unused');
  await evaluate(`window.keepModel=document.querySelector('[data-session-model="${s.id}"]');window.keepMode=document.querySelector('[data-session-mode="${s.id}"]');
   window.keepFold=document.querySelector('#agent-detail [data-adv]');keepFold.open=true;keepModel.focus()`);
  await refresh();await refresh();
  expect(`${label} unchanged refresh retains focus, node and open detail`,await evaluate(`document.activeElement===keepModel
   &&document.querySelector('[data-session-model="${s.id}"]')===keepModel&&keepFold.open`));
  store.event('session.updated',{sessionId:s.id});await sleep(250);
  expect(`${label} SSE refresh retains focused button`,await evaluate(`document.activeElement===keepModel&&document.querySelector('[data-session-model="${s.id}"]')===keepModel`));
  if(!size.mobile){
   await evaluate(`keepModel.scrollIntoView({block:'center'})`);const box=await evaluate(`(()=>{const r=keepModel.getBoundingClientRect();return{x:r.x+r.width/2,y:r.y+r.height/2}})()`);
   await evaluate(`window.hoverPoint=${JSON.stringify(box)};window.pointerFetch=window.fetch;window.permissionRequests=[];
    window.fetch=(url,options)=>{if(String(url).endsWith('/mode')&&options?.method==='POST')permissionRequests.push(String(url));
     return pointerFetch(url,options)}`);
   await send('Input.dispatchMouseEvent',{type:'mouseMoved',...box});await sleep(180);
   store.event('session.updated',{sessionId:s.id});await sleep(250);
   expect(`${label} pointer hit target and hover stay on model button`,await evaluate(`document.elementFromPoint(${box.x},${box.y}).closest('button')===keepModel
    &&keepModel.matches(':hover')&&![...keepModel.parentElement.children].some(e=>e!==keepModel&&e.tagName==='BUTTON'&&e.matches(':hover'))`));
  }
  const changed=store.get('sessions',s.id);changed.mode='workspace-write';changed.state='working';store.put('sessions',changed);await refresh();
  expect(`${label} changed state updates retained controls immediately`,await evaluate(`document.querySelector('[data-session-mode="${s.id}"]')===keepMode
   &&keepMode.textContent.includes('끄기')&&document.querySelector('[data-reconnect="${s.id}"]').disabled&&document.activeElement===keepModel&&keepFold.open`));
  if(!size.mobile){
   const box=await evaluate(`(()=>{const r=keepModel.getBoundingClientRect();return{x:r.x+r.width/2,y:r.y+r.height/2}})()`);
   await send('Input.dispatchMouseEvent',{type:'mouseMoved',...box});await sleep(180);
   expect(`${label} changed refresh hit-test and hover identify model, not mode`,await evaluate(`document.elementFromPoint(${box.x},${box.y}).closest('button')===keepModel
    &&keepModel.matches(':hover')&&!keepMode.matches(':hover')`));
   await send('Input.dispatchMouseEvent',{type:'mousePressed',button:'left',clickCount:1,...box});
   await send('Input.dispatchMouseEvent',{type:'mouseReleased',button:'left',clickCount:1,...box});await sleep(120);
   expect(`${label} real model click opens only model dialog with no permission request`,await evaluate(`document.getElementById('session-model-dialog').open&&permissionRequests.length===0`));
   await click('[data-close="session-model-dialog"]');
  }
  changed.state='idle';store.put('sessions',changed);await refresh();
  await evaluate(`window.removalFetch=window.fetch;window.fetch=(url,options)=>String(url).endsWith('/delete-check')
   ?Promise.resolve(new Response(JSON.stringify({error:'fixture offline'}),{status:503})):removalFetch(url,options)`);
  await refresh();await sleep(100);
  expect(`${label} failed removal preview disables deletion`,await evaluate(`document.getElementById('session-delete-open').disabled
   &&document.getElementById('session-delete-reasons').textContent.includes('확인하지 못했습니다')`));
  await evaluate(`window.fetch=removalFetch`);await refresh();await sleep(100);
  expect(`${label} recovered preview clears stale connection error`,await evaluate(`!document.getElementById('session-delete-open').disabled
   &&!document.getElementById('session-delete-reasons').textContent.includes('확인하지 못했습니다')`));
  await click('#agent-detail-back');
  expect(`${label} back restores list and original button focus`,await evaluate(`!document.getElementById('session-list').hidden&&document.activeElement.dataset.sessionDetail==='${s.id}'`));
  await click(`[data-session-detail="${s.id}"]`);await sleep(120);
  await click('#session-delete-open');await sleep(160);
  expect(`${label} single registration confirmation names exact target`,await evaluate(`document.getElementById('session-delete-dialog').open
   &&document.getElementById('session-delete-target').textContent.includes('정리할 관리')&&document.getElementById('session-delete-dialog').textContent.includes('원탁 등록만')`));
  expect(`${label} opening preview does not delete`,!!store.get('sessions',s.id));
  await shot('agent-delete-confirmation');
  await click('#session-delete-confirm');await sleep(220);
  expect(`${label} confirmed fixture registration removed, history kept`,!store.get('sessions',s.id)&&engine.archivedSessions().some(a=>a.id===s.id));
  await click('[data-view="home"]');await sleep(120);
  const p=store.all('projects')[0],run=store.all('runs').find(r=>r.projectId===p.id);
  run.status='blocked';store.put('runs',run);await refresh();await click(`[data-project="${p.id}"]`);await sleep(180);
  expect(`${label} project management is near title and delete available`,await evaluate(`document.getElementById('project-management').closest('.title-row')!==null
   &&!document.getElementById('project-management').hidden&&!document.getElementById('delete-project').hidden&&!document.getElementById('delete-project').disabled`));
  await evaluate(`document.getElementById('project-management').open=true`);await shot('project-management');
  run.status='evaluating';store.put('runs',run);await refresh();await sleep(100);
  expect(`${label} busy deletion stays visible disabled with reason and stop`,await evaluate(`!document.getElementById('delete-project').hidden&&document.getElementById('delete-project').disabled
   &&!document.getElementById('project-delete-reason').hidden&&!document.getElementById('stop-project').hidden`));
  await shot('project-management-busy');
  expect(`${label} project not deleted or stopped`,!!store.get('projects',p.id)&&store.get('runs',run.id).status==='evaluating');
  // Delayed preview must not arm a different project; project deletion itself is never exercised here.
  const a=engine.createProject({name:'예시 A · 삭제 미실행'}),b=engine.createProject({name:'예시 B · 삭제 미실행'});
  await refresh();await click(`[data-project="${a.id}"]`);await sleep(120);
  await evaluate(`document.getElementById('project-management').open=true;window.originalFetch=window.fetch;window.projectMutations=[];
   window.deferPreview=true;window.fetch=(url,options)=>{if(options?.method==='POST'&&/\\/(delete|stop)$/.test(String(url))){
    projectMutations.push(String(url));return Promise.reject(Error('fixture blocked project mutation'));}
    if(deferPreview&&String(url).includes('${a.id}/delete-check')){deferPreview=false;
     return new Promise(resolve=>{window.releasePreview=()=>originalFetch(url,options).then(resolve)})}return originalFetch(url,options)}`);
  await click('#delete-project');await click(`[data-project="${b.id}"]`);await sleep(120);
  await evaluate(`window.releasePreview?.()`);await sleep(120);
  expect(`${label} delayed preview cannot arm switched project`,await evaluate(`document.getElementById('delete-project').dataset.armed!=='1'`));
  await click('#delete-project');await sleep(120);
  expect(`${label} next click only arms the selected project`,await evaluate(`document.getElementById('delete-project').dataset.armedFor==='${b.id}'&&projectMutations.length===0`));
  await click(`[data-project="${p.id}"]`);await sleep(120);await click('#stop-project');
  await click(`[data-project="${b.id}"]`);await sleep(120);
  expect(`${label} switching project clears stop confirmation`,await evaluate(`document.getElementById('stop-project').dataset.armed!=='1'&&projectMutations.length===0`));
  expect(`${label} no runtime exceptions`,!f.problems.some(p=>!p.startsWith('log:')),JSON.stringify(f.problems));
 }finally{await f.close();}
}
await writeFile(path.join(out,'checks.json'),JSON.stringify({checks,failures,shots},null,2)+'\n');
console.log(`RESULT ${checks} checks, ${shots.length} screenshots, ${failures.length} failures`);process.exitCode=failures.length?1:0;
