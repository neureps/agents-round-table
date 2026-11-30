import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import https from 'node:https';
import { Store } from '../src/core/store.js';
import { ResourceAuthority } from '../src/hardware/resource-authority.js';
import { ResourceHost } from '../src/hardware/resource-host.js';
import { resourceRequest } from '../src/hardware/resource-network.js';
import { hash, secret } from '../src/core/util.js';

async function fixture(t){
 const dir=await fs.mkdtemp(path.join(os.tmpdir(),'roundtable-resource-host-'));await fs.chmod(dir,0o700);
 const certPath=path.join(dir,'cert.pem'),keyPath=path.join(dir,'key.pem'),credentialsPath=path.join(dir,'resource-server-credentials.json');
 assert.equal(spawnSync('openssl',['req','-x509','-newkey','rsa:2048','-nodes','-keyout',keyPath,'-out',certPath,'-days','1','-subj','/CN=resource-host-fixture'],{stdio:'ignore'}).status,0);await fs.chmod(keyPath,0o600);
 const token=secret(),store=new Store(),authority=new ResourceAuthority({store,nodeId:'selected-test-hub',manifestPath:path.join(dir,'resource-agent-connections.json'),inventory:async()=>({resources:[{localId:'virtual',kind:'cpu',name:'Virtual slot',details:{cores:1}}],observations:{gpuInventory:'unavailable'}})});
 await authority.initialize();authority.configure({enabled:true,hostNodeId:'selected-test-hub'});
 const grants={hubId:'selected-test-hub',credentials:[{tokenHash:hash(token),actor:{kind:'agent',nodeId:'participant-test-node',sessionId:'fixture-agent'}}]};await fs.writeFile(credentialsPath,JSON.stringify(grants),{mode:0o600});
 let host=new ResourceHost({authority,dataDir:dir});const settings={enabled:true,host:'127.0.0.1',port:0,certPath,keyPath,credentialsPath};
 t.after(async()=>{await host.close();await authority.close();store.close();await fs.rm(dir,{recursive:true,force:true});});
 return{dir,store,authority,token,settings,grants,get host(){return host;},replace:()=>{host=new ResourceHost({authority,dataDir:dir});return host;},connection:()=>({url:`https://127.0.0.1:${host.status().port}`,fingerprint:host.status().fingerprint,token})};
}

test('selected private authority TLS host persists its actual port and fixed principal without exposing credentials',async t=>{
 const f=await fixture(t);assert.equal((await f.host.restore()).active,false);await f.host.configure(f.settings);const before=f.host.status();
 const identity=await resourceRequest(f.connection(),{action:'identity'});assert.equal(identity.hubId,'selected-test-hub');assert.equal(identity.actor.sessionId,'fixture-agent');
 assert.equal(before.credentialCount,1);assert.ok(!JSON.stringify(before).includes(f.token));assert.ok(!JSON.stringify(before).includes(hash(f.token)));
 const saved=JSON.parse(await fs.readFile(path.join(f.dir,'resource-server.json'),'utf8'));assert.equal(saved.port,before.port);assert.equal((await fs.stat(path.join(f.dir,'resource-server.json'))).mode&0o777,0o600);
 await f.host.close();f.replace();await f.host.restore();assert.equal(f.host.status().port,before.port);assert.equal((await resourceRequest(f.connection(),{action:'identity'})).hubId,'selected-test-hub');
});

test('another selected hub never starts a local listener or silently grants from the local ledger',async t=>{
 const f=await fixture(t);await f.host.configure(f.settings);await f.host.configureAuthority({enabled:true,hostNodeId:'other-test-hub'});
 assert.equal(f.host.status().active,false);assert.equal(f.host.status().phase,'other-hub');assert.equal(f.authority.config().hostNodeId,'other-test-hub');
 await assert.rejects(f.host.configure(f.settings),/주관 기기로 선택한 경우에만/);assert.equal(f.authority.localScheduler.snapshot().reservations.length,0);
});

test('live reservations prevent changing authority, disabling the listener, or broadening credentials',async t=>{
 const f=await fixture(t);await f.host.configure(f.settings);
 const actor={kind:'agent',nodeId:'participant-test-node',sessionId:'fixture-agent'},r=f.authority.localScheduler.reserve(actor,{requestId:'live',resourceId:f.authority.localScheduler.snapshot().resources[0].id,taskId:'virtual-task',purpose:'No-load configuration guard',startAt:0,durationMs:1000});
 f.authority.localScheduler.start(actor,r.id,'virtual-execution');
 await assert.rejects(f.host.configureAuthority({enabled:true,hostNodeId:'other-test-hub'}),/진행/);await assert.rejects(f.host.configure({enabled:false}),/진행/);
 await fs.writeFile(f.settings.credentialsPath,JSON.stringify({...f.grants,credentials:[...f.grants.credentials,{tokenHash:hash(secret()),actor:{kind:'agent',nodeId:'other-node',sessionId:'other-agent'}}]}));
 await assert.rejects(f.host.configure({...f.settings,port:f.host.status().port}),/인증 범위/);assert.equal(f.host.status().active,true);
 f.authority.localScheduler.finish(actor,r.id,{executionId:'virtual-execution',evidence:'Virtual operation ended; no hardware process started.'});
});

test('invalid key permissions fail before replacing the listener; failed port replacement restores only the prior scope',async t=>{
 const f=await fixture(t);await f.host.configure(f.settings);const before=f.host.status();
 await fs.chmod(f.settings.keyPath,0o644);await assert.rejects(f.host.configure({...f.settings,port:before.port}),/0600/);assert.equal(f.host.status().port,before.port);await fs.chmod(f.settings.keyPath,0o600);
 const occupied=https.createServer({cert:await fs.readFile(f.settings.certPath),key:await fs.readFile(f.settings.keyPath)});await new Promise(r=>occupied.listen(0,'127.0.0.1',r));
 t.after(()=>new Promise(r=>{occupied.close(r);occupied.closeAllConnections();}));
 await assert.rejects(f.host.configure({...f.settings,port:occupied.address().port}));assert.equal(f.host.status().port,before.port);assert.equal(f.host.status().active,true);
 assert.equal((await resourceRequest(f.connection(),{action:'identity'})).actor.sessionId,'fixture-agent');
});
