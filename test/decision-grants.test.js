import test from 'node:test';
import assert from 'node:assert/strict';
import { Store } from '../src/core/store.js';
import { id } from '../src/core/util.js';
import { DecisionGrants } from '../src/relay/grants.js';

test('source consent binds project, joined hub, revision, expiry and public audience', t => {
  const store=new Store();t.after(()=>store.close());let now=100,sharing=true,connected=true;
  const hubNodeId=id(),projectId=id(),joinRequestId=id();store.put('projects',{id:projectId,name:'test'});
  const grants=new DecisionGrants(store,{now:()=>now,shared:()=>sharing,joined:()=>connected});
  const grant=grants.create({hubNodeId,projectId,joinRequestId,scopes:['result:review','result:confirm']});
  assert.equal(grants.get(grant.id).id,grant.id);
  const request={hubNodeId,projectId,revision:1};assert.equal(grants.authorize(grant.id,request).grantId,grant.id);
  assert.equal(grants.authorize(grant.id,{...request,scope:'result:review'}).grantId,grant.id);
  assert.throws(()=>grants.authorize(grant.id,{...request,publicAudience:true}),e=>e.status===403);
  assert.throws(()=>grants.authorize(grant.id,{...request,hubNodeId:id()}),e=>e.status===403);
  sharing=false;assert.throws(()=>grants.authorize(grant.id,request),e=>e.status===403);sharing=true;
  connected=false;assert.throws(()=>grants.authorize(grant.id,request),e=>e.status===403);connected=true;
  now=grant.expiresAt;assert.throws(()=>grants.authorize(grant.id,request),e=>e.status===403);
  now=100;assert.deepEqual(grants.revoke(grant.id),{revoked:true,revision:2});
  assert.throws(()=>grants.authorize(grant.id,request),e=>e.status===403);
  assert.deepEqual(grants.revoke(grant.id),{revoked:true,revision:2});
});

test('async or false join and sharing checks cannot authorize consent',t=>{
  const store=new Store();t.after(()=>store.close());const hubNodeId=id(),projectId=id(),joinRequestId=id();
  store.put('projects',{id:projectId});let joined=true,shared=true;
  const g=new DecisionGrants(store,{now:()=>100,joined:()=>joined,shared:()=>shared});
  const input={hubNodeId,projectId,joinRequestId,scopes:['result:review','result:confirm']};
  for(const value of [false,Promise.resolve(false),new Promise(()=>{}),Promise.reject(Error('async failure'))]) {
    joined=value;assert.throws(()=>g.create(input));
  }
  joined=true;const grant=g.create(input);shared=Promise.resolve(true);
  assert.throws(()=>g.authorize(grant.id,{hubNodeId,projectId,revision:1}),e=>e.status===403);
});

test('source consent refuses unshared projects, unsupported scopes and durations beyond seven days', t => {
  const store=new Store();t.after(()=>store.close());const hubNodeId=id(),projectId=id(),joinRequestId=id();
  store.put('projects',{id:projectId,name:'test'});let sharing=false;
  const g=new DecisionGrants(store,{now:()=>100,shared:()=>sharing,joined:()=>true});
  const input={hubNodeId,projectId,joinRequestId,scopes:['result:review','result:confirm']};
  assert.throws(()=>g.create(input),e=>e.status===409);sharing=true;
  assert.throws(()=>g.create({...input,scopes:['always']}));
  assert.throws(()=>g.create({...input,scopes:['result:confirm']}));
  assert.throws(()=>g.create({...input,scopes:['result:confirm','result:confirm']}));
  assert.throws(()=>g.create({...input,expiresAt:100+7*86400000+1}));
  const grant=g.create({...input,publicAudience:true});
  assert.ok(g.authorize(grant.id,{hubNodeId,projectId,revision:1,publicAudience:true}));
  const row=g.get(grant.id);row.scopes=['result:confirm'];store.put('meta',{...row,id:'decision-grant:'+grant.id});
  assert.throws(()=>g.authorize(grant.id,{hubNodeId,projectId,revision:1}),e=>e.status===403);
});
