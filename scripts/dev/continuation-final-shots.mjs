// WO-17 final: compact setup, browser plan approval and serial fake goals. No real models, SSH or GPU execution.
import { mkdir, mkdtemp, rm, writeFile, readdir, readFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { openFixture, sleep } from './ui-fixture.mjs';
const repo=path.resolve(process.argv[2]||'.'), out=path.resolve(process.argv[3]||'artifacts/continuation-ux');
await mkdir(out,{recursive:true});
const failures=[],shots=[];
let checks=0;
const expect=(name,ok,detail='')=>{checks++;console.log(`${ok?'PASS':'FAIL'} ${name}${ok?'':' '+detail}`);if(!ok)failures.push(name);};
for(const [label,size] of [['desktop-1280',{width:1280,height:900}],['mobile-390',{width:390,height:844,mobile:true}],['mobile-360',{width:360,height:800,mobile:true}]]){
  const fx=await openFixture({repo,...size}), work=await mkdtemp(path.join(os.tmpdir(),'rt-plan-work-'));
  const {engine,store,evaluate,send,click,setValue}=fx;
  try{
    engine.dataDir=fx.dir;
    fx.fake.settleRequests();
    for(const run of store.all('runs')) store.purge('runs',run.id);
    for(const project of store.all('projects')) store.purge('projects',project.id);
    engine.adapters.deliver=async session=>({status:'succeeded',nativeId:session.nativeId||crypto.randomUUID(),result:JSON.stringify({fields:{},
      questions:[{field:'done',question:'완료할 때 무엇을 확인할까요?',blocking:true,options:['계획과 근거를 직접 확인'],
        recommended:'계획과 근거를 직접 확인',recommended_source:'일반 기본값',why:'새 실험은 시작하지 않고 다음 작업 계획만 정합니다.'}],keyword:'sample-plan',complete:false})});
    const makeRun=engine.createRun.bind(engine), calls=[];
    engine.createRun=async input=>{
      const run=await makeRun({...input,criteria:[...input.criteria,{id:'file',type:'file',path:'proof.txt',contains:'fixture proof',label:'파일 근거'}]});
      run.reservationSkipped=true;store.put('runs',run);return run;
    };
    let revised=false;
    const actual=engine.adapters.deliver.bind(engine.adapters);
    engine.adapters.deliver=async(session,delivery)=>{
      if(!['work','review','decision','autopilot_next'].includes(delivery.kind))return actual(session,delivery);
      calls.push({sessionId:session.id,kind:delivery.kind,runId:delivery.runId});
      const run=store.get('runs',delivery.runId);
      if(delivery.kind==='work')await writeFile(path.join(work,'proof.txt'),`fixture proof ${run.id} ${run.iteration}`);
      const action=revised?'approve':'revise';
      if(delivery.kind==='decision')revised=true;
      const result=delivery.kind==='work'?{criteria:[{id:'task',passed:true,reason:'파일 결과 저장'}]}
        :delivery.kind==='review'?{criteria:[],feedback:'사양과 파일 근거 확인'}
        :delivery.kind==='autopilot_next'?{done:true,reason:'승인한 두 항목의 근거 확인 완료',goals:[]}
        :{criteria:[{id:'user_confirm',passed:true,reason:'현재 근거와 리뷰 확인'}],decision:{action,summary:'현재 근거 검토',reason:'한 번 수정 후 검증',
          options:[{label:'확인',impact:'승인한 범위'}],recommendation:'확인',nextAction:'완료 근거 확인'}};
      return{status:'succeeded',nativeId:session.nativeId||crypto.randomUUID(),result:JSON.stringify(result)};
    };
    const project=engine.startIntakeSetup({requirement:'예시 · 기존 판독 근거를 확인하고 다음 계획을 정합니다. GPU 사용 금지. 재시도 0회.'});
    await engine.addAttachment(project.id,{name:'backlog-example.md',text:'예시: 기존 14건 판독 완료. 새 GPU 실험 보류. 현재 GPU 사용 금지.'});
    await send('Page.navigate',{url:fx.link});await sleep(1300);
    await evaluate(`location.hash='#project/${project.id}/intake'`);await sleep(700);
    const shot=async name=>{
      await evaluate(`document.getElementById('toast').hidden=true;window.scrollTo(0,0)`);
      const result=await send('Page.captureScreenshot',{format:'png',captureBeyondViewport:true}),file=path.join(out,`${name}-final-${label}.png`);
      const png=Buffer.from(result.result.data,'base64');
      expect(`${label} ${name} screenshot width`,png.readUInt32BE(16)===size.width*(size.mobile?2:1),String(png.readUInt32BE(16)));
      await writeFile(file,png);shots.push(file);console.log('SHOT '+file);
    };
    const layout=async name=>{
      await sleep(250);
      const result=await evaluate(`({width:innerWidth,client:document.documentElement.clientWidth,scroll:document.documentElement.scrollWidth,
        overflow:document.documentElement.scrollWidth>document.documentElement.clientWidth,small:[...document.querySelectorAll('.view:not([hidden]) button,.view:not([hidden]) summary')]
        .filter(e=>e.checkVisibility()&&e.getBoundingClientRect().height<43).map(e=>e.textContent.trim().slice(0,25))})`);
      expect(`${label} ${name} no overflow`,!result.overflow&&result.client===size.width&&result.width===size.width,JSON.stringify(result));
      expect(`${label} ${name} touch targets`,!size.mobile||!result.small.length,JSON.stringify(result.small));
    };
    await setValue('[data-setup-field="folder"]',work);
    expect(`${label} defaults are installed and explicit`,await evaluate(`document.querySelector('[data-setup-config]').textContent.includes('Codex')`));
    expect(`${label} model-role details folded`,await evaluate(`!document.querySelector('[data-adv^="setup-config-"]').open`));
    expect(`${label} setup can start with only folder input`,await evaluate(`!document.querySelector('[data-setup-start]').disabled`));
    await shot('setup-b');await layout('setup');
    await click('[data-setup-start]');await sleep(700);
    while(engine.intakeJobs?.get(project.id))await engine.intakeJobs.get(project.id);
    expect(`${label} setup button reaches required questions`,store.get('projects',project.id).intake.status==='waiting');
    await evaluate(`(async()=>{const{refresh}=await import('/core.js');await refresh()})()`);
    expect(`${label} required question and recommendation stay visible`,
      await evaluate(`!!document.querySelector('.intake-question .badge.danger')&&document.querySelector('[data-intake-rec]').checkVisibility()`));
    expect(`${label} typed answer is folded`,await evaluate(`!document.querySelector('[data-intake-text]').checkVisibility()`));
    await click('.intake-question details>summary');
    await setValue('[data-intake-text]','내 답을 입력하는 중입니다.');
    await sleep(100);
    const typing=store.get('projects',project.id);typing.name+=' · 입력';store.put('projects',typing);
    await evaluate(`(async()=>{const{refresh}=await import('/core.js');await refresh()})()`);
    expect(`${label} typed input and its open fold survive redraw`,
      await evaluate(`document.querySelector('[data-intake-text]').value==='내 답을 입력하는 중입니다.'&&document.querySelector('[data-intake-text]').checkVisibility()`));
    await click('.intake-question details>summary');
    await shot('questions-b');await layout('questions');
    const saved=store.get('projects',project.id);
    Object.assign(saved,{name:'예시 · 다음 작업 계획'});
    Object.assign(saved.intake,{status:'confirmed',revision:1,spec:{outcome:'실험 재개 전 확인할 계획과 근거',done:'두 문서의 근거와 다음 할 일을 확인',
      constraints:'GPU 사용 금지 · 외부 실행 금지',limits:'실험 재개는 별도 승인 · 재시도 0회'},questions:[],
      firstGoals:[{title:'기존 검토 근거 확인',description:'문서와 검토 대상 버전을 대조합니다.'},{title:'다음 판독 계획 정리',description:'보류 항목과 중단 조건을 정리합니다.'}],
      goalChoices:[{id:crypto.randomUUID(),index:0,status:'proposed'},{id:crypto.randomUUID(),index:1,status:'proposed'}]});
    store.put('projects',saved);
    await evaluate(`(async()=>{const{refresh}=await import('/core.js');await refresh()})()`);
    expect(`${label} plan command restrictions visible before approval`,await evaluate(`document.querySelector('.intake-plan').innerText.includes('GPU 사용 금지')`));
    expect(`${label} result delegation is unchecked`,await evaluate(`!document.querySelector('[data-plan-delegate]').checked`));
    await shot('plan-b');await layout('plan');
    await click('[data-plan-delegate]');
    const renamed=store.get('projects',project.id);renamed.name+=' · 확인';store.put('projects',renamed);
    await evaluate(`(async()=>{const{refresh}=await import('/core.js');await refresh()})()`);
    expect(`${label} intake delegation draft survives redraw`,await evaluate(`document.querySelector('[data-plan-delegate]').checked`));
    await click('[data-open-project]');await sleep(200);
    await evaluate(`(async()=>{const{refresh}=await import('/core.js');await refresh()})()`);
    expect(`${label} project delegation draft survives redraw`,await evaluate(`document.querySelector('[data-plan-delegate]').checked`));
    const changed=store.get('projects',project.id);changed.intake.firstGoals[0].description+=' 범위를 다시 확인합니다.';store.put('projects',changed);
    await evaluate(`(async()=>{const{refresh}=await import('/core.js');await refresh()})()`);
    expect(`${label} changed snapshot clears project delegation draft`,await evaluate(`!document.querySelector('[data-plan-delegate]').checked`));
    await evaluate(`location.hash='#project/${project.id}/intake'`);await sleep(200);
    expect(`${label} changed snapshot clears intake delegation draft`,await evaluate(`!document.querySelector('[data-plan-delegate]').checked`));
    await click('[data-plan-delegate]');
    await click('.intake-plan [data-decision-option="approve"]');await sleep(500);
    expect(`${label} browser approval persisted`,store.get('projects',project.id).intake.planApproval?.candidates.length===2);
    // Stop the initial question session from owning the plan and advance only the fake project chain.
    await engine.autoAdvance(project.id);
    let runs=store.all('runs').filter(r=>r.projectId===project.id);
    expect(`${label} first authorized candidate starts`,runs.length===1);
    await engine.autoAdvance(project.id);
    expect(`${label} second waits while first is open`,store.all('runs').filter(r=>r.projectId===project.id).length===1);
    const finish=async key=>{
      for(let n=0;n<35&&engine.run(key).status!=='completed';n++){
        await engine.tick();await Promise.all([...engine.running.values()].map(job=>job.promise));
      }
      expect(`${label} real engine completed ${key}`,engine.run(key).status==='completed',engine.run(key).reason);
    };
    await finish(runs[0].id);
    await engine.autoAdvance(project.id);
    runs=store.all('runs').filter(r=>r.projectId===project.id);
    expect(`${label} next approved candidate starts without asking again`,runs.length===2);
    await evaluate(`document.querySelector('[data-open-project]').click()`);await sleep(200);
    await evaluate(`(async()=>{const{refresh}=await import('/core.js');await refresh()})()`);
    await shot('running');await layout('running');
    await finish(runs[1].id);
    expect(`${label} server final completion`,engine.finalizeContinuation(project.id,'현재 두 항목의 파일·리뷰 근거 검증 완료').ok);
    await evaluate(`(async()=>{const{refresh}=await import('/core.js');await refresh()})()`);
    expect(`${label} exact two sessions in run roles`,new Set(runs.flatMap(r=>engine.runSessionIds(r))).size===2);
    expect(`${label} work review decision loop with one revision`,calls.filter(c=>c.runId===runs[0].id).map(c=>c.kind).join(',')
      ==='work,review,decision,work,review,decision');
    expect(`${label} one result area with artifacts and export`,await evaluate(`document.querySelectorAll('.work-result').length===1
      &&document.querySelector('.work-result').textContent.includes('proof.txt')&&!document.querySelector('.continuation-card')`));
    await shot('complete');await layout('complete');
    const downloads=path.join(out,`downloads-${label}`);await mkdir(downloads,{recursive:true});
    for(const file of await readdir(downloads))await rm(path.join(downloads,file));
    await send('Browser.setDownloadBehavior',{behavior:'allow',downloadPath:downloads});
    await click('[data-backlog-export]');
    let downloaded=[];for(let n=0;n<30;n++){downloaded=(await readdir(downloads)).filter(f=>f.endsWith('.md'));if(downloaded.length)break;await sleep(100);}
    expect(`${label} UI downloads Markdown`,downloaded.length===1);
    if(downloaded.length){const md=await readFile(path.join(downloads,downloaded[0]),'utf8');
      expect(`${label} download retains constraints and current evidence`,md.includes('GPU 사용 금지')&&md.includes('재시도 0회')&&md.includes('근거 참조'));
    }
    await click('[data-backlog-import]');await sleep(650);
    const imported=store.all('projects').find(p=>p.id!==project.id);
    expect(`${label} UI reimports as a fresh setup`,imported?.intake.status==='setup'&&imported.intake.attachments.length===1);
    expect(`${label} reimport does not restore approvals or completion`,!imported?.intake.planApproval&&!imported?.completion&&!imported?.continuation);
    await shot('reimport');await layout('reimport');
    expect(`${label} no runtime errors`,!fx.problems.some(p=>!p.startsWith('log:')),JSON.stringify(fx.problems));
  }finally{await fx.close();await rm(work,{recursive:true,force:true});}
}
await writeFile(path.join(out,'checks-final.json'),JSON.stringify({checks,failures,shots},null,2));
console.log(`RESULT ${checks} checks, ${shots.length} screenshots, ${failures.length} failures`);process.exitCode=failures.length?1:0;
