import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile } from 'node:fs/promises';
import { spawnSync } from 'node:child_process';
import os from 'node:os';
import path from 'node:path';
import https from 'node:https';
import { Store } from '../src/core/store.js';
import { PeerObserver, sanitizeSnapshot, projectId, storedProjectId, directExchange } from '../src/devices/observation.js';
import { lanAddress } from '../src/core/tls.js';
import { id, secret } from '../src/core/util.js';

async function nodeFixture(t,options={}) {
  const store=new Store(),observer=new PeerObserver(store,options);t.after(async()=>{await observer.close();store.close();});
  const cwd=await mkdtemp(path.join(os.tmpdir(),'roundtable-peer-'));
  const session={id:id(),cwd,provider:'codex',nativeId:id(),interface:'cli',state:'idle'};
  store.put('sessions',session);const run={id:id(),cwd,sessionId:session.id,version:1,goal:'local project only',status:'paused',iteration:0,limits:{iterations:10},criteria:[{id:'c1',type:'command',label:'Test',status:'passed',command:'DO NOT EXPORT',args:['secret'],evidence:[{id:1,source:'command',passed:true,at:100,version:1,detail:'PRIVATE OUTPUT DO NOT EXPORT'}]}]};store.put('runs',run);store.event('run.created',{runId:run.id});
  return{store,observer,cwd,session,run,project:projectId(cwd)};
}
async function certificate() {
  const cwd=await mkdtemp(path.join(os.tmpdir(),'roundtable-tls-')),certPath=path.join(cwd,'cert.pem'),keyPath=path.join(cwd,'key.pem');
  const generated=spawnSync('openssl',['req','-x509','-newkey','rsa:2048','-nodes','-keyout',keyPath,'-out',certPath,'-days','1','-subj','/CN=roundtable-test'],{stdio:'pipe'});assert.equal(generated.status,0,generated.stderr.toString());return{certPath,keyPath};
}

test('explicit project scopes and DTO strip commands, output, absolute cwd, credentials and imported data',async t=>{
  const a=await nodeFixture(t);const empty=a.observer.snapshot([]);assert.equal(empty.projects.length,0);
  const snapshot=a.observer.snapshot([a.project]),serialized=JSON.stringify(snapshot);assert.equal(snapshot.projects.length,1);assert.ok(!serialized.includes(a.cwd));assert.ok(!serialized.includes('DO NOT EXPORT'));assert.ok(!serialized.includes('PRIVATE OUTPUT'));
  const remoteId=id();a.observer.grant({nodeId:remoteId,name:'WSL',sharedProjects:[a.project]});a.observer.receive(remoteId,{...snapshot,node:{...snapshot.node,id:remoteId,epoch:id()}});
  assert.equal(a.observer.snapshot([a.project]).node.id,a.observer.node.nodeId);assert.equal(a.observer.snapshot([a.project]).projects.length,1);assert.equal(a.observer.status().peers[0].canControl,false);
});

test('authenticated duplicate seq updates liveness; epoch change resets once; late old epoch is rejected',async t=>{
  let now=1000;const a=await nodeFixture(t,{now:()=>now}),b=await nodeFixture(t);a.observer.grant({nodeId:b.observer.node.nodeId,name:'WSL',sharedProjects:[a.project]});
  const first=b.observer.snapshot([b.project]);assert.equal(a.observer.receive(b.observer.node.nodeId,first),true);const localSeq=a.observer.snapshot([a.project]).node.seq;
  now+=1000;assert.equal(a.observer.receive(b.observer.node.nodeId,first),false);assert.equal(a.observer.status().peers[0].receivedAt,now);assert.equal(a.observer.snapshot([a.project]).node.seq,localSeq);
  const next={...first,node:{...first.node,epoch:id(),seq:0}};assert.equal(a.observer.receive(b.observer.node.nodeId,next),true);assert.throws(()=>a.observer.receive(b.observer.node.nodeId,first),/이전 epoch/);
  now+=30001;assert.equal(a.observer.status().peers[0].stale,true);
});

test('revoked credentials stay revoked and metadata cannot address another node or execute input',async t=>{
  const a=await nodeFixture(t),b=await nodeFixture(t);const grant=a.observer.grant({nodeId:b.observer.node.nodeId,name:'WSL',sharedProjects:[a.project]});assert.ok(grant.key.length>=32);assert.ok(!JSON.stringify(a.observer.status()).includes(grant.key));
  const snapshot=b.observer.snapshot([b.project]);snapshot.command='dangerous ignored field';snapshot.projects[0].runs[0].control='shutdown';const safe=sanitizeSnapshot(snapshot,b.observer.node.nodeId);assert.ok(!('command'in safe));assert.ok(!('control'in safe.projects[0].runs[0]));assert.equal(a.store.get('runs',a.run.id).status,'paused');
  assert.throws(()=>a.observer.receive(id(),snapshot),/폐기/);a.observer.revoke(b.observer.node.nodeId);assert.throws(()=>a.observer.receive(b.observer.node.nodeId,snapshot),/폐기/);assert.equal(a.observer.status().peers.length,0);
});

