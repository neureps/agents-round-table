import { mkdtemp, mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { Store } from '../src/core/store.js';
import { Engine } from '../src/engine.js';
import { dataDirectory } from '../src/core/util.js';
if (!process.argv.includes('--live')) { console.error('Usage: node scripts/review-smoke.js --live (Codex + Claude 구독 모델 호출 2회)');process.exit(1); }
const root=path.join(dataDirectory(),'smoke');await mkdir(root,{recursive:true,mode:0o700});
const cwd=await mkdtemp(path.join(root,'review-'));spawnSync('git',['init','--quiet'],{cwd});await writeFile(path.join(cwd,'proof.txt'),'GREEN BLUE\n');
const store=new Store(path.join(cwd,'review.sqlite')),engine=new Engine(store);
const actor=await engine.createSession({provider:'codex',cwd,mode:'read-only'}),reviewer=await engine.createSession({provider:'claude',cwd,mode:'read-only'});
const run=await engine.createRun({sessionId:actor.id,reviewerId:reviewer.id,goal:'Small isolated review test: read proof.txt and report its content. Do not edit any files, use subagents, or create other sessions. A separate reviewer will confirm the exact text.',criteria:[{type:'file',label:'proof.txt includes GREEN BLUE',path:'proof.txt',contains:'GREEN BLUE'},{type:'reviewer',label:'Independently read proof.txt and confirm its trimmed content is exactly GREEN BLUE; provide the observed text as reason'}],maxIterations:1,maxMessages:2,maxMinutes:5});
engine.change(run.id,'resume');const deadline=Date.now()+240000;
while(Date.now()<deadline){await engine.tick();await Promise.all([...engine.running.values()].map(j=>j.promise));if(['completed','blocked','limit_reached'].includes(engine.run(run.id).status))break;}
const final=engine.run(run.id), deliveries=store.all('deliveries');const passed=final.status==='completed'&&final.messages===2&&deliveries.length===2&&deliveries[1].kind==='review'&&engine.session(actor.id).nativeId!==engine.session(reviewer.id).nativeId&&final.criteria[1].evidence[0]?.source==='reviewer';
const record={at:new Date().toISOString(),os:process.platform,node:process.version,cwd,passed,run:final,sessions:store.all('sessions'),deliveries};await writeFile(path.join(cwd,'validation.json'),JSON.stringify(record,null,2),{mode:0o600});
console.log(JSON.stringify({passed,status:final.status,requests:final.messages,actor:engine.session(actor.id).nativeId,reviewer:engine.session(reviewer.id).nativeId,evidence:final.criteria[1].evidence,record:path.join(cwd,'validation.json')}));await engine.shutdown();store.close();if(!passed)process.exitCode=1;
