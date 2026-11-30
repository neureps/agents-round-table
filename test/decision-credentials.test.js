import test from 'node:test';
import assert from 'node:assert/strict';
import {Store} from '../src/core/store.js';
import {id,hash,secret} from '../src/core/util.js';
import {DecisionCredentials} from '../src/relay/credentials.js';

test('relay credentials store only hashes, bind the node, enforce rate and stop on revocation or expiry',t=>{
  const store=new Store();t.after(()=>store.close());let now=1000,active=true;
  const c=new DecisionCredentials(store,{now:()=>now,isActive:()=>active});
  const sourceNodeId=id(),projectId=id(),grantId=id(),token=secret();
  const input={sourceNodeId,projectId,grantId,joinRequestId:id(),grantRevision:1,expiresAt:5000,tokenHash:hash(token)};
  const {credentialId}=c.register(input);
  assert.deepEqual(c.register(input),{credentialId});
  assert.throws(()=>c.register({...input,tokenHash:hash(secret())}),e=>e.status===409);
  assert.throws(()=>c.register({...input,joinRequestId:id()}),e=>e.status===409);
  assert.equal(JSON.stringify(store.all('meta')).includes(token),false);
  assert.equal(c.authenticate(secret()),null);const principal=c.authenticate(token);assert.equal(principal.sourceNodeId,sourceNodeId);
  assert.equal(c.principalActive(principal),true);assert.equal(c.principalActive({...principal,projectId:id()}),false);
  assert.equal(c.authenticate(token).projectId,projectId);assert.throws(()=>c.authenticate(token),e=>e.status===429);
  now+=1000;active=false;assert.equal(c.authenticate(token),null);active=true;assert.ok(c.authenticate(token));
  c.revoke(credentialId);assert.equal(c.authenticate(token),null);assert.equal(c.principalActive(principal),false);
  assert.throws(()=>c.register(input),e=>e.status===403);
  const token2=secret();c.register({...input,grantId:id(),tokenHash:hash(token2)});now=5000;assert.equal(c.authenticate(token2),null);
  assert.throws(()=>c.register({...input,grantId:id(),tokenHash:hash(token2)}));
});
test('async or false active checks cannot register or authenticate credentials',t=>{
  const store=new Store();t.after(()=>store.close());let active=true;
  const c=new DecisionCredentials(store,{now:()=>1000,isActive:()=>active});
  const token=secret(), input={sourceNodeId:id(),projectId:id(),grantId:id(),joinRequestId:id(),grantRevision:1,expiresAt:5000,tokenHash:hash(token)};
  for(const value of [false,Promise.resolve(false),new Promise(()=>{}),Promise.reject(Error('async failure'))]) {
    active=value;assert.throws(()=>c.register(input),e=>e.status===403);
  }
  active=true;c.register(input);active=Promise.resolve(true);assert.equal(c.authenticate(token),null);
});
test('request rate is shared by credentials belonging to the same source',t=>{
  const store=new Store();t.after(()=>store.close());const c=new DecisionCredentials(store,{now:()=>1000,isActive:()=>true});
  const common={sourceNodeId:id(),projectId:id(),joinRequestId:id(),grantRevision:1,expiresAt:5000};
  const a=secret(),b=secret();c.register({...common,grantId:id(),tokenHash:hash(a)});c.register({...common,grantId:id(),tokenHash:hash(b)});
  assert.ok(c.authenticate(a));assert.ok(c.authenticate(b));assert.throws(()=>c.authenticate(a),e=>e.status===429);
});