test('actual pinned TLS exchange carries each local snapshot in one connection; remote API control absent',async t=>{
  const a=await nodeFixture(t),b=await nodeFixture(t),cert=await certificate();const grant=a.observer.grant({nodeId:b.observer.node.nodeId,name:'WSL',sharedProjects:[a.project]});const listener=await a.observer.listen({...cert,port:0});
  b.observer.connect({nodeId:a.observer.node.nodeId,name:'Mac',url:`https://127.0.0.1:${listener.port}`,fingerprint:listener.fingerprint,key:grant.key,sharedProjects:[b.project]});await b.observer.tick();
  assert.equal(a.observer.status().peers[0].snapshot.node.id,b.observer.node.nodeId);assert.equal(b.observer.status().peers[0].snapshot.node.id,a.observer.node.nodeId);
  assert.equal(a.observer.status().peers[0].snapshot.projects[0].runs[0].id,b.run.id);assert.equal(b.observer.status().peers[0].snapshot.projects[0].runs[0].id,a.run.id);
  const certBytes=await readFile(cert.certPath);const status=await new Promise((resolve,reject)=>{const req=https.request(`https://127.0.0.1:${listener.port}/api/shutdown`,{method:'POST',ca:certBytes,checkServerIdentity:()=>undefined,headers:{Authorization:`Bearer ${grant.key}`}},res=>{res.resume();resolve(res.statusCode);});req.on('error',reject);req.end('{}');});assert.equal(status,404);
  assert.equal(a.store.get('runs',a.run.id).status,'paused');assert.equal(b.store.get('runs',b.run.id).status,'paused');
});

test('wrong TLS pin rejects before HTTP credential transmission; wrong key and node identity refused',async t=>{
  const a=await nodeFixture(t),b=await nodeFixture(t),cert=await certificate();const grant=a.observer.grant({nodeId:b.observer.node.nodeId,name:'WSL',sharedProjects:[a.project]});const listener=await a.observer.listen({...cert,port:0});let requests=0;a.observer.listener.on('request',()=>requests++);
  const peer={url:`https://127.0.0.1:${listener.port}`,key:grant.key,fingerprint:'a'.repeat(64)};await assert.rejects(()=>directExchange(peer,b.observer.snapshot([b.project])),/지문/);assert.equal(requests,0);
  peer.fingerprint=listener.fingerprint;peer.key=secret();await assert.rejects(()=>directExchange(peer,b.observer.snapshot([b.project])),/401/);
  peer.key=grant.key;await assert.rejects(()=>directExchange(peer,a.observer.snapshot([a.project])),/400/);assert.equal(a.observer.status().peers[0].snapshot,null);
});

test('network failure marks stale metadata, cannot stop local execution, and refuses public network endpoints',async t=>{
  const a=await nodeFixture(t,{exchange:async()=>{throw Error('offline');}});a.observer.connect({nodeId:id(),name:'remote',url:'https://127.0.0.1:49999',fingerprint:'b'.repeat(64),key:secret(),sharedProjects:[a.project]});await a.observer.tick();assert.equal(a.observer.status().peers[0].lastError,'offline');assert.equal(a.store.get('runs',a.run.id).status,'paused');assert.equal(a.observer.status().scope,'private-network');assert.throws(()=>a.observer.connect({nodeId:id(),name:'internet',url:'https://example.com',fingerprint:'b'.repeat(64),key:secret(),sharedProjects:[]}),/LAN/);assert.equal(a.observer.listener,null);
});

test('pairing expires and is single-use; successful client persists rotated revocable credential',async t=>{
  let now=Date.now();const a=await nodeFixture(t,{now:()=>now}),b=await nodeFixture(t),cert=await certificate();const grant=a.observer.grant({nodeId:b.observer.node.nodeId,name:'WSL',sharedProjects:[a.project]});const listener=await a.observer.listen({...cert,port:0});const peer={url:`https://127.0.0.1:${listener.port}`,fingerprint:listener.fingerprint,key:grant.key};
  now+=300001;await assert.rejects(()=>directExchange(peer,b.observer.snapshot([b.project])),/401/);
  const fresh=a.observer.grant({nodeId:b.observer.node.nodeId,name:'WSL',sharedProjects:[a.project]});peer.key=fresh.key;
  b.observer.connect({nodeId:a.observer.node.nodeId,name:'Mac',...peer,sharedProjects:[b.project]});await b.observer.tick();const rotated=b.store.get('peers',a.observer.node.nodeId).key;assert.notEqual(rotated,fresh.key);assert.ok(rotated.length>=32);assert.ok(!JSON.stringify(b.observer.status()).includes(rotated));
  now+=600;assert.ok(await directExchange(peer,b.observer.snapshot([b.project])),'one retry of the one-time key is allowed (a lost first response)');
  now+=600;await assert.rejects(()=>directExchange(peer,b.observer.snapshot([b.project])),/401/,'the second retry is refused');
  a.observer.revoke(b.observer.node.nodeId);await assert.rejects(()=>directExchange({...peer,key:rotated},b.observer.snapshot([b.project])),/401/);
});

test('late response from replaced connection cannot overwrite new peer configuration or credential',async t=>{
  let release;const gate=new Promise(resolve=>release=resolve);const b=await nodeFixture(t);const a=await nodeFixture(t,{exchange:async()=>{await gate;return{snapshot:b.observer.snapshot([b.project]),credential:secret()};}});const firstKey=secret();a.observer.connect({nodeId:b.observer.node.nodeId,name:'old',url:'https://127.0.0.1:4318',fingerprint:'a'.repeat(64),key:firstKey,sharedProjects:[a.project]});const pending=a.observer.tick();const newKey=secret();a.observer.connect({nodeId:b.observer.node.nodeId,name:'new',url:'https://127.0.0.1:4319',fingerprint:'b'.repeat(64),key:newKey,sharedProjects:[]});release();await pending;const current=a.store.get('peers',b.observer.node.nodeId);assert.equal(current.key,newKey);assert.equal(current.snapshot,undefined);assert.equal(current.name,'new');
});

 test('Tailscale address boundary is allowed without admitting public addresses or ambiguous syntax',()=>{
 for(const host of ['100.64.0.1','100.127.255.254','192.168.1.2'])assert.equal(lanAddress(host),true);
 for(const host of ['100.63.255.255','100.128.0.1','8.8.8.8','100.64..1','100.64.1.256','example.com'])assert.equal(lanAddress(host),false);
});

