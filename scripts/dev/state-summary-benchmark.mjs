// Synthetic 20k-delivery HTTP benchmark; isolated in-memory Store, fake adapter, random port.
import {mkdir,mkdtemp,rm,writeFile} from 'node:fs/promises';
import os from 'node:os';import path from 'node:path';import {performance} from 'node:perf_hooks';
import {Store} from '../../src/core/store.js';import {Engine} from '../../src/engine.js';import {CliAdapters} from '../../src/agents/adapters.js';
import {startServer} from '../../src/web/server.js';
const root=await mkdtemp(path.join(os.tmpdir(),'rt-summary-benchmark-')),out=path.resolve('artifacts/state-summary');await mkdir(out,{recursive:true});
const store=new Store(),adapters=new CliAdapters();let calls=0;adapters.deliver=async()=>{calls++;throw Error('no model execution');};
const engine=new Engine(store,{adapters}),session=await engine.createSession({provider:'codex',cwd:root,model:'gpt-6-sol'});
const project=engine.createProject({name:'20k linked project benchmark'});
const run=await engine.createRun({projectId:project.id,sessionId:session.id,goal:'20k synthetic read benchmark',criteria:[{id:'confirm',type:'manual',label:'manual'}]});
const count=20000,body='PRIVATE_BODY_'+'q'.repeat(1024),result='Fixture summary.\n'+'z'.repeat(2048),diagnostic='d'.repeat(512),sentBody='request '.repeat(128);
store.put('meta',{id:'journal-deliveries-imported',done:true});
const insert=store.db.prepare('insert into deliveries(id,data)values(?,?)');
store.transaction(()=>{for(let n=0;n<count;n++){const d={id:'bench-'+n,runId:run.id,sessionId:session.id,kind:'work',status:'succeeded',version:1,
 createdAt:n,finishedAt:n+1,body,result,diagnostic,sentBody,attempts:[],commandLog:['ssh example.invalid']};insert.run(d.id,JSON.stringify(d));}});
Object.assign(run,{status:'awaiting_user',lastDeliveryId:'bench-19999',lastResult:'PRIVATE_RUN_LAST_RESULT'});store.put('runs',run);
const web=await startServer({store,engine,port:0,defaultCwd:root}),headers={Authorization:'Bearer '+web.adminToken};
try{
 const measure=async endpoint=>{const start=performance.now();const responses=await Promise.all([endpoint,'/decisions'].map(p=>fetch(web.origin+'/api'+p,{headers})));
  let bytes=0;for(const response of responses){if(!response.ok)throw Error(response.status);const reader=response.body.getReader();for(;;
  ){const{done,value}=await reader.read();if(done)break;bytes+=value.byteLength;}}
  return{milliseconds:Math.round((performance.now()-start)*10)/10,bytes,requests:2};};
 const legacy=[],summary=[];
 for(let n=0;n<3;n++){legacy.push(await measure('/state'));summary.push(await measure('/state/summary'));}
 const median=rows=>[...rows].sort((a,b)=>a.milliseconds-b.milliseconds)[1];
 const current=await(await fetch(web.origin+'/api/state/summary',{headers})).json();
 if(JSON.stringify(current).includes('PRIVATE_BODY')||JSON.stringify(current).includes('PRIVATE_RUN_LAST_RESULT'))throw Error('raw payload leaked');
 const report={timestampKST:new Intl.DateTimeFormat('sv-SE',{timeZone:'Asia/Seoul',dateStyle:'short',timeStyle:'medium'}).format(new Date()),
  projectLinked:true,platform:process.platform,arch:process.arch,node:process.version,cpu:os.cpus()[0].model,fixtureDeliveries:count,
  payloadPerDelivery:{body:body.length,result:result.length,diagnostic:diagnostic.length,sentBody:sentBody.length},legacy,summary,
  median:{legacy:median(legacy),summary:median(summary)},summaryDeliveryCount:current.deliveries.length,detailRequests:0,modelCalls:calls};
 report.byteReductionPercent=Math.round((1-report.median.summary.bytes/report.median.legacy.bytes)*10000)/100;
 if(report.byteReductionPercent<98)throw Error('summary payload was not bounded');
 await writeFile(path.join(out,'benchmark-20000-project.json'),JSON.stringify(report,null,2)+'\n');console.log(JSON.stringify(report,null,2));
}finally{await web.close();await engine.shutdown();store.close();await rm(root,{recursive:true,force:true});}
