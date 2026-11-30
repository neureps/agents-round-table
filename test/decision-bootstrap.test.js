import test from 'node:test';
import assert from 'node:assert/strict';
import { Store } from '../src/core/store.js';
import { id, hash, secret } from '../src/core/util.js';
import { DecisionCredentials } from '../src/relay/credentials.js';
import { bootstrapRelay } from '../src/relay/bootstrap.js';

test('bootstrap binds transport identity to active current join and preserves registration retries',t=>{
  const store=new Store();t.after(()=>store.close());let joined=true,active=true;
  const c=new DecisionCredentials(store,{now:()=>1000,isActive:()=>active});
  const principal={nodeId:id()},input={grantId:id(),grantRevision:1,projectId:id(),joinRequestId:id(),expiresAt:5000,tokenHash:hash(secret())};
  const call=(p=principal,i=input)=>bootstrapRelay(c,()=>joined,p,i);
  const receipt=call();assert.deepEqual(call(),receipt);
  assert.throws(()=>call(principal,{...input,sourceNodeId:id()}));
  assert.throws(()=>call({nodeId:id()},input),e=>e.status===409);
  joined=Promise.resolve(true);assert.throws(()=>call(),e=>e.status===403);
  joined=true;active=false;assert.throws(()=>call(),e=>e.status===403);
  active=true;c.revoke(receipt.credentialId);assert.throws(()=>call(),e=>e.status===403);
});