test('listener can bind one private address and stop without disabling observation',async t=>{
 const a=await nodeFixture(t),b=await nodeFixture(t),cert=await certificate();
 await assert.rejects(()=>a.observer.listen({...cert,host:'8.8.8.8',port:0}),/바인딩/);
 await assert.rejects(()=>a.observer.listen({...cert,host:'localhost',port:0}),/바인딩/);
 // 127.0.0.2 is not assigned by default on macOS. An explicit assigned
 // loopback address exercises selected-address advertisement portably.
 const first=await a.observer.listen({...cert,host:'127.0.0.1',port:0});
 assert.deepEqual(first.addresses,[`https://127.0.0.1:${first.port}`]);
 a.observer.grant({nodeId:b.observer.node.nodeId,name:'peer',sharedProjects:[]});
 a.observer.receive(b.observer.node.nodeId,b.observer.snapshot([b.project]));
 await Promise.all([a.observer.stopListener(),a.observer.stopListener()]);
 assert.equal(a.observer.listener,null);assert.equal(a.observer.listenerInfo,null);assert.equal(a.observer.closed,false);
 assert.equal(a.observer.status().peers[0].snapshot.node.id,b.observer.node.nodeId);
 await a.observer.listen({...cert,host:'127.0.0.1',port:0});
 assert.ok(a.observer.listener);assert.equal(a.store.all('deliveries').length,0);
});

test('observation snapshot carries each agent\'s name and role, tolerates peers that omit them, and accepts a pausing goal',async t=>{
  const a=await nodeFixture(t);
  a.store.put('sessions',{...a.session,name:'ar-lab-box',role:'coordinator'});a.store.put('runs',{...a.run,status:'pausing'});
  const snapshot=a.observer.snapshot([a.project]);
  const mine=snapshot.projects[0].sessions.find(s=>s.id===a.session.id);assert.equal(mine.name,'ar-lab-box');assert.equal(mine.role,'coordinator');
  assert.equal(snapshot.projects[0].runs[0].status,'paused','a closing goal goes out as paused for older versions');
  const safe=sanitizeSnapshot(JSON.parse(JSON.stringify(snapshot)),a.observer.node.nodeId);
  assert.equal(safe.projects[0].sessions[0].role,'coordinator');
  assert.equal(safe.projects[0].runs[0].status,'paused');
  const newer=JSON.parse(JSON.stringify(snapshot));newer.projects[0].runs[0].status='pausing';
  assert.equal(sanitizeSnapshot(newer,a.observer.node.nodeId).projects[0].runs[0].status,'pausing','a receiver still accepts the state from a newer peer');
  const wire=JSON.parse(JSON.stringify(snapshot));wire.projects[0].sessions[0].name='x'.repeat(500);wire.projects[0].sessions[0].role='root';wire.projects[0].sessions[0].secret='not exported';
  const cleaned=sanitizeSnapshot(wire,a.observer.node.nodeId).projects[0].sessions[0];assert.equal(cleaned.name.length,100);assert.equal(cleaned.role,null);assert.equal('secret' in cleaned,false);
  const older=JSON.parse(JSON.stringify(snapshot));delete older.projects[0].sessions[0].name;delete older.projects[0].sessions[0].role;
  const legacy=sanitizeSnapshot(older,a.observer.node.nodeId).projects[0].sessions[0];assert.equal(legacy.name,'');assert.equal(legacy.role,null);
});

test('the observation listener setting is saved (0600), restored after a restart, refused with a loose key and rolled back when it cannot be applied', async t => {
  if (process.platform === 'win32') return;
  const { mkdtemp: mk, stat, chmod, writeFile } = await import('node:fs/promises');
  const dir = await mk(path.join(os.tmpdir(), 'roundtable-listener-')), store = new Store(), cert = await certificate(), made = [];
  t.after(async () => { for (const o of made) await o.close(); store.close(); });
  const observer = () => { const o = new PeerObserver(store, { dataDir: dir }); made.push(o); return o; };
  const a = observer(), file = path.join(dir, 'observation-listener.json');
  assert.equal((await a.restoreListener()).enabled, false, 'nothing saved yet');
  const status = await a.configureListener({ enabled: true, ...cert, host: '127.0.0.1', port: 0 });
  assert.equal(status.enabled, true);assert.equal(status.saved, true);assert.equal((await stat(file)).mode & 0o777, 0o600);
  assert.equal(JSON.parse(await readFile(file, 'utf8')).keyPath, cert.keyPath);
  await a.close();
  const b = observer();const restored = await b.restoreListener();
  assert.equal(restored.enabled, true, 'restored after a restart');assert.equal(restored.error, null);assert.ok(restored.port > 0 || restored.port === 0);
  assert.equal((await b.configureListener({ enabled: false })).enabled, false);assert.equal(JSON.parse(await readFile(file, 'utf8')).enabled, false, 'turning it off is saved too');
  const c = observer();assert.equal((await c.restoreListener()).enabled, false, 'an off setting stays off after a restart');
  for (const bad of [{ host: '8.8.8.8' }, { host: 'localhost' }, { port: 70000 }, { certPath: 'relative.pem' }]) await assert.rejects(c.configureListener({ enabled: true, ...cert, host: '127.0.0.1', port: 0, ...bad }), /사설|주소|포트|경로|설정/);
  await chmod(cert.keyPath, 0o644);
  await assert.rejects(c.configureListener({ enabled: true, ...cert, host: '127.0.0.1', port: 0 }), /0600/, 'a loose key is refused');assert.equal(c.listenerConfig.enabled, false, 'the previous setting stays');
  await chmod(cert.keyPath, 0o600);await c.configureListener({ enabled: true, ...cert, host: '127.0.0.1', port: 0 });await c.close();
  await chmod(cert.keyPath, 0o644);
  const d = observer();const failed = await d.restoreListener();
  assert.equal(failed.enabled, false);assert.match(failed.error, /복원하지 못했습니다/, 'a loose key blocks the restore and says why');
  await chmod(cert.keyPath, 0o600);await chmod(file, 0o644);
  const e = observer();assert.match((await e.restoreListener()).error, /복원하지 못했습니다/, 'a loose settings file blocks the restore too');
  await chmod(file, 0o600);await writeFile(file, 'not json', { mode: 0o600 });
  const f = observer();assert.match((await f.restoreListener()).error, /복원하지 못했습니다/);
  // 적용하지 못한 새 설정은 열려 있던 이전 연결을 되살린다.
  await writeFile(file, JSON.stringify({ enabled: true, ...cert, host: '127.0.0.1', port: 0 }), { mode: 0o600 });
  const g = observer();await g.restoreListener();assert.equal(g.status().listener.enabled, true);
  await assert.rejects(g.configureListener({ enabled: true, certPath: path.join(dir, 'missing-cert.pem'), keyPath: cert.keyPath, host: '127.0.0.1', port: 0 }), /적용하지 못했습니다/);
  assert.equal(g.status().listener.enabled, true, 'the earlier listener is back');assert.equal(JSON.parse(await readFile(file, 'utf8')).certPath, cert.certPath, 'the saved setting is unchanged');
});


