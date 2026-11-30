import test from 'node:test';
import assert from 'node:assert/strict';
import { createPeerRevoke } from '../public/controllers/peer-revoke.js';

test('peer revoke checks membership, suppresses concurrent requests, and refreshes after success', async () => {
  let calls=0, refreshed=0, release; const notices=[];
  const gate=new Promise(resolve=>{release=resolve;});
  const revoke=createPeerRevoke({peers:()=>[{id:'a'}],api:async path=>{calls++;assert.equal(path,'/peers/a/revoke');await gate;return {revoked:true};},
    refresh:async()=>{refreshed++;},toast:(...args)=>notices.push(args)});
  await revoke('missing'); const first=revoke('a'); await revoke('a'); assert.equal(calls,1); release(); await first;
  assert.equal(refreshed,1); assert.match(notices[0][0],/폐기했습니다/);
});

test('POST errors propagate, while refresh errors report successful revocation separately', async () => {
  const notes=[]; let refreshed=0;
  const denied=createPeerRevoke({peers:()=>[{id:'x'}],api:async()=>{throw new Error('403');},refresh:async()=>{refreshed++;},toast:(...v)=>notes.push(v)});
  await assert.rejects(denied('x'),/403/); assert.equal(refreshed,0); assert.equal(notes.length,0);
  const stale=createPeerRevoke({peers:()=>[{id:'x'}],api:async()=>({revoked:true}),refresh:async()=>{throw new Error('offline');},toast:(...v)=>notes.push(v)});
  await stale('x'); assert.match(notes[0][0],/권한은 폐기됐습니다/); assert.equal(notes[0][1],true);
});
