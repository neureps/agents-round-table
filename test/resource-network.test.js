import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { spawnSync } from 'node:child_process';
import { X509Certificate } from 'node:crypto';
import os from 'node:os';
import path from 'node:path';
import { Store } from '../src/core/store.js';
import { ResourceScheduler } from '../src/hardware/resources.js';
import { startResourceServer, resourceRequest } from '../src/hardware/resource-network.js';
import { hash, secret } from '../src/core/util.js';
import { pinnedRequest } from '../src/core/tls.js';

test('optional relay is separately authenticated with path-specific body limits', async t => {
  const dir=await mkdtemp(path.join(os.tmpdir(),'rt-relay-tls-')),keyPath=path.join(dir,'key.pem'),certPath=path.join(dir,'cert.pem');
  assert.equal(spawnSync('openssl',['req','-x509','-newkey','rsa:2048','-nodes','-keyout',keyPath,'-out',certPath,'-days','1','-subj','/CN=relay-test'],{stdio:'pipe'}).status,0);
  const cert=await readFile(certPath),key=await readFile(keyPath),store=new Store(),scheduler=new ResourceScheduler(store);
  const resourceToken=secret(),relayToken=secret(),deviceToken=secret(),issuedToken=secret();let handled=0,bootstrapCalls=0;
  const web=await startResourceServer({scheduler,cert,key,credentials:[{tokenHash:hash(resourceToken),actor:{kind:'agent',nodeId:'a',sessionId:'s'}},
    {tokenHash:hash(deviceToken),actor:{kind:'agent',nodeId:'a',sessionId:'device:a'}},
    {tokenHash:hash(issuedToken),actor:{kind:'agent',nodeId:'a',sessionId:'device:a'},issued:true}],
    decisionRelay:{authenticate:token=>token===relayToken?{nodeId:'source'}:null,handle:(_principal,body)=>{handled++;return {size:body.pad.length};},
      bootstrap:(principal,body)=>{bootstrapCalls++;return {nodeId:principal.nodeId,size:body.pad.length};}}});
  t.after(async()=>{await web.close();store.close();await rm(dir,{recursive:true,force:true});});
  const target={url:`https://127.0.0.1:${web.port}`,fingerprint:hash(new X509Certificate(cert).raw)};
  const request=(token,path,pad,tokenHash=hash('separate-relay-token'))=>pinnedRequest({...target,token},{path,body:{action:'snapshot',tokenHash,pad:'x'.repeat(pad)},maxBodyBytes:200000});
  assert.equal((await request(relayToken,'/v1/decision-relay',30000)).size,30000);
  await assert.rejects(request(resourceToken,'/v1/decision-relay',10),e=>e.status===401);
  await assert.rejects(request(relayToken,'/v1/resources',10),e=>e.status===401);
  await assert.rejects(request(resourceToken,'/v1/resources',20000),e=>e.status===413);
  await assert.rejects(request(relayToken,'/v1/decision-relay',132000),e=>e.status===413);
  assert.deepEqual(await request(deviceToken,'/v1/decision-relay/bootstrap',10),{nodeId:'a',size:10});
  for(const token of [resourceToken,relayToken,issuedToken]) await assert.rejects(request(token,'/v1/decision-relay/bootstrap',10),e=>e.status===401);
  await assert.rejects(request(deviceToken,'/v1/decision-relay/bootstrap',10,hash(resourceToken)),e=>e.status===403);
  await assert.rejects(request(deviceToken,'/v1/decision-relay/bootstrap',20000),e=>e.status===413);
  web.removeNode('a');await assert.rejects(request(deviceToken,'/v1/decision-relay/bootstrap',10),e=>e.status===401);
  assert.equal(bootstrapCalls,1);
  assert.equal(handled,1);
});

test('real TLS clients enforce identities, conflict waiting, finish handoff, and duplicate start protection', async t => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'rt-resource-tls-'));
  const keyPath = path.join(dir, 'key.pem'), certPath = path.join(dir, 'cert.pem');
  const generated = spawnSync('openssl', ['req','-x509','-newkey','rsa:2048','-nodes','-keyout',keyPath,'-out',certPath,'-days','1','-subj','/CN=resource-test'], { stdio: 'pipe' });
  assert.equal(generated.status, 0);
  const cert = await readFile(certPath), key = await readFile(keyPath);
  const store = new Store(), scheduler = new ResourceScheduler(store);
  const macToken = secret(), wslToken = secret();
  const web = await startResourceServer({ scheduler, cert, key, hubId: 'test-hub', credentials: [
    { tokenHash: hash(macToken), actor: { kind: 'agent', nodeId: 'mac', sessionId: 'mac-session' } },
    { tokenHash: hash(wslToken), actor: { kind: 'agent', nodeId: 'wsl', sessionId: 'wsl-session' } }
  ] });
  t.after(async () => { await web.close(); store.close(); await rm(dir, { recursive: true, force: true }); });
  const connection = { url: `https://127.0.0.1:${web.port}`, fingerprint: hash(new X509Certificate(cert).raw) };
  const mac = input => resourceRequest({ ...connection, token: macToken }, input);
  const wsl = input => resourceRequest({ ...connection, token: wslToken }, input);
  await assert.rejects(resourceRequest({ ...connection, token: secret() }, { action: 'snapshot' }), /인증/);
  await assert.rejects(resourceRequest({ ...connection, fingerprint: '0'.repeat(64), token: macToken }, { action: 'snapshot' }), /TLS/);
  const identity = await wsl({ action: 'identity', actor: { kind: 'agent', nodeId: 'mac', sessionId: 'mac-session' } });
  assert.deepEqual(identity, { hubId: 'test-hub', actor: { kind: 'agent', nodeId: 'wsl', sessionId: 'wsl-session' } });
  assert.ok(!JSON.stringify(identity).includes(wslToken));
  const gpu = await mac({ action: 'register', resource: { localId: 'test-gpu', kind: 'gpu', name: 'No-load test GPU' } });
  const reservation = requestId => ({ requestId, resourceId: gpu.id, taskId: requestId, purpose: 'network test only', startAt: 0, durationMs: 10000 });
  const a = await mac({ action: 'reserve', reservation: reservation('a') });
  const b = await wsl({ action: 'reserve', reservation: reservation('b'), actor: { kind: 'agent', nodeId: 'mac', sessionId: 'mac-session' } });
  assert.equal(a.status, 'reserved'); assert.equal(b.status, 'queued'); assert.equal(b.nodeId, 'wsl');
  await assert.rejects(wsl({ action: 'start', reservationId: a.id, executionId: 'a' }), /소유/);
  await assert.rejects(wsl({ action: 'start', reservationId: b.id, executionId: 'b' }), /대기/);
  assert.equal((await mac({ action: 'start', reservationId: a.id, executionId: 'a' })).shouldStart, true);
  assert.equal((await mac({ action: 'start', reservationId: a.id, executionId: 'a' })).shouldStart, false);
  await mac({ action: 'finish', reservationId: a.id, completion: { executionId: 'a', evidence: 'No-load operation ended' } });
  assert.equal((await wsl({ action: 'snapshot' })).reservations.find(r => r.id === b.id).status, 'reserved');
  assert.equal((await wsl({ action: 'start', reservationId: b.id, executionId: 'b' })).shouldStart, true);
  await wsl({ action: 'finish', reservationId: b.id, completion: { executionId: 'b', evidence: 'No-load operation ended' } });
  assert.deepEqual((await mac({ action: 'snapshot' })).reservations.map(r => r.status), ['completed', 'completed']);
});