test('a peer that was heard from and then goes quiet gets one peer.stale, and the next receive gives one peer.recovered', async t => {
  let now = 1000; const a = await nodeFixture(t, { now: () => now }), b = await nodeFixture(t), peerId = b.observer.node.nodeId;
  a.observer.grant({ nodeId: peerId, name: 'WSL', sharedProjects: [a.project] });
  const events = kind => a.store.events(0, 500).filter(e => e.kind === kind);
  a.observer.markStale(); assert.equal(events('peer.stale').length, 0, 'never heard from: no stale event yet');
  a.observer.receive(peerId, b.observer.snapshot([b.project]));
  now += 30000; a.observer.markStale(); assert.equal(events('peer.stale').length, 0, 'still inside 30 seconds');
  now += 1; a.observer.markStale(); a.observer.markStale(); now += 5000; a.observer.markStale();
  assert.equal(events('peer.stale').length, 1); assert.equal(events('peer.stale')[0].data.lastReceivedAt, 1000);
  assert.equal(a.observer.status().peers[0].staleAt, 31001);
  a.observer.receive(peerId, b.observer.snapshot([b.project]));
  assert.equal(events('peer.recovered').length, 1); assert.equal(events('peer.recovered')[0].data.staleAt, 31001);
  assert.equal(a.observer.status().peers[0].staleAt, null);
  a.observer.receive(peerId, b.observer.snapshot([b.project])); assert.equal(events('peer.recovered').length, 1, 'only the first receive after the gap');
});

test('shareAll shares every local project at each exchange, including projects created after connecting; an explicit list stays fixed', async () => {
  const dirs = [];
  const t = { after: fn => dirs.push(fn) };
  const a = await nodeFixture(t), b = await nodeFixture(t), c = await nodeFixture(t), cert = await certificate();
  try {
    const grantAll = a.observer.grant({ nodeId: b.observer.node.nodeId, name: 'all',
      sharedProjects: [] }), grantList = a.observer.grant({ nodeId: c.observer.node.nodeId, name: 'list', sharedProjects: [] });
    const listener = await a.observer.listen({ ...cert, port: 0 });
    const base = { name: 'host', url: `https://127.0.0.1:${listener.port}`, fingerprint: listener.fingerprint, nodeId: a.observer.node.nodeId };
    b.observer.connect({ ...base, key: grantAll.key, shareAll: true });
    c.observer.connect({ ...base, key: grantList.key, sharedProjects: [c.project] });
    assert.equal(b.observer.status().peers[0].shareAll, true); assert.equal(c.observer.status().peers[0].shareAll, false);
    // A new project appears after both connected (a session in a new folder).
    const later = await mkdtemp(path.join(os.tmpdir(), 'roundtable-later-'));
    for (const x of [b, c]) {
      x.store.put('sessions', { id: id(), cwd: later, provider: 'codex', nativeId: id(), interface: 'cli', state: 'idle', name: 'later agent' });
    }
    const laterId = projectId(later);
    await b.observer.tick(); await c.observer.tick();
    const seen = key => a.store.get('peers', key).snapshot.projects.map(p => p.id);
    assert.deepEqual(seen(b.observer.node.nodeId).sort(), [b.project, laterId].sort(), 'shareAll includes the later project');
    assert.deepEqual(seen(c.observer.node.nodeId), [c.project], 'an explicit list never grows by itself');
    assert.deepEqual(b.observer.status().peers[0].sharedProjects.sort(), [b.project, laterId].sort());
    await a.observer.close();
  } finally { for (const fn of dirs.reverse()) await fn(); }
});

