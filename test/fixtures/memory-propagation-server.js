// Cross-repo integration fixture: in-memory DB, localhost only, no real adapters.
import readline from 'node:readline';
import {mkdir,writeFile} from 'node:fs/promises';
import path from 'node:path';
import {id} from '../../src/core/util.js';
import {CliAdapters} from '../../src/agents/adapters.js';
import {Store} from '../../src/core/store.js';
import {Engine} from '../../src/engine.js';
import {startServer} from '../../src/web/server.js';
import {prepareMemoryDelivery} from '../../src/memory/context.js';
if(!process.argv[2])throw Error('fixture requires an explicit temporary work directory');
const workdir=path.resolve(process.argv[2]);await mkdir(workdir,{recursive:true,mode:0o700});
const store=new Store(),adapters=new CliAdapters(),calls=[];
adapters.deliver=async(session,delivery)=>{
  calls.push(structuredClone(delivery));const run=store.get('runs',delivery.runId),passed=calls.length>1;
  if(calls.length===2)await writeFile(path.join(workdir,'fixture-proof.txt'),'FIXED synthetic fixture\n');
  return {status:'succeeded',nativeId:session.nativeId||id(),result:JSON.stringify({criteria:run.criteria.filter(c=>c.type==='actor').map(c=>({id:c.id,passed,reason:passed?'합성 수정 확인':'합성 첫 시도 실패'})),
    memory:{observations:[passed?'합성 수정 후 파일 검증 자료를 만들었습니다.':'합성 실패: 첫 시도에 파일 검증 자료가 없었습니다.'],hypotheses:['합성 조건에서만 판단합니다.'],changedConditions:passed?['임시 fixture 파일 내용을 FIXED로 수정했습니다.']:[],nextActions:['별도 의미 검토가 필요합니다.']}})};
};
const engine=new Engine(store,{adapters});
const cycle=async()=>{await engine.tick();await Promise.all([...engine.running.values()].map(j=>j.promise));};
const web=await startServer({store,engine,port:0}),projectId='fixture-project';
store.put('projects',{id:projectId,name:'합성 전파 fixture',intake:{spec:{outcome:'합성 목표'},questions:[]}});
store.put('journal',{id:'project:'+projectId,projectId,revision:1,createdAt:Date.now(),notes:'합성 관찰: 조건이 바뀐 재시도를 기록했습니다.'});
await new Promise(r=>setImmediate(r));
const session=await engine.createSession({provider:'codex',cwd:workdir,mode:'workspace-write'});
const initial=await engine.createRun({projectId,sessionId:session.id,decisionFlow:false,goal:'합성 실패 뒤 수정과 검증',criteria:[{label:'합성 보고',type:'actor'},{label:'실제 임시 파일 검증',type:'file',path:'fixture-proof.txt',contains:'FIXED'}]});
engine.change(initial.id,'resume');await cycle();
const failed=structuredClone(engine.run(initial.id));
await cycle();
const fixed=structuredClone(engine.run(initial.id));
if(failed.criteria.every(c=>c.status==='passed')||fixed.status!=='completed')throw Error('fixture failure/fix evaluation did not execute');
await new Promise(r=>setImmediate(r));engine.memory.ensure(projectId);
engine.memory.policy(projectId,{shareProjectMemory:true,useExternalContext:true});
const issued=engine.memoryConnections.create(projectId,{name:'합성 외부 도구',scopes:['project:read','context:write']});
const print=value=>process.stdout.write(JSON.stringify(value)+'\n');
print({schemaVersion:1,kind:'roundtable-memory-connection',sourceInstanceId:issued.setup.sourceInstanceId,projectId,endpoint:web.origin+issued.setup.endpointPath,token:issued.token,scopes:issued.scopes});
for await(const line of readline.createInterface({input:process.stdin})) {
  const command=JSON.parse(line);
  if(command.action==='close')break;
  if(command.action==='edit') {
    const entry=store.get('journal','project:'+projectId);store.put('journal',{...entry,revision:entry.revision+1,notes:command.withdraw?'':'수정한 합성 관찰'});
    await new Promise(r=>setImmediate(r));engine.memory.ensure(projectId);print({ok:true});
  } else if(command.action==='next-delivery') {
    const beforeCompletion=store.get('projects',projectId).completion||null;
    const goal=await engine.createRun({projectId,sessionId:session.id,decisionFlow:false,goal:'합성 다음 전달',criteria:[{label:'합성 실행 확인',type:'actor'},{label:'소유자 별도 판단',type:'manual'}]});
    const before=structuredClone(engine.run(goal.id));engine.change(goal.id,'resume');await cycle();
    const sent=calls.at(-1),persisted=store.get('deliveries',sent.id),after=engine.run(goal.id);
    print({body:sent.body,manifest:sent.memoryContext,bodyMatchesSaved:persisted.sentBody===sent.body,manifestMatchesSaved:JSON.stringify(persisted.memoryContext)===JSON.stringify(sent.memoryContext),beforeStatus:before.status,afterStatus:after.status,manualStatus:after.criteria.find(c=>c.type==='manual').status,completionUnchanged:JSON.stringify(store.get('projects',projectId).completion||null)===JSON.stringify(beforeCompletion),fakeAdapterCalls:calls.length,initialFailure:failed.criteria.some(c=>c.status==='failed'),initialFixed:fixed.status==='completed'});
  } else if(command.action==='inspect') {
    const d={id:'fixture-delivery',projectId,runId:null,version:0,kind:'work',body:'합성 요청',status:'not_sent',attempts:[]};
    const prepared=prepareMemoryDelivery(engine.memory,d,{projectId});
    print({memory:engine.memory.export(projectId),ownerSummary:engine.memoryConnections.ownerReportSummary(projectId),body:prepared.body,completion:store.get('projects',projectId).completion||null});
  } else if(command.action==='export')print(engine.memory.export(projectId));
  else if(command.action==='policy') {engine.memory.policy(projectId,command.policy);print({ok:true});}
  else print({error:'fixture_unknown_command'});
}
await web.close();await engine.shutdown();store.close();
