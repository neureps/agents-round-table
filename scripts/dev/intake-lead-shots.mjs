// Explicit lead selection; disposable fixtures and fake providers only.
import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { openFixture, sleep } from './ui-fixture.mjs';
const repo=path.resolve('.'),out=path.resolve('artifacts/intake-lead');await mkdir(out,{recursive:true});
let checks=0;const failures=[],shots=[];
const expect=(name,ok,detail='')=>{checks++;console.log(`${ok?'PASS':'FAIL'} ${name}${ok?'':' '+detail}`);if(!ok)failures.push(name);};
for(const [label,size] of [['desktop-1280',{width:1280,height:900}],['mobile-390',{width:390,height:844,mobile:true}],['mobile-360',{width:360,height:800,mobile:true}]]){
 const f=await openFixture({repo,...size}),{engine,store,evaluate,send,click,setValue}=f;
 const calls=[];engine.adapters.deliver=async(session,delivery)=>{calls.push({sessionId:session.id,kind:delivery.kind});return{status:'succeeded',nativeId:session.nativeId||crypto.randomUUID(),
  result:JSON.stringify({fields:{},questions:[{field:'done',question:'어떤 결과면 완료인가요?',blocking:true}],complete:false})};};
 try{
  f.fake.settleRequests();
  const candidate=await engine.createSession({provider:'codex',cwd:f.dir,name:'예시 · 기존 실행 에이전트',role:'actor',mode:'workspace-write',model:'gpt-6-sol',effort:'high'});
  const unsupported={...candidate,id:crypto.randomUUID(),name:'예시 · 수동 연결',transport:'mailbox',state:'disconnected'};store.put('sessions',unsupported);
  const typing=await engine.createSession({provider:'gemini',cwd:f.dir,name:'예시 · 모델 직접 입력',role:'coordinator',mode:'read-only',model:'gemini-3-pro'});
  const count=store.all('sessions').length;
  const until=async expression=>{for(let n=0;n<40;n++){if(await evaluate(expression))return true;await sleep(50);}return false;};
  const refresh=()=>evaluate(`(async()=>{const{refresh}=await import('/core.js');await refresh()})()`);
  const shot=async name=>{
   await evaluate(`document.getElementById('toast').hidden=true;window.scrollTo(0,0)`);await sleep(100);
   const layout=await evaluate(`({width:innerWidth,client:document.documentElement.clientWidth,scroll:document.documentElement.scrollWidth})`);
   expect(`${label} ${name} no horizontal overflow`,layout.width===size.width&&layout.client===size.width&&layout.scroll===size.width,JSON.stringify(layout));
   const png=Buffer.from((await send('Page.captureScreenshot',{format:'png',captureBeyondViewport:true})).result.data,'base64');
   expect(`${label} ${name} PNG width`,png.readUInt32BE(16)===size.width*(size.mobile?2:1));
   const file=path.join(out,`${name}-${label}.png`);await writeFile(file,png);shots.push(file);console.log('SHOT '+file);
  };
  await send('Page.navigate',{url:f.link});await sleep(1000);
  console.log('INITIAL HTTP',JSON.stringify(f.httpResponses));
  expect(`${label} initial page has no JavaScript exceptions`,!f.problems.some(p=>p.startsWith('exception:')||p.startsWith('console.error:')));

  expect(`${label} home explains preparation`,await evaluate(`document.getElementById('home-quick-start').textContent.includes('시작 준비')`));
  await setValue('#home-quick-text','총괄 선택 화면을 확인합니다. 실제 운영 실행은 하지 않습니다.');
  await click('#home-quick-start');await sleep(650);
  expect(`${label} home only creates draft, no registration or model`,calls.length===0&&store.all('sessions').length===count);
  expect(`${label} choices always visible and nothing confirmed`,await evaluate(`!!document.querySelector('[data-setup-kind="existing"]')
   &&!document.querySelector('[data-setup-kind="existing"]').closest('details')&&document.querySelector('[data-setup-start]').disabled`));
  await shot('prepare-unselected');
  await evaluate(`(()=>{const field=document.querySelector('[data-setup-field="folder"]');field.value=${JSON.stringify(f.dir)};field.dispatchEvent(new Event('change',{bubbles:true}))})()`);
  await click('[data-setup-kind="existing"]');await sleep(350);
  expect(`${label} candidate list includes unsupported disabled with reason`,await evaluate(`document.querySelector('[data-setup-field="sessionId"] option[value="${unsupported.id}"]').disabled
   &&document.querySelector('[data-setup-selection]').textContent.includes('직접 확인 연결')`));
  await setValue('[data-setup-field="sessionId"]',candidate.id);await sleep(100);
  expect(`${label} selected exact name and visible read-only conversion`,await evaluate(`document.querySelector('[data-setup-config]').textContent.includes('기존 실행 에이전트')
   &&document.querySelector('[data-setup-selection]').textContent.includes('파일 수정 허용을 끕니다')&&!document.querySelector('[data-setup-start]').disabled`));
  expect(`${label} long change details folded`,await evaluate(`!document.querySelector('.setup-agent-summary details').open`));
  await shot('existing-selection');
  await refresh();await sleep(150);
  expect(`${label} refresh preserves exact selection and snapshot`,await evaluate(`document.querySelector('[data-setup-field="sessionId"]').value==='${candidate.id}'
   &&!document.querySelector('[data-setup-start]').disabled`));
  await setValue('[data-setup-field="folder"]',f.dir+'/other');
  expect(`${label} changing folder disables old candidate immediately`,await evaluate(`document.querySelector('[data-setup-start]').disabled`));
  await setValue('[data-setup-field="folder"]',f.dir);await sleep(280);
  await setValue('[data-setup-field="sessionId"]',typing.id);await setValue('[data-setup-field="model"]','gemini-3-flash');
  await evaluate(`window.typingField=document.querySelector('[data-setup-field="model"]');typingField.focus();typingField.setSelectionRange(2,5);
   document.querySelector('.setup-agent-summary details').open=true`);
  await click('[data-setup-refresh]');await sleep(150);
  expect(`${label} unchanged candidate refresh preserves input node focus cursor and open details`,await evaluate(`document.activeElement===typingField
   &&typingField.isConnected&&typingField.selectionStart===2&&typingField.selectionEnd===5&&document.querySelector('.setup-agent-summary details').open`));
  const row=store.get('sessions',unsupported.id);row.name+=' · 갱신';store.put('sessions',row);
  await click('[data-setup-refresh]');await sleep(150);
  expect(`${label} changed candidate list preserves typed model focus cursor and details`,await evaluate(`document.activeElement===document.querySelector('[data-setup-field="model"]')
   &&document.activeElement.value==='gemini-3-flash'&&document.activeElement.selectionStart===2&&document.activeElement.selectionEnd===5
   &&document.querySelector('.setup-agent-summary details').open`));
  await setValue('[data-setup-field="sessionId"]',candidate.id);
  await evaluate(`window.leadFetch=window.fetch;window.delayLead=true;window.fetch=(url,init)=>{
   if(delayLead&&String(url).includes('/intake/leads')){delayLead=false;return new Promise(resolve=>{window.releaseLead=()=>leadFetch(url,init).then(resolve)})}
   return leadFetch(url,init)};window.oldLeadCard=document.querySelector('[data-setup]')`);
  await click('[data-setup-refresh]');await sleep(80);
  await evaluate(`document.getElementById('intake-page').dataset.html=''`);await refresh();await until(`!document.querySelector('[data-setup-start]').disabled`);
  const pendingState=await evaluate(`(async()=>{const{ui}=await import('/ui.js');const c=document.querySelector('[data-setup]');const data=ui.intakeLeadOptions[c.dataset.setupProject];
   return {oldConnected:oldLeadCard.isConnected,id:c.querySelector('[data-setup-field="sessionId"]').value,disabled:c.querySelector('[data-setup-start]').disabled,
   status:c.querySelector('[data-setup-load-status]').textContent,loading:data.loading,ownerConnected:data.owner?.isConnected}})()`);
  expect(`${label} pending candidate fetch survives real card replacement`,!pendingState.oldConnected&&pendingState.id===candidate.id&&!pendingState.disabled,JSON.stringify(pendingState));
  await evaluate(`releaseLead();window.fetch=leadFetch`);await sleep(120);
  expect(`${label} stale replaced-card response cannot clear selection`,await evaluate(`document.querySelector('[data-setup-field="sessionId"]').value==='${candidate.id}'
   &&!document.querySelector('[data-setup-start]').disabled`));
  const firstId=await evaluate(`document.querySelector('[data-setup]').dataset.setupProject`),away=engine.startIntakeSetup({requirement:'대기 중 화면 이동 fixture'});
  await evaluate(`window.delayLead=true;window.fetch=(url,init)=>{
   if(delayLead&&String(url).includes('/intake/leads')){delayLead=false;return new Promise(resolve=>{window.releaseLead=()=>leadFetch(url,init).then(resolve)})}
   return leadFetch(url,init)}`);await click('[data-setup-refresh]');await sleep(80);
  await refresh();await evaluate(`location.hash='#project/${away.id}/intake'`);await sleep(150);
  await evaluate(`location.hash='#project/${firstId}/intake'`);await sleep(200);
  await evaluate(`releaseLead();window.fetch=leadFetch`);await sleep(120);
  expect(`${label} navigation during pending fetch recovers selected candidate`,await evaluate(`document.querySelector('[data-setup-field="sessionId"]').value==='${candidate.id}'
   &&!document.querySelector('[data-setup-start]').disabled`));
  await click('[data-setup-start]');await sleep(350);
  expect(`${label} confirmation uses exact registration once`,calls.length===1&&calls[0].sessionId===candidate.id&&store.all('sessions').length===count);
  expect(`${label} selected record converted atomically`,store.get('sessions',candidate.id).role==='coordinator'&&store.get('sessions',candidate.id).mode==='read-only');
  const first=store.all('projects').find(p=>p.intake?.lead?.sessionId===candidate.id);
  expect(`${label} project binds selected ID and retains pair`,first?.roles?.leadSessionId===candidate.id&&first.roles.preset==='pair');
  const project=engine.startIntakeSetup({requirement:'새 총괄 생성은 확인 뒤에 한 번만'});
  await refresh();await evaluate(`location.hash='#project/${project.id}/intake'`);await sleep(300);
  await evaluate(`(()=>{const field=document.querySelector('[data-setup-field="folder"]');field.value=${JSON.stringify(f.dir)};field.dispatchEvent(new Event('change',{bubbles:true}))})()`);
  await click('[data-setup-kind="new"]');await sleep(250);
  expect(`${label} new choice explicitly promises one new coordinator`,await evaluate(`document.querySelector('[data-setup-selection]').textContent.includes('새 총괄 1개')
   &&document.querySelector('[data-setup-start]').textContent.includes('첫 질문 요청')
   &&!document.querySelector('[data-setup-start]').disabled`));
  expect(`${label} picking new has no creation or send`,calls.length===1&&store.all('sessions').length===count);
  await shot('new-selection');
  await click('[data-setup-start]');await sleep(350);
  const bound=store.get('projects',project.id).intake.lead?.sessionId;
  expect(`${label} new confirmation adds exactly one and does not reuse`,calls.length===2&&store.all('sessions').length===count+1&&bound!==candidate.id);
  const unexpected=f.httpResponses.filter(r=>!(r.status===401&&r.path==='/api/auth')&&!(r.status===404&&r.path==='/favicon.ico'));
  expect(`${label} no JavaScript exceptions or unexpected HTTP errors`,
   !f.problems.some(p=>p.startsWith('exception:')||p.startsWith('console.error:'))&&unexpected.length===0,JSON.stringify({problems:f.problems,unexpected}));
 }finally{await f.close();}
}
await writeFile(path.join(out,'checks.json'),JSON.stringify({checks,failures,shots},null,2)+'\n');
console.log(`RESULT ${checks} checks, ${shots.length} screenshots, ${failures.length} failures`);if(failures.length)process.exitCode=1;