test('the first observation exchange survives a lost response: the same one-time key works once more, then only the long-term credential', async t => {
  const a = await nodeFixture(t), b = await nodeFixture(t), cert = await certificate();
  const grant = a.observer.grant({ nodeId: b.observer.node.nodeId, name: 'WSL', sharedProjects: [], ttlMs: 10 * 60000 });
  const listener = await a.observer.listen({ ...cert, port: 0 });
  const peer = { url: `https://127.0.0.1:${listener.port}`, fingerprint: listener.fingerprint };
  const first = await directExchange({ ...peer, key: grant.key }, b.observer.snapshot([b.project]));
  assert.ok(first.credential, 'the first exchange hands over the long-term credential');
  // The response was lost: the participant still holds only the one-time key and tries again.
  await new Promise(resolve => setTimeout(resolve, 600));
  const retry = await directExchange({ ...peer, key: grant.key }, b.observer.snapshot([b.project]));
  assert.ok(retry.credential && retry.credential !== first.credential, 'one retry is answered with a fresh long-term credential');
  await new Promise(resolve => setTimeout(resolve, 600));
  await assert.rejects(directExchange({ ...peer, key: first.credential }, b.observer.snapshot([b.project])), /401/,
    'the credential of the lost response was replaced');
  await new Promise(resolve => setTimeout(resolve, 600));
  assert.ok(await directExchange({ ...peer, key: retry.credential }, b.observer.snapshot([b.project])));
  await new Promise(resolve => setTimeout(resolve, 600));
  await assert.rejects(directExchange({ ...peer, key: grant.key }, b.observer.snapshot([b.project])), /401/,
    'after the long-term key worked, the one-time key is closed');
});

test('shareAll past the project limit shares the most recently active ones instead of failing, and records why', async t => {
  const a = await nodeFixture(t), b = await nodeFixture(t), peerId = b.observer.node.nodeId;
  a.observer.grant({ nodeId: peerId, name: 'WSL', sharedProjects: [] }); a.observer.setShareAll(peerId, true);
  const peer = () => a.store.get('peers', peerId);
  // 104 more folders: the newest 3 (plus the fixture's own) are the most recently active.
  const made = [];
  for (let i = 0; i < 104; i++) {
    const cwd = `/tmp/rt-limit-${i}`;
    made.push(projectId(cwd));
    a.store.put('sessions', { id: id(), cwd, provider: 'codex', nativeId: id(), interface: 'cli', state: 'idle', name: `s${i}`, createdAt: 1000 + i });
  }
  const snapshot = a.observer.snapshotFor(peer());
  assert.equal(snapshot.projects.length, 100, 'capped at 100 instead of throwing');
  assert.ok(snapshot.projects.some(p => p.id === made[103]) && !snapshot.projects.some(p => p.id === made[0]), 'the newest are kept, the oldest are dropped');
  assert.match(peer().shareLimit, /공유 상한/);assert.match(a.observer.status().peers[0].shareLimit, /100개/);
  assert.equal(a.observer.status().peers[0].lastError, null, 'a limit note is not a connection error');
  // Back under the limit: the note is cleared.
  for (const s of a.store.all('sessions').filter(s => s.cwd.startsWith('/tmp/rt-limit-'))) { s.cwd = a.cwd; a.store.put('sessions', s); }
  a.observer.snapshotFor(peer());assert.equal(a.observer.status().peers[0].shareLimit, null);
});

test('shareAll past the size limit drops the least recently active projects until the snapshot fits', async t => {
  const a = await nodeFixture(t), peerId = id();
  a.observer.grant({ nodeId: peerId, name: 'WSL', sharedProjects: [] }); a.observer.setShareAll(peerId, true);
  for (let i = 0; i < 20; i++) {
    const cwd = `/tmp/rt-big-${i}`;
    a.store.put('sessions', { id: id(), cwd, provider: 'codex', nativeId: id(), interface: 'cli', state: 'idle', name: `s${i}`, createdAt: 1000 + i });
    for (let r = 0; r < 12; r++) {
      a.store.put(
        'runs',
        {
          id: id(),
          cwd,
          sessionId: id(),
          version: 1,
          goal: 'g'.repeat(2000),
          status: 'paused',
          iteration: 0,
          limits: { iterations: 10 },
          criteria: [],
          startedAt: 1000 + i
        }
      );
    }
  }
  const snapshot = a.observer.snapshotFor(a.store.get('peers', peerId));
  assert.ok(Buffer.byteLength(JSON.stringify(snapshot)) <= 500000);
  assert.ok(snapshot.projects.length >= 1 && snapshot.projects.length < 21);
  assert.ok(snapshot.projects.some(p => p.name === 'rt-big-19'), 'the most recent project survives');
  assert.match(a.store.get('peers', peerId).shareLimit, /KB/);
});

test('a project with more than 300 runs or sessions is cut to the most recent 300 instead of failing the exchange, and the reason is recorded', async t => {
  const a = await nodeFixture(t), peerId = id();
  a.observer.grant({ nodeId: peerId, name: 'WSL', sharedProjects: [] }); a.observer.setShareAll(peerId, true);
  const cwd = a.cwd;
  for (let i = 0; i < 305; i++) {
    a.store.put(
      'runs',
      {
        id: id(),
        cwd,
        sessionId: id(),
        version: 1,
        goal: `g${i}`,
        status: 'paused',
        iteration: 0,
        limits: { iterations: 10 },
        criteria: [],
        startedAt: 1000 + i
      }
    );
  }
  for (let i = 0; i < 303; i++) {
    a.store.put('sessions', { id: id(), cwd, provider: 'codex', nativeId: id(), interface: 'cli', state: 'idle', name: `s${i}`, createdAt: 1000 + i });
  }
  const snapshot = a.observer.snapshotFor(a.store.get('peers', peerId)), project = snapshot.projects.find(p => p.id === a.project);
  assert.equal(project.runs.length, 300);assert.equal(project.sessions.length, 300);
  assert.ok(project.runs.some(r => r.goal === 'g304') && !project.runs.some(r => r.goal === 'g0'), 'the most recent runs are kept');
  assert.match(a.store.get('peers', peerId).shareLimit, /300개까지/);
  const explicit = id(); a.observer.grant({ nodeId: explicit, name: 'list', sharedProjects: [a.project] });
  assert.equal(a.observer.snapshotFor(a.store.get('peers', explicit)).projects[0].runs.length, 300, 'an explicit list is cut the same way');
});

