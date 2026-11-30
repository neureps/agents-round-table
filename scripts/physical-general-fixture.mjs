// Explicit physical integration fixture. Configuration arrives on stdin; no
// machine addresses, native IDs, credentials or local paths belong in Git.
import fs from 'node:fs/promises';
import path from 'node:path';
import https from 'node:https';
import { createHash, generateKeyPairSync, createPublicKey, diffieHellman, hkdfSync, randomBytes, createCipheriv } from 'node:crypto';
import { Store } from '../src/core/store.js';
import { PeerObserver } from '../src/devices/observation.js';
import { Engine } from '../src/engine.js';
import { ResourceAuthority } from '../src/hardware/resource-authority.js';
import { ResourceExecutor, virtualNoLoadExecutor } from '../src/hardware/resource-executor.js';
import { ResourceHost } from '../src/hardware/resource-host.js';
import { startServer } from '../src/web/server.js';
import { check, secret, hash } from '../src/core/util.js';

let raw='';for await(const chunk of process.stdin){raw+=chunk;check(raw.length<=65536,'Fixture configuration too large');}
const config=JSON.parse(raw);
check(config.virtualOnly===true&&['hub','participant'].includes(config.role)&&path.isAbsolute(config.dataDir),'Explicit isolated virtual-only fixture configuration required');
await fs.mkdir(config.dataDir,{recursive:true,mode:0o700});await fs.chmod(config.dataDir,0o700);
const save=async(name,value)=>{const file=path.join(config.dataDir,name);await fs.writeFile(file,JSON.stringify(value),{mode:0o600});await fs.chmod(file,0o600);};
const database=config.databaseFile||path.join(config.dataDir,'roundtable.sqlite');check(path.dirname(database)===config.dataDir,'Database must stay inside the isolated fixture directory');
const store=new Store(database);
let marked=false;try{marked=JSON.parse(await fs.readFile(path.join(config.dataDir,'physical-fixture-marker.json'),'utf8')).virtualOnly===true;}catch{}
check(marked||(store.all('sessions').length===0&&store.all('runs').length===0),'Refusing an existing non-fixture session/goal database');
await save('physical-fixture-marker.json',{virtualOnly:true,role:config.role});store.recover();
const observer=new PeerObserver(store);if(config.expectedNodeId)check(observer.node.nodeId===config.expectedNodeId,'Existing fixture node identity mismatch');
observer.rename(config.role==='hub'?'General fixture hub':'General fixture participant');
const nodeId=observer.node.nodeId,hubId=config.role==='hub'?nodeId:config.hubId,slot='shared-virtual-slot';
check(typeof hubId==='string'&&hubId.length>0,'Selected fixture hub identity required');
let closing=false,authority,web,resourceHost,pairing,timer;
const simple=virtualNoLoadExecutor(store),virtualKey=id=>'physical-virtual-verification:'+id;
const backend=config.role==='hub'?{
 validate:simple.validate,
 async execute(record){
  const deadline=Date.now()+(config.gateTimeoutMs||300000);
  let queued;
  while(!closing&&Date.now()<deadline){
   queued=authority.localScheduler.snapshot().reservations.find(r=>r.nodeId===config.peer?.nodeId&&r.sessionId===config.peer?.nativeId&&r.status==='queued');
   if(queued)break;await new Promise(r=>setTimeout(r,100));
  }
  const snapshot=authority.localScheduler.snapshot(),own=snapshot.reservations.find(r=>r.id===record.reservationId);
  const passed=Boolean(queued&&own?.status==='running'&&!closing);
  await save('queued-while-running.json',{passed,own,peer:queued||null,at:Date.now(),actualGPUWork:0});
  store.put('meta',{id:virtualKey(record.executionId),executionId:record.executionId,state:passed?'completed':'failed',evidence:passed?'Controlled virtual no-load operation ended after the other physical participant queued; no hardware workload ran.':'Controlled virtual fixture ended without the required peer queue; no hardware workload ran.'});
 },
 async inspect(record){return store.get('meta',virtualKey(record.executionId))||{executionId:record.executionId,state:'unknown'};}
}:simple;
const executor=new ResourceExecutor(store,{registry:new Map([['virtual-shared',backend]])});
const inventory=async()=>({resources:[{localId:'local-virtual-cpu',kind:'cpu',name:'Local virtual request metadata',details:{cores:1}},...(config.role==='hub'?[{localId:slot,kind:'gpu',name:'Shared virtual no-load slot',details:{backend:'virtual-no-load'}}]:[])],observations:{gpuInventory:'unavailable'}});
authority=new ResourceAuthority({store,nodeId,manifestPath:config.manifestPath||path.join(config.dataDir,'resource-agent-connections.json'),inventory,executor,executorBindings:[{id:'virtual-shared',name:'Shared virtual no-load executor',resourceLocalIds:[slot],resourceNodeIds:[hubId],sharedNoLoad:true}]});
await authority.initialize();authority.configure({enabled:true,hostNodeId:hubId});
const engine=new Engine(store,{resources:authority});await engine.adapters.probe();
resourceHost=new ResourceHost({authority,dataDir:config.dataDir});
let peerCredential;
if(config.role==='hub'){
 check(config.tls&&config.peer?.nodeId&&config.peer?.nativeId&&config.peer?.publicKey,'Fixed participant identity and public pairing key required');
 const token=secret();peerCredential={kind:'resource-agent',hubId,nodeId:config.peer.nodeId,nativeId:config.peer.nativeId,token};
 await save('peer-credential.pending.json',peerCredential);
 await save('resource-server-credentials.json',{hubId,credentials:[{tokenHash:hash(token),actor:{kind:'agent',nodeId:config.peer.nodeId,sessionId:config.peer.nativeId}}]});
 await resourceHost.configure({enabled:true,host:config.tls.host,port:config.tls.port??0,certPath:config.tls.certPath,keyPath:config.tls.keyPath,credentialsPath:path.join(config.dataDir,'resource-server-credentials.json')});
 const address=resourceHost.status(),publicKey=createPublicKey({key:Buffer.from(config.peer.publicKey,'base64'),format:'der',type:'spki'});check(publicKey.asymmetricKeyType==='x25519','X25519 public pairing key required');
 const own=generateKeyPairSync('x25519'),salt=randomBytes(32),iv=randomBytes(12),info='roundtable-physical-general-v1',recipientPublicKeyHash=createHash('sha256').update(Buffer.from(config.peer.publicKey,'base64')).digest('hex');
 const shared=diffieHellman({privateKey:own.privateKey,publicKey}),aes=Buffer.from(hkdfSync('sha256',shared,salt,Buffer.from(info),32)),cipher=createCipheriv('aes-256-gcm',aes,iv);cipher.setAAD(Buffer.from(recipientPublicKeyHash));
 const manifest={version:1,hubId,url:`https://${address.host}:${address.port}`,fingerprint:address.fingerprint,agents:{[config.peer.nativeId]:{credentialFile:'local-owner-file-required'}}};
 const body=JSON.stringify({credential:peerCredential,manifest,expiresAt:Date.now()+1800000});
 const encrypted=Buffer.concat([cipher.update(body),cipher.final()]);
 const envelope={version:1,algorithm:'X25519-HKDF-SHA256-AES-256-GCM',info,recipientPublicKeyHash,ephemeralPublicKey:own.publicKey.export({format:'der',type:'spki'}).toString('base64'),salt:salt.toString('base64'),iv:iv.toString('base64'),tag:cipher.getAuthTag().toString('base64'),ciphertext:encrypted.toString('base64')};
 let served=false;pairing=https.createServer({cert:await fs.readFile(config.tls.certPath),key:await fs.readFile(config.tls.keyPath),minVersion:'TLSv1.2'},(req,res)=>{if(served||req.method!=='GET'||req.url!=='/encrypted-credential'||req.headers.origin){res.writeHead(404);res.end();return;}served=true;res.writeHead(200,{'Content-Type':'application/json','Cache-Control':'no-store'});res.end(JSON.stringify(envelope));void save('pairing-delivery.json',{servedAt:Date.now(),plaintextReturned:false});});
 await new Promise((resolve,reject)=>{pairing.once('error',reject);pairing.listen(0,config.tls.host,resolve);});
 await save('pairing-public.json',{url:`https://${config.tls.host}:${pairing.address().port}/encrypted-credential`,fingerprint:address.fingerprint,hubId,recipientPublicKeyHash});
}
async function close(mode='wait'){
 if(closing)return;closing=true;clearInterval(timer);await engine.shutdown(mode);await resourceHost.close();await authority.close();await observer.close();await web.close();
 if(pairing)await new Promise(r=>{pairing.close(r);pairing.closeAllConnections();});store.close();await fs.unlink(path.join(config.dataDir,'connection.json')).catch(()=>{});await fs.unlink(path.join(config.dataDir,'peer-credential.pending.json')).catch(()=>{});process.exit(0);
}
web=await startServer({store,engine,observer,resourceHost,port:0,onShutdown:close});
await save('connection.json',{url:web.origin,token:web.adminToken,pid:process.pid,nodeId,hubId});
const info={role:config.role,webOrigin:web.origin,nodeId,hubId,pid:process.pid,virtualOnly:true,listener:resourceHost.status(),runtime:process.version};await save('ready-public.json',info);
timer=setInterval(()=>engine.tick().catch(()=>{}),250);process.on('SIGTERM',()=>close('abort'));process.on('SIGINT',()=>close('abort'));
console.log(JSON.stringify(info));
