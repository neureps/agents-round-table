import test from 'node:test';
import assert from 'node:assert/strict';
import { Store } from '../src/core/store.js';
import { id,hash,secret } from '../src/core/util.js';
import { operationDigest } from '../src/relay/operation-digest.js';
import { RelayHub } from '../src/relay/coordinator.js';

test('partial publications merge without false withdrawals, reject stale replay and respect removal and cap',t=>{
  const store=new Store();t.after(()=>store.close());let joined=true,enabled=true,stale=false;
  const sourceNodeId=id(),hubNodeId=id(),projectId=id(),grantId=id(),joinRequestId=id(),token=secret();
  let currentJoin=joinRequestId;
  const host={state:()=>({devices:joined?[{nodeId:sourceNodeId,peerId:sourceNodeId,joinRequestId:currentJoin}]:[]})};
  const observer={node:{nodeId:hubNodeId},status:()=>({peers:enabled?[{id:sourceNodeId,name:'source',receivedAt:1000,stale,lastError:null}]:[]})};
  const hub=new RelayHub({store,host,observer,resourceHost:{runtime:{},selected:()=>true},now:()=>1000});
  hub.credentials.register({sourceNodeId,projectId,grantId,grantRevision:1,joinRequestId,expiresAt:5000,tokenHash:hash(token)});
  const principal=hub.authenticate(token),item=n=>({id:hash(String(n)),kind:'unsupported',version:null,decisionDigest:hash('d'+n),
    response:'source-only',summary:'원격 확인을 지원하지 않는 자료입니다. 소유 기기에서 확인하세요.'});
  const publish=(seq,completeness,items,withdrawn=[])=>{
    const content={sourceNodeId,projectId,at:1000,completeness,items,withdrawn,seq};return {...content,digest:operationDigest(content)};
  };
  const first=publish(1,'full',[item(1),item(2)]),second=publish(2,'partial',[item(3)]);
  assert.deepEqual(hub.handle(principal,{action:'publish',publication:first}),{accepted:true});
  assert.deepEqual(hub.handle(principal,{action:'publish',publication:first}),{accepted:true});
  hub.handle(principal,{action:'publish',publication:second});assert.equal(hub.list()[0].items.length,3);
  hub.handle(principal,{action:'publish',publication:publish(3,'partial',[],[item(1).id])});
  assert.equal(hub.list()[0].items.some(x=>x.id===item(1).id),false);
  assert.throws(()=>hub.handle(principal,{action:'publish',publication:second}),e=>e.status===409);
  assert.throws(()=>hub.handle(principal,{action:'publish',publication:publish(3,'partial',[item(8)])}),e=>e.status===409);
  const before=JSON.stringify(hub.list());
  assert.throws(()=>hub.handle(principal,{action:'publish',publication:publish(4,'partial',Array.from({length:29},(_,n)=>item(n+10)))}),e=>e.status===409);
  assert.equal(JSON.stringify(hub.list()),before);
  stale=true;assert.equal(hub.list()[0].offline,true);stale=false;
  enabled=false;assert.equal(hub.list().length,0);enabled=true;
  joined=false;assert.equal(hub.list().length,0);joined=true;currentJoin=id();assert.equal(hub.list().length,0);
  assert.throws(()=>hub.handle(principal,{action:'publish',publication:publish(4,'full',[item(1)])}),e=>e.status===403);
});