test('a single project over the size limit keeps the runs with the most recent activity, whatever their version numbers', async t => {
  const a = await nodeFixture(t), peerId = id();
  a.observer.grant({ nodeId: peerId, name: 'WSL', sharedProjects: [a.project] });
  const newest = id();
  for (let i = 0; i < 280; i++) {
    // The version number runs opposite to the activity: the run with the newest activity (i = 0) has the LOWEST version.
    const run = { id: i === 0 ? newest : id(), cwd: a.cwd, sessionId: id(), version: i + 2, goal: 'g'.repeat(2000), reason: 'r'.repeat(900) };
    a.store.put('runs', { ...run, status: 'paused', iteration: 0, limits: { iterations: 10 }, criteria: [], startedAt: 500000 - i * 1000 });
  }
  const snapshot = a.observer.snapshotFor(a.store.get('peers', peerId));
  assert.ok(Buffer.byteLength(JSON.stringify(snapshot)) <= 500000);
  const runs = snapshot.projects[0].runs;
  assert.ok(runs.length >= 1 && runs.length < 280);
  assert.ok(runs.some(r => r.id === newest), 'the run with the newest activity survives although its version is the lowest');
  assert.ok(!runs.some(r => r.version === 279 + 2), 'the oldest activity (the highest version) is dropped');
  assert.match(a.store.get('peers', peerId).shareLimit, /활동이 가장 최근인 목표/);
});

test('approving the same device again starts a clean record: no old receive time, snapshot, error, stale mark or epochs', async t => {
  let now = 1000;
  const a = await nodeFixture(t, { now: () => now }), b = await nodeFixture(t), peerId = b.observer.node.nodeId;
  a.observer.grant({ nodeId: peerId, name: 'WSL', sharedProjects: [] });
  a.observer.receive(peerId, b.observer.snapshot([b.project]));
  now += 40000;a.observer.markStale();
  const old = a.store.get('peers', peerId);
  assert.ok(old.receivedAt && old.snapshot && old.staleAt, 'the first connection left history behind');
  a.store.put('peers', { ...old, lastError: '관측 연결 거절 (401)', oldEpochs: ['e1', 'e2'] });
  a.observer.revoke(peerId);
  now += 5000;
  a.observer.grant({ nodeId: peerId, name: 'WSL', sharedProjects: [] });
  const fresh = a.store.get('peers', peerId);
  assert.equal(fresh.receivedAt, undefined);assert.equal(fresh.snapshot, undefined);assert.equal(fresh.staleAt, undefined);
  assert.equal(fresh.lastError, null);assert.deepEqual(fresh.oldEpochs, []);
  a.observer.markStale();
  assert.equal(a.store.events(0, 100).filter(e => e.kind === 'peer.stale').length, 1, 'no false peer.stale for the fresh record before its first exchange');
});

function loneRun(store, cwd, overrides = {}) {
  const run = {
    id: id(), cwd, sessionId: id(), version: 1, goal: 'g', status: 'ready', iteration: 0,
    limits: { iterations: 3 }, criteria: [], ...overrides
  };
  store.put('runs', run);
  return run;
}
// the validation older versions run on received project ids
const OLD_ID_CHECK = /^[a-f0-9]{24}$/;

test('the snapshot groups by stored projects: stored name and pause state are visible, loose runs fall back to their folder', async t => {
  const a = await nodeFixture(t);
  const project = { id: id(), name: '검증 프로젝트', createdAt: 1 }, shareId = storedProjectId(project.id);
  a.store.put('projects', project);
  const member = loneRun(a.store, a.cwd, { projectId: project.id, status: 'paused', projectPause: { id: 'pause-1' }, sessionId: a.session.id });
  a.store.put('runs', { ...a.run, status: 'ready' });
  const snapshot = a.observer.snapshot([shareId, a.project]);
  const stored = snapshot.projects.find(p => p.id === shareId);
  assert.equal(stored.name, '검증 프로젝트');
  assert.equal(stored.paused, true, 'a member goal paused by the project pause marks the project paused');
  assert.deepEqual(stored.runs.map(r => r.id), [member.id]);
  assert.equal(stored.sessions.length, 1, 'the folder\'s agent is listed under the project');
  const loose = snapshot.projects.find(p => p.id === a.project);
  assert.equal(loose.name, path.basename(a.cwd), 'goals without a project keep the folder grouping and folder name');
  assert.equal(loose.paused, false);
  assert.deepEqual(loose.runs.map(r => r.id), [a.run.id]);
  assert.equal(snapshot.projects.length, 2);
  assert.equal(sanitizeSnapshot(JSON.parse(JSON.stringify(snapshot)), a.observer.node.nodeId).projects.find(p => p.id === shareId).paused, true);
});

test('a goal paused for another reason (a restart recovery or a single-goal pause) does not mark its project paused', async t => {
  const a = await nodeFixture(t);
  const project = { id: id(), name: 'single', createdAt: 1 };
  a.store.put('projects', project);
  loneRun(a.store, a.cwd, { projectId: project.id, status: 'paused' });
  assert.equal(a.observer.snapshot([storedProjectId(project.id)]).projects[0].paused, false);
});

