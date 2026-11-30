// C1 상태 예시: 실패/보류/범위 제외/검증 완료를 임시 서버에서 확인한다. 실제 GPU/모델 실행 없음.
import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { openFixture, sleep } from './ui-fixture.mjs';
const repo=path.resolve(process.argv[2]||'.'),out=path.resolve(process.argv[3]||'artifacts/continuation-ux');
await mkdir(out,{recursive:true});
const failures=[],shots=[];let checks=0;
const expect=(name,ok,detail='')=>{checks++;console.log(`${ok?'PASS':'FAIL'} ${name}${ok?'':' '+detail}`);if(!ok)failures.push(name);};
for(const[label,size]of[['desktop-1280',{width:1280,height:900}],['mobile-390',{width:390,height:844,mobile:true}]]){
  const fx=await openFixture({repo,...size}),{engine,store,evaluate,send,click}=fx;
  try{
    fx.fake.settleRequests();engine.dataDir=fx.dir;
    for(const r of store.all('runs'))store.purge('runs',r.id);
    for(const p of store.all('projects'))store.purge('projects',p.id);
    const session=store.all('sessions')[0];session.name='Mac 실행 · 예시';session.state='idle';store.put('sessions',session);
    const p=engine.createProject({name:'예시 · 다음 단계 계획 확인'});
    p.autopilot={mode:'step',steps:0,failures:0,log:[],stopped:null};
    p.intake={status:'confirmed',planApprovalRequired:true,revision:1,folder:fx.dir,questions:[],requirement:'다음 계획만 확인. 새 GPU 실험은 보류.',
      lead:{sessionId:session.id,provider:'codex'},spec:{outcome:'근거가 확인된 다음 작업 계획',done:'계획의 근거와 금지 조건 확인',
        constraints:'새 GPU 실험 보류 · GPU 사용 금지',limits:'재개 시 별도 승인 · 재시도 0회'},sources:{},
      attachments:[{id:'a1',name:'익명-경과-예시.md',hash:'example-document-hash'}],
      firstGoals:[{title:'다음 작업 계획 확인',description:'새 실험 없이 근거와 제약을 확인합니다.'}],goalChoices:[{id:crypto.randomUUID(),index:0,status:'proposed'}]};
    store.put('projects',p);
    const run=await engine.createRun({sessionId:session.id,projectId:p.id,workMode:'general',goal:p.intake.firstGoals[0].title,
      description:`${p.intake.firstGoals[0].title}\n${p.intake.firstGoals[0].description}`,completion:'confirm'});
    run.planBasis.candidateDigest=engine.planCandidateDigest(p,p.intake.goalChoices[0]);
    run.status='limit_reached';run.reason='예시: 확인 시간 상한에 도달했습니다. 자동 재시도하지 않습니다.';store.put('runs',run);
    let fresh=store.get('projects',p.id);Object.assign(fresh.intake.goalChoices[0],{status:'created',runId:run.id});store.put('projects',fresh);
    engine.syncContinuation(p.id);
    await send('Page.navigate',{url:fx.link});await sleep(1300);await click(`[data-project="${p.id}"]`);await sleep(300);
    const refresh=()=>evaluate(`(async()=>{const{refresh}=await import('/core.js');await refresh()})()`);
    const shot=async name=>{
      await evaluate(`document.getElementById('toast').hidden=true;window.scrollTo(0,0)`);await sleep(200);
      const layout=await evaluate(`({client:document.documentElement.clientWidth,scroll:document.documentElement.scrollWidth,width:innerWidth})`);
      expect(`${label} ${name} viewport`,layout.client===size.width&&layout.scroll===size.width&&layout.width===size.width,JSON.stringify(layout));
      const result=await send('Page.captureScreenshot',{format:'png',captureBeyondViewport:true});
      const png=Buffer.from(result.result.data,'base64'),file=path.join(out,`${name}-${label}.png`);
      expect(`${label} ${name} screenshot width`,png.readUInt32BE(16)===size.width*(size.mobile?2:1),String(png.readUInt32BE(16)));
      await writeFile(file,png);shots.push(file);console.log('SHOT '+file);
    };
    expect(`${label} failed goal is unresolved`,store.get('projects',p.id).continuation.items[0].status==='unresolved');
    await shot('ledger-failed-c1');
    fresh=store.get('projects',p.id);
    fresh.intake.firstGoals.push({title:'새 GPU 실험 · 보류',description:'이 예시 작업의 완료 범위에는 포함하지 않습니다.'});
    fresh.intake.goalChoices.push({id:crypto.randomUUID(),index:1,status:'skipped'});
    fresh.intake.planDeferred={at:engine.now(),digest:'example-deferred'};store.put('projects',fresh);engine.syncContinuation(p.id);
    await refresh();
    expect(`${label} deferred and skipped are not completed`,await evaluate(`document.getElementById('work-summary').innerText.includes('보류')`));
    await shot('ledger-held-c1');
    const exclusion=engine.decisions().items.find(i=>i.kind==='continuationitem'&&i.title.includes('새 GPU'));
    await engine.answerDecision({id:exclusion.id,option:'exclude',ledgerDigest:exclusion.ledgerDigest,text:'사용자가 이번 계획 확인 범위에서 새 GPU 실험을 제외한 예시'});
    const verified=engine.run(run.id);verified.status='completed';verified.reason='예시 근거 확인 완료';
    for(const c of verified.criteria)engine.record(verified,c,{source:c.type==='manual'?'manual':'actor',passed:true,detail:'예시: 계획 문서와 제약 확인'});
    store.put('runs',verified);
    fresh=store.get('projects',p.id);fresh.intake.planDeferred=null;store.put('projects',fresh);
    expect(`${label} server checks all required ledger evidence`,engine.finalizeContinuation(p.id,'예시: 계획 확인 범위의 근거 검증 완료').ok);
    await refresh();
    expect(`${label} final summary says project completion only after server verification`,await evaluate(`document.getElementById('work-summary').innerText.includes('필수 조건의 검증이 끝났습니다')`));
    await shot('ledger-complete-c1');
    await evaluate(`document.querySelector('[data-view="home"]').click()`);await sleep(200);
    expect(`${label} home separates completed work from active work`,
      await evaluate(`document.getElementById('home-recent').innerText.includes('완료한 작업')&&!document.getElementById('home-runs').querySelector('[data-project]')`));
    expect(`${label} no runtime exceptions`,!fx.problems.some(p=>!p.startsWith('log:')),JSON.stringify(fx.problems));
  }finally{await fx.close();}
}
await writeFile(path.join(out,'checks-c1.json'),JSON.stringify({checks,failures,shots},null,2));
console.log(`RESULT ${checks} checks, ${shots.length} screenshots, ${failures.length} failures`);process.exitCode=failures.length?1:0;
