import assert from 'node:assert/strict';
import { mkdir, mkdtemp, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { CliAdapters } from '../src/agents/adapters.js';
import { Store } from '../src/core/store.js';
import { Engine } from '../src/engine.js';
import { dataDirectory, id } from '../src/core/util.js';

// Opt-in only: uses the CLI account's model allowance. Never touches user sessions.
const providers = process.argv.slice(2).filter(p => ['codex','claude','gemini'].includes(p));
if (!providers.length) { console.error('Usage: npm run smoke -- codex [claude gemini] (실제 모델 사용량 발생)'); process.exit(1); }
const root = path.join(dataDirectory(), 'smoke'); await mkdir(root,{recursive:true,mode:0o700});
const cwd = await mkdtemp(path.join(root, 'roundtrip-'));
spawnSync('git',['init','--quiet'],{cwd});
const adapters = new CliAdapters(); const outcomes=[];
for(const provider of providers) {
  const s=adapters.session({provider,cwd,mode:'read-only',authMode:'subscription',name:'Roundtable isolated smoke'});
  const nonce=`roundtable-${id().slice(0,8)}`;
  const first=await adapters.deliver(s,{body:`This is an isolated transport test. Do not use tools, modify files or spawn agents. Remember the exact token ${nonce}. Reply only "remembered".`},{timeoutMs:120000});
  if(first.status!=='succeeded'){outcomes.push({provider,phase:'create',...first});console.log(JSON.stringify(outcomes.at(-1)));continue;}
  s.nativeId=first.nativeId;
  const second=await adapters.deliver(s,{body:'This is the second turn of the same transport test. Without using tools, give the exact remembered token from the first turn. Do not spawn agents. Reply only with that token.'},{timeoutMs:120000});
  const passed=second.status==='succeeded'&&second.nativeId===first.nativeId&&second.result.includes(nonce);
  outcomes.push({provider,cwd,nativeId:s.nativeId,phase:'create+resume',passed,status:second.status,result:second.result,reason:second.reason,authSource:first.authSource,firstUsage:first.usage,secondUsage:second.usage});
  console.log(JSON.stringify(outcomes.at(-1)));
}
// Real supervisor loop including a deliberate first-round external failure and follow-up.
if(providers.includes('codex')&&outcomes.find(o=>o.provider==='codex')?.passed) {
  await writeFile(path.join(cwd,'verify.mjs'),`import{readFileSync}from'node:fs';let value='';try{value=readFileSync('proof.txt','utf8')}catch{}if(value.trim()==='GREEN BLUE'){console.log('two-stage artifact verified');process.exit(0)}console.error('Append BLUE after GREEN in proof.txt; expected GREEN BLUE');process.exit(1);`);
  const store=new Store(path.join(cwd,'smoke.sqlite'));const engine=new Engine(store,{adapters});
  const s=await engine.createSession({provider:'codex',cwd,mode:'workspace-write',authMode:'subscription'});
  const r=await engine.createRun({sessionId:s.id,goal:'A tiny controlled two-turn test. On your FIRST request create proof.txt containing only GREEN. After the external verifier reports a failure and asks for BLUE, on the follow-up change proof.txt to GREEN BLUE. Use only local file edits; do not spawn agents. Do not modify verify.mjs.',criteria:[{label:'Two-stage file',type:'command',command:process.execPath,args:['verify.mjs']}],maxIterations:3,maxMinutes:5,maxNoProgress:3});
  engine.change(r.id,'resume');
  const deadline=Date.now()+240000;
  while(Date.now()<deadline) {
    await engine.tick(); await Promise.all([...engine.running.values()].map(j=>j.promise));
    const current=engine.run(r.id); if(['completed','blocked','limit_reached'].includes(current.status))break;
  }
  const final=engine.run(r.id), deliveries=store.all('deliveries');
  const passed=final.status==='completed'&&final.iteration===2&&new Set(deliveries.map(d=>engine.session(d.sessionId).nativeId)).size===1&&final.criteria[0].evidence.length===2&&!final.criteria[0].evidence[0].passed&&final.criteria[0].evidence[1].passed;
  outcomes.push({provider:'codex',phase:'supervisor',passed,status:final.status,iteration:final.iteration,nativeId:engine.session(s.id).nativeId,evidence:final.criteria[0].evidence});console.log(JSON.stringify(outcomes.at(-1)));
  await engine.shutdown(); store.close();
}
await writeFile(path.join(cwd,'validation.json'),JSON.stringify({at:new Date().toISOString(),os:process.platform,node:process.version,cwd,outcomes},null,2),{mode:0o600});
console.log(`검증 기록: ${path.join(cwd,'validation.json')}`);
if(outcomes.some(o=>!o.passed))process.exitCode=1;