test('every transport id is 24 hex digits, so an older version\'s check accepts the new snapshot, and two stored projects get different ids', async t => {
  const a = await nodeFixture(t);
  const first = { id: id(), name: 'one', createdAt: 1 }, second = { id: id(), name: 'two', createdAt: 2 };
  a.store.put('projects', first);
  a.store.put('projects', second);
  loneRun(a.store, a.cwd, { projectId: first.id });
  loneRun(a.store, a.cwd, { projectId: second.id });
  const ids = a.observer.localProjects().map(p => p.id);
  assert.ok(ids.every(key => OLD_ID_CHECK.test(key)), 'stored projects and folder groups alike');
  assert.equal(new Set(ids).size, ids.length);
  assert.notEqual(storedProjectId(first.id), storedProjectId(second.id));
  const snapshot = a.observer.snapshot(ids);
  assert.ok(snapshot.projects.every(p => OLD_ID_CHECK.test(p.id)));
  assert.equal(JSON.stringify(snapshot).includes(first.id), false, 'the stored uuid itself is not sent');
});

test('two projects in one folder are two cards and both manual-share ids come from the same list', async t => {
  const a = await nodeFixture(t);
  const first = { id: id(), name: 'one', createdAt: 1 }, second = { id: id(), name: 'two', createdAt: 2 };
  a.store.put('projects', first);
  a.store.put('projects', second);
  const run = loneRun(a.store, a.cwd, { projectId: first.id });
  const other = loneRun(a.store, a.cwd, { projectId: second.id });
  a.store.put('runs', { ...a.run, projectId: first.id });
  const one = storedProjectId(first.id), two = storedProjectId(second.id);
  assert.ok(a.observer.localProjects().some(p => p.id === one && p.kind === 'project'));
  assert.equal(a.observer.share([one, two]).length, 2);
  const snapshot = a.observer.snapshot([one, two]);
  assert.deepEqual(snapshot.projects.map(p => p.name).sort(), ['one', 'two']);
  assert.deepEqual(snapshot.projects.find(p => p.id === two).runs.map(r => r.id), [other.id]);
  assert.equal(snapshot.projects.find(p => p.id === one).runs.some(r => r.id === run.id), true);
  assert.deepEqual(snapshot.projects.find(p => p.id === one).sessions.map(s => s.id), [a.session.id]);
  assert.deepEqual(snapshot.projects.find(p => p.id === two).sessions, [], 'same folder alone does not associate an agent');
});

test('shared projects bind only explicit sessions and a folder share excludes other project leads', async t => {
  const a = await nodeFixture(t), b = { ...a.session, id:id(), name:'B lead' }, free = { ...a.session, id:id(), name:'unassigned' };
  a.store.put('sessions', b); a.store.put('sessions', free);
  const one = { id:id(), name:'A', intake:{lead:{sessionId:a.session.id}} }, two = { id:id(), name:'B', intake:{lead:{sessionId:b.id}} };
  a.store.put('projects',one); a.store.put('projects',two); a.store.purge('runs',a.run.id);
  const snap = ids => a.observer.snapshot(ids).projects;
  assert.deepEqual(snap([storedProjectId(one.id)])[0].sessions.map(s => s.id), [a.session.id]);
  assert.deepEqual(snap([projectId(a.cwd)])[0].sessions.map(s => s.id), [free.id]);
  assert.deepEqual(snap([storedProjectId(two.id)])[0].sessions.map(s => s.id), [b.id]);
});

test('an older explicit folder selection is kept only while that folder group exists; otherwise nothing is shared and the user is told', async t => {
  const a = await nodeFixture(t);
  const secret = { id: id(), name: '비공개 프로젝트', createdAt: 1 };
  a.store.put('projects', secret);
  a.store.put('runs', { ...a.run, projectId: secret.id });      // the folder's only goal belongs to the stored project: no folder group is left
  const { peerId } = a.observer.grant({ nodeId: id(), name: 'old peer', sharedProjects: [] });
  const peer = a.store.get('peers', peerId);
  peer.sharedProjects = [a.project];                               // chosen by an older version by folder id
  a.store.put('peers', peer);
  assert.deepEqual(a.observer.snapshotFor(a.store.get('peers', peerId)).projects, [], 'the stored project of that folder is not widened in');
  assert.deepEqual(a.store.get('peers', peerId).sharedProjects, [], 'the stale choice is dropped');
  assert.match(a.observer.status().peers.find(p => p.id === peerId).shareLimit, /폴더 선택 1개는 그 폴더의 목표가 프로젝트로 묶여 사라졌습니다\. 프로젝트를 다시 고르세요/);
  const again = loneRun(a.store, a.cwd);                           // a loose goal brings the folder group back, but the old choice is gone
  assert.equal(again.projectId, undefined);
  assert.deepEqual(a.observer.snapshotFor(a.store.get('peers', peerId)).projects, []);
  const live = a.store.get('peers', peerId);
  live.sharedProjects = [a.project];
  a.store.put('peers', live);
  const shared = a.observer.snapshotFor(a.store.get('peers', peerId)).projects.map(p => p.id);
  assert.deepEqual(shared, [a.project], 'a folder id that still matches a folder group is shared as it was');
});

test('a stored project without goals is listed and can be shared with its name', async t => {
  const a = await nodeFixture(t);
  const project = { id: id(), name: 'empty', createdAt: 1 }, shareId = storedProjectId(project.id);
  a.store.put('projects', project);
  assert.equal(a.observer.localProjects().find(p => p.id === shareId).name, 'empty');
  const shared = a.observer.snapshot([shareId]).projects[0];
  assert.deepEqual([shared.name, shared.runs.length, shared.sessions.length, shared.paused], ['empty', 0, 0, false]);
});

