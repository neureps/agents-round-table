// Summary/lazy detail/manual guard UI. Temporary server/database and fake providers only.
import {mkdir,writeFile} from 'node:fs/promises';
import path from 'node:path';
import {openFixture,sleep} from './ui-fixture.mjs';
const repo=path.resolve('.'),out=path.resolve('artifacts/state-summary');await mkdir(out,{recursive:true});
let checks=0;const failures=[],shots=[];
const expect=(name,ok,detail='')=>{checks++;console.log(`${ok?'PASS':'FAIL'} ${name}${ok?'':' '+detail}`);if(!ok)failures.push(name);};
for(const[label,size]of[['desktop-1280',{width:1280,height:800}],['mobile-390',{width:390,height:844,mobile:true}],['mobile-360',{width:360,height:800,mobile:true}]]){
 const f=await openFixture({repo,...size}),{engine,store,evaluate,send,click,setValue}=f;let modelCalls=0;engine.adapters.deliver=async()=>{modelCalls++;throw Error('forbidden model request');};
 const until=async expression=>{for(let n=0;n<60;n++){if(await evaluate(expression))return true;await sleep(50);}return false;};
 const refresh=()=>evaluate(`(async()=>{const{refresh}=await import('/core.js');await refresh()})()`);
 const shot=async (name,selector=null)=>{
  await evaluate(`document.getElementById('toast').hidden=true;window.scrollTo(0,0)`);
  if(selector)await evaluate(`document.querySelector(${JSON.stringify(selector)}).scrollIntoView({block:'start'})`);await sleep(100);
  const layout=await evaluate(`({width:innerWidth,client:document.documentElement.clientWidth,scroll:document.documentElement.scrollWidth})`);
  expect(`${label} ${name} viewport`,layout.width===size.width&&layout.client===size.width&&layout.scroll===size.width,JSON.stringify(layout));
  const png=Buffer.from((await send('Page.captureScreenshot',{format:'png',captureBeyondViewport:false})).result.data,'base64');
  expect(`${label} ${name} PNG width`,png.readUInt32BE(16)===size.width*(size.mobile?2:1));
  const file=path.join(out,`${name}-${label}.png`);await writeFile(file,png);shots.push(file);console.log('SHOT '+file);
 };
 try{
  f.fake.settleRequests();
  const s=await engine.createSession({provider:'codex',cwd:f.dir,name:'요약 fixture · 실행',authMode:'api',model:'gpt-6-sol'});
  const p=engine.createProject({name:'요약과 상세 확인'}),r=await engine.createRun({projectId:p.id,sessionId:s.id,goal:'결과를 확인하고 판단합니다',
   criteria:[{id:'confirm',type:'manual',label:'실제 회신 확인'}]});
  const d={id:crypto.randomUUID(),runId:r.id,projectId:p.id,sessionId:s.id,version:1,kind:'work',status:'succeeded',createdAt:1000,finishedAt:1001,
   body:'PRIVATE_BODY · 사용자 요청 전문',sentBody:'PRIVATE_SENT · 전달 전문',result:'실제 fixture 결과입니다.\n수정 내용과 검증을 확인했습니다.',
   diagnostic:'EPERM · 도구 진단',commandLog:['\tssh\thost'],attempts:[],inReplyTo:'previous-reply-id',hardwareExecution:{state:'completed',executionId:'fixture-execution'}};
  for(let n=0;n<46;n++)store.put('deliveries',{...d,id:crypto.randomUUID(),createdAt:n+1,finishedAt:n+2,result:'지난 회신 '+n});
  r.criteria[0].evidence=[{source:'manual',at:1,detail:'초기 검증 근거',version:1}];
  store.put('deliveries',d);Object.assign(r,{status:'awaiting_user',lastDeliveryId:d.id,lastResult:'PRIVATE_RUN_RESULT'});store.put('runs',r);
  const status=engine.resources.status.bind(engine.resources);engine.resources.status=()=>({...status(),executions:[{executionId:d.id,verification:{evidence:'전용 작업 검증 근거'}}]});
  await send('Page.navigate',{url:f.link});await sleep(800);
  await evaluate(`window.nativeFetch=window.fetch;window.requests=[];window.fetch=(url,init)=>{requests.push({url:String(url),method:init?.method||'GET',body:init?.body});
   if(String(url)==='/api/state/summary'&&window.holdStates>0){window.holdStates--;
    const fail=window.heldStateFailure,mark=window.heldStateMark;window.heldStateFailure=false;window.heldStateMark=false;
    const pending=fail?Promise.resolve(new Response(JSON.stringify({error:'old state failure'}),{status:503}))
     :nativeFetch(url,init).then(async response=>{const value=await response.json();if(mark)value.staleAuthMarker='OLD_AUTH_STATE';
       return new Response(JSON.stringify(value),{status:response.status,headers:{'Content-Type':'application/json'}})});
    return new Promise(resolve=>{window.stateReleases.push(()=>pending.then(resolve))})}
   if(window.deferCriterion&&/\\/criteria\\//.test(String(url))){window.deferCriterion=false;const pending=nativeFetch(url,init);
    return new Promise(resolve=>{window.releaseCriterion=()=>pending.then(resolve)})}
   if(window.failDetail&&String(url)==='/api/deliveries/${d.id}'){window.failDetail=false;return Promise.resolve(new Response(JSON.stringify({error:'fixture failure'}),{status:503}))}
   if(window.deferDetail&&/^\\/api\\/deliveries\\/[^/]+$/.test(String(url))){window.deferDetail=false;return new Promise(resolve=>{window.releaseDetail=()=>nativeFetch(url,init).then(resolve)})}
   return nativeFetch(url,init)}`);
  expect(`${label} home receives only summary not legacy state or raw payload`,await evaluate(`(async()=>{const{ui}=await import('/ui.js');const text=JSON.stringify(ui.state);
   return ui.state.projection==='summary'&&!text.includes('PRIVATE_BODY')&&!text.includes('PRIVATE_SENT')&&!text.includes('PRIVATE_RUN_RESULT')
   &&!performance.getEntriesByType('resource').some(e=>new URL(e.name).pathname==='/api/state')})()`));
  await shot('home-summary');
  await evaluate(`(async()=>{const{ui}=await import('/ui.js');let state=ui.state;window.appliedStateMarkers=[];
   Object.defineProperty(ui,'state',{configurable:true,get:()=>state,set:value=>{appliedStateMarkers.push(value.staleAuthMarker||'current');state=value}});
   window.stateStart=requests.filter(r=>r.url==='/api/state/summary').length;window.holdStates=2;window.stateReleases=[];
   const{refresh}=await import('/core.js');window.firstState=refresh();window.followupsDone=false})()`);
  await until('stateReleases.length===1');
  await evaluate(`(async()=>{const{refresh}=await import('/core.js');window.followups=Promise.all([refresh(),refresh(),refresh()]).then(()=>{followupsDone=true});})()`);
  expect(`${label} browser refresh singleflight starts one HTTP read`,await evaluate(`requests.filter(r=>r.url==='/api/state/summary').length-stateStart===1`));
  await evaluate('stateReleases[0]()');await until('stateReleases.length===2');
  expect(`${label} await callers wait for their queued follow-up`,await evaluate('!followupsDone'));
  await setValue('#home-quick-text','입력 보존 fixture');
  await evaluate(`window.homeDraft=document.getElementById('home-quick-text');homeDraft.focus();homeDraft.setSelectionRange(2,4)`);
  await evaluate('stateReleases[1]();');await evaluate('Promise.all([firstState,followups])');
  expect(`${label} repeated browser refreshes coalesce to two HTTP reads`,await evaluate(`requests.filter(r=>r.url==='/api/state/summary').length-stateStart===2`));
  expect(`${label} state refresh preserves home form value caret and focus`,await evaluate(`document.activeElement===homeDraft&&homeDraft.value==='입력 보존 fixture'&&homeDraft.selectionStart===2`));
  await evaluate(`(async()=>{window.holdStates=1;window.stateReleases=[];window.heldStateFailure=true;const{refresh}=await import('/core.js');window.firstState=refresh()})()`);
  await until('stateReleases.length===1');await evaluate(`(async()=>{const{refresh}=await import('/core.js');window.followups=refresh()})()`);
  await evaluate('stateReleases[0]()');await evaluate('Promise.all([firstState,followups])');
  expect(`${label} queued successful refresh suppresses older connection failure`,
   await evaluate(`(async()=>{const{ui}=await import('/ui.js');return !ui.apiIssue&&ui.state.projection==='summary'})()`));
  await evaluate(`(async()=>{window.holdStates=4;window.stateReleases=[];window.continuousApplied=appliedStateMarkers.length;
   window.continuousDone=[];window.continuousWaits=[];const{refresh}=await import('/core.js');
   window.continuousWaits.push(refresh().then(()=>continuousDone.push(0)))})()`);
  for(let n=0;n<3;n++){
   await until(`stateReleases.length===${n+1}`);
   await evaluate(`(async()=>{const{refresh}=await import('/core.js');continuousWaits.push(refresh().then(()=>continuousDone.push(${n+1})))})()`);
   await evaluate(`stateReleases[${n}]()`);await until(`stateReleases.length===${n+2}`);
   expect(`${label} continuous updates publish snapshot and settle ticket ${n}`,await evaluate(`appliedStateMarkers.length-continuousApplied===${n+1}&&continuousDone.includes(${n})`));
  }
  await evaluate('stateReleases[3]()');await evaluate('Promise.all(continuousWaits)');

  await evaluate(`(async()=>{window.holdStates=1;window.stateReleases=[];window.heldStateMark=true;
   const{refresh}=await import('/core.js');window.firstState=refresh()})()`);await until('stateReleases.length===1');
  await evaluate(`(async()=>{const{ui}=await import('/ui.js');ui.authGeneration++;const{view}=await import('/core.js');view('goals')})()`);
  await evaluate('stateReleases[0]()');await evaluate('firstState');
  expect(`${label} old auth generation state never reaches the browser state writer`,await evaluate(`!appliedStateMarkers.includes('OLD_AUTH_STATE')`));
  expect(`${label} pending refresh respects current navigation`,
   await evaluate(`(async()=>{const{ui}=await import('/ui.js');return ui.currentView==='goals'&&!document.getElementById('view-goals').hidden})()`));
  await evaluate(`(async()=>{const{view}=await import('/core.js');view('home')})()`);

  await click(`[data-run="${r.id}"]`);await until(`!!document.querySelector('[data-delivery-record="${d.id}"]')`);await sleep(200);
  expect(`${label} closed history loads metadata only`,await evaluate(`requests.filter(x=>/^\\/api\\/deliveries\\/[^/]+$/.test(x.url)).length===0
   &&document.getElementById('run-detail').textContent.includes('Codex는 네트워크 허용이 필요')`));
  expect(`${label} first record page is limited to ten`,await evaluate(`document.querySelectorAll('#run-detail [data-delivery-record]').length===10`));
  for(let n=0;n<5;n++){if(!await evaluate(`!!document.querySelector('[data-history-more]')`))break;await click('[data-history-more]');await sleep(160);}
  expect(`${label} all old metadata remains reachable`,await evaluate(`document.querySelectorAll('#run-detail [data-delivery-record]').length===47`));
  await evaluate(`window.deferDetail=true;window.oldRecord=document.querySelector('[data-delivery-record="${d.id}"]')`);
  await click(`[data-delivery-record="${d.id}"]>summary`);await until(`typeof releaseDetail==='function'`);
  expect(`${label} record detail loads only after opening`,await evaluate(`oldRecord.open&&oldRecord.textContent.includes('읽는 중')`));
  r.reason='fixture 상태 갱신';store.put('runs',r);await refresh();await until('!oldRecord.isConnected');
  expect(`${label} pending detail node was replaced`,await evaluate('!oldRecord.isConnected'));
  await evaluate('releaseDetail()');await until(`document.querySelector('[data-delivery-record="${d.id}"] [data-record-body]').textContent.includes('실제 fixture 결과')`);
  expect(`${label} pending detail updates current replacement node`,
   await evaluate(`document.querySelector('[data-delivery-record="${d.id}"] [data-record-body]').textContent.includes('실제 fixture 결과')`));
  expect(`${label} reply target and hardware verification survive lazy read`,await evaluate(`document.querySelector('[data-delivery-record="${d.id}"]').textContent.includes('previous')
   &&document.querySelector('[data-delivery-record="${d.id}"]').textContent.includes('전용 작업 검증 기록')`));
  await shot('record-loaded',`[data-delivery-record="${d.id}"]`);
  const criterionRequests=()=>evaluate(`requests.filter(x=>x.url.endsWith('/criteria/confirm')).length`);
  await evaluate('window.deferCriterion=true;window.releaseCriterion=null');
  await click('[data-criterion-record="confirm"]>summary');await until('typeof releaseCriterion==="function"');
  r.reason='검증 기록 DOM 교체';store.put('runs',r);await refresh();await refresh();
  expect(`${label} criterion pending request is shared across refresh and replacement`,await criterionRequests()===1);
  await evaluate('releaseCriterion()');await until(`document.querySelector('[data-criterion-body]').textContent.includes('초기 검증 근거')`);
  expect(`${label} pending criterion response fills current DOM`,await evaluate(`document.querySelector('[data-criterion-body]').textContent.includes('초기 검증 근거')`));
  await refresh();expect(`${label} unchanged open criterion uses cached response`,await criterionRequests()===1);
  r.criteria[0].evidence.push({source:'manual',at:2,detail:'동일 버전 새 근거',version:1});store.put('runs',r);await refresh();
  await until(`document.querySelector('[data-criterion-body]').textContent.includes('동일 버전 새 근거')`);
  expect(`${label} same run version new evidence invalidates detail once`,await criterionRequests()===2);
  await evaluate('window.deferCriterion=true;window.releaseCriterion=null');
  r.criteria[0].evidence.push({source:'manual',at:3,detail:'화면 전환 검증',version:1});store.put('runs',r);await refresh();
  await until('typeof releaseCriterion==="function"');
  await evaluate(`(async()=>{const{view}=await import('/core.js');view('home')})()`);await evaluate('releaseCriterion()');await sleep(120);
  expect(`${label} criterion late navigation response does not paint`,await evaluate(`!document.querySelector('[data-criterion-body]').textContent.includes('화면 전환 검증')`));
  await evaluate(`(async()=>{const{view}=await import('/core.js');view('goals')})()`);await refresh();
  await until(`document.querySelector('[data-criterion-body]').textContent.includes('화면 전환 검증')`);
  expect(`${label} criterion navigation back retries once`,await criterionRequests()===4);
  await evaluate('window.deferCriterion=true;window.releaseCriterion=null');
  r.criteria[0].evidence.push({source:'manual',at:4,detail:'인증 전환 검증',version:1});store.put('runs',r);await refresh();
  await until('typeof releaseCriterion==="function"');
  await evaluate(`(async()=>{const{ui}=await import('/ui.js');window.savedCsrf=ui.csrf;ui.csrf+='-fixture-auth'})()`);await refresh();
  await until(`document.querySelector('[data-criterion-body]').textContent.includes('인증 전환 검증')`);await evaluate('releaseCriterion()');await sleep(100);
  expect(`${label} criterion auth change replaces pending identity request once`,await criterionRequests()===6);
  await evaluate(`(async()=>{const{ui}=await import('/ui.js');ui.csrf=savedCsrf})()`);await refresh();
  await evaluate(`document.querySelector('[data-delivery-record="${d.id}"]').open=false;window.deferDetail=true;window.releaseDetail=null`);
  await click('[data-manual="confirm"]');await until('typeof releaseDetail==="function"');
  expect(`${label} manual loading has no seen/approval controls`,await evaluate(`document.getElementById('manual-dialog').open&&!document.querySelector('[data-manual-seen]')
   &&!document.querySelector('[data-manual-decide="approve"]')`));await shot('manual-loading');
  const latest={...d,id:crypto.randomUUID(),createdAt:2000,finishedAt:2001,result:'새로운 최신 결과입니다.\n확인할 내용입니다.'};store.put('deliveries',latest);r.lastDeliveryId=latest.id;store.put('runs',r);
  await refresh();await evaluate('releaseDetail()');await sleep(150);
  expect(`${label} late old response cannot populate changed manual target`,await evaluate(`!document.querySelector('[data-manual-decide="approve"]')
   &&!document.getElementById('manual-body').textContent.includes('실제 fixture 결과')`));
  await click('[data-close="manual-dialog"]');await click('[data-manual="confirm"]');await until('!!document.querySelector("[data-manual-seen]")');
  expect(`${label} exact latest result loaded before acknowledgment`,await evaluate(`document.querySelector('[data-manual-result]').dataset.manualResult==='${latest.id}'
   &&document.querySelector('[data-manual-decide="approve"]').disabled`));
  await setValue('#manual-detail','입력한 승인 메모');await evaluate(`window.manualNote=document.getElementById('manual-detail');manualNote.focus();manualNote.setSelectionRange(2,4)`);
  await refresh();
  expect(`${label} unchanged refresh preserves manual note focus and cursor`,await evaluate(`document.activeElement===manualNote&&manualNote.value==='입력한 승인 메모'&&manualNote.selectionStart===2`));
  await click('[data-manual-seen]');expect(`${label} acknowledgment enables only loaded result`,await evaluate(`!document.querySelector('[data-manual-decide="approve"]').disabled`));
  await shot('manual-loaded');
  await evaluate(`(async()=>{const{ui}=await import('/ui.js');ui.csrf+='-fixture-auth';const{validateManual}=await import('/views/manual.js');validateManual()})()`);
  expect(`${label} ready manual auth change disables approval`,await evaluate(`document.querySelector('[data-manual-decide="approve"]').disabled`));
  await evaluate(`(async()=>{const{ui}=await import('/ui.js');ui.csrf=savedCsrf})()`);
  await click('[data-close="manual-dialog"]');await evaluate('window.deferDetail=true;window.releaseDetail=null');await click('[data-manual="confirm"]');
  await until('typeof releaseDetail==="function"');
  await evaluate(`(async()=>{const{ui}=await import('/ui.js');ui.csrf+='-fixture-auth'})()`);await refresh();await evaluate('releaseDetail()');await sleep(120);
  expect(`${label} pending manual auth change rejects old response`,await evaluate(`!document.querySelector('[data-manual-seen]')&&!document.querySelector('[data-manual-decide="approve"]')`));
  await evaluate(`(async()=>{const{ui}=await import('/ui.js');ui.csrf=savedCsrf})()`);
  await click('[data-close="manual-dialog"]');await evaluate('window.deferDetail=true;window.releaseDetail=null');await click('[data-manual="confirm"]');
  await until('typeof releaseDetail==="function"');
  await evaluate(`(async()=>{const{view}=await import('/core.js');view('home')})()`);await evaluate('releaseDetail()');await sleep(120);
  expect(`${label} navigation closes manual and rejects pending response`,await evaluate(`!document.getElementById('manual-dialog').open&&!document.querySelector('[data-manual-seen]')`));
  await evaluate(`(async()=>{const{view}=await import('/core.js');view('goals')})()`);await refresh();
  await evaluate('window.deferDetail=true;window.releaseDetail=null');await click('[data-manual="confirm"]');
  await until('typeof releaseDetail==="function"');store.purge('deliveries',latest.id);await refresh();await evaluate('releaseDetail()');await sleep(150);
  expect(`${label} deleted result cannot be approved`,await evaluate(`!document.querySelector('[data-manual-decide="approve"]')
   &&document.getElementById('manual-body').textContent.includes('읽지 못했습니다')`));
  await click('[data-close="manual-dialog"]');store.put('deliveries',latest);r.lastDeliveryId=d.id;store.put('runs',r);await refresh();
  await evaluate('window.failDetail=true');await click('[data-manual="confirm"]');await sleep(150);
  expect(`${label} failed detail read has no approval`,await evaluate(`!document.querySelector('[data-manual-decide="approve"]')
   &&document.getElementById('manual-body').textContent.includes('읽지 못했습니다')`));
  await click('[data-close="manual-dialog"]');
  await evaluate(`(async()=>{const{configureManual}=await import('/views/manual.js');const{refresh}=await import('/core.js');configureManual({refresh});configureManual({refresh})})()`);
  await click('[data-manual="confirm"]');await until('!!document.querySelector("[data-manual-seen]")');
  await click('[data-manual-seen]');await click('[data-manual-decide="approve"]');await until('!document.getElementById("manual-dialog").open');
  expect(`${label} reconfigured manual posts once with exact seen ID`,
   await evaluate(`requests.filter(x=>x.url==='/api/runs/${r.id}/manual').length===1
    &&requests.some(x=>x.url==='/api/runs/${r.id}/manual'&&JSON.parse(x.body).seen==='${d.id}')`));
  expect(`${label} fixture approval completes without model execution`,engine.run(r.id).status==='completed'&&modelCalls===0);
  expect(`${label} no JavaScript exception`,!f.problems.some(p=>p.startsWith('exception:')||p.startsWith('console.error:')),JSON.stringify(f.problems));
 }finally{await f.close();}
}
await writeFile(path.join(out,'checks.json'),JSON.stringify({checks,failures,shots},null,2)+'\n');console.log(`RESULT ${checks} checks, ${shots.length} screenshots, ${failures.length} failures`);
if(failures.length)process.exitCode=1;