test('sharing everything with 100 stored projects plus one loose folder succeeds, keeps the 100 most recent and says so', async t => {
  const a = await nodeFixture(t);
  for (let i = 0; i < 100; i++) {
    const project = { id: id(), name: `p${i}`, createdAt: i };
    a.store.put('projects', project);
    loneRun(a.store, path.join(a.cwd, `sub${i}`), { projectId: project.id, updatedAt: 1000 + i });
  }
  const { peerId } = a.observer.grant({ nodeId: id(), name: 'all', sharedProjects: [] });
  a.observer.setShareAll(peerId, true);
  const snapshot = a.observer.snapshotFor(a.store.get('peers', peerId));
  assert.equal(snapshot.projects.length, 100);
  assert.match(a.store.get('peers', peerId).shareLimit, /공유 상한\(프로젝트 100개\)/);
});


test('a goal in its closing phase goes out as paused, so an older version that does not know it still accepts the snapshot', async t => {
  const a = await nodeFixture(t);
  const project = { id: id(), name: 'closing', createdAt: 1 }, shareId = storedProjectId(project.id);
  a.store.put('projects', project);
  loneRun(a.store, a.cwd, { projectId: project.id, status: 'pausing', projectPause: { id: 'pause-2' } });
  const oldStates = new Set([
    'ready', 'waiting_result', 'evaluating', 'waiting_review', 'monitoring', 'awaiting_user',
    'paused', 'blocked', 'limit_reached', 'completed', 'cancelled'
  ]);
  const shown = a.observer.snapshot([shareId]).projects[0];
  assert.ok(shown.runs.every(r => oldStates.has(r.status)), 'only states an older version accepts');
  assert.equal(shown.runs[0].status, 'paused');
  assert.equal(shown.paused, true, 'the project flag still says it is pausing');
});

test('the notice names why a choice was dropped, is shown before the first exchange, and joins with other limit notes', async t => {
  const a = await nodeFixture(t);
  const secret = { id: id(), name: 'grouped', createdAt: 1 };
  a.store.put('projects', secret);
  a.store.put('runs', { ...a.run, projectId: secret.id });
  const { peerId } = a.observer.grant({ nodeId: id(), name: 'peer', sharedProjects: [] });
  const peer = a.store.get('peers', peerId);
  peer.sharedProjects = [a.project, 'f'.repeat(24)];                 // a folder that is now grouped into a project, and an id nothing knows
  a.store.put('peers', peer);
  const before = a.observer.status().peers.find(p => p.id === peerId).shareLimit;
  assert.match(before, /폴더 선택 1개는 그 폴더의 목표가 프로젝트로 묶여 사라졌습니다/);
  assert.match(before, /이전 버전의 폴더 선택 1개는 저장 프로젝트로 다시 고르세요/);
  a.observer.snapshotFor(a.store.get('peers', peerId));
  const after = a.observer.status().peers.find(p => p.id === peerId).shareLimit;
  assert.equal(after, before, 'the same notice remains after the stale choices were removed');
  const live = a.store.get('peers', peerId);
  live.shareLimit = '다른 상한 안내';
  a.store.put('peers', live);
  assert.match(a.observer.status().peers.find(p => p.id === peerId).shareLimit, /^다른 상한 안내 · 폴더 선택/);
});

test('the snapshot validation accepts only 24 hex digits for a project id and rejects a uuid', async t => {
  const a = await nodeFixture(t);
  const snapshot = JSON.parse(JSON.stringify(a.observer.snapshot([a.project])));
  assert.doesNotThrow(() => sanitizeSnapshot(snapshot, a.observer.node.nodeId));
  snapshot.projects[0].id = id();
  assert.throws(() => sanitizeSnapshot(snapshot, a.observer.node.nodeId), /잘못된 프로젝트 요약/);
});

test('when several limits apply the notice keeps all of them joined with a middle dot, not only the last', async t => {
  const a = await nodeFixture(t);
  for (let i = 0; i < 101; i++) {
    const project = { id: id(), name: `p${i}`, createdAt: i };
    a.store.put('projects', project);
    loneRun(a.store, path.join(a.cwd, `sub${i}`), { projectId: project.id, updatedAt: 1000 + i });
  }
  const busy = { id: id(), name: 'busy', createdAt: 500 };
  a.store.put('projects', busy);
  for (let i = 0; i < 301; i++) loneRun(a.store, a.cwd, { projectId: busy.id, updatedAt: 9000 + i });
  const { peerId } = a.observer.grant({ nodeId: id(), name: 'all', sharedProjects: [] });
  a.observer.setShareAll(peerId, true);
  a.observer.snapshotFor(a.store.get('peers', peerId));
  const note = a.store.get('peers', peerId).shareLimit;
  assert.match(note, /프로젝트마다 목표 300개까지만 공유합니다\./);
  assert.match(note, /공유 상한\(프로젝트 100개\)/);
  assert.equal(note.split(' · ').length, 2, 'joined with a middle dot');
});

test('the two causes of a dropped share choice are separated by a middle dot as well', async t => {
  const a = await nodeFixture(t);
  const grouped = { id: id(), name: 'grouped', createdAt: 1 };
  a.store.put('projects', grouped);
  a.store.put('runs', { ...a.run, projectId: grouped.id });
  const { peerId } = a.observer.grant({ nodeId: id(), name: 'peer', sharedProjects: [] });
  const peer = a.store.get('peers', peerId);
  peer.sharedProjects = [a.project, 'e'.repeat(24)];
  a.store.put('peers', peer);
  assert.equal(a.observer.shareNotice(a.store.get('peers', peerId)).split(' · ').length, 2);
});
