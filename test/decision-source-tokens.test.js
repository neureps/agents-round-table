import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { id, hash } from '../src/core/util.js';
import { SourceRelayTokens } from '../src/relay/source-tokens.js';

test('a source grant persists one private token across concurrent retries and checks current consent',async t=>{
  const root=await fs.mkdtemp(path.join(os.tmpdir(),'relay-source-'));t.after(()=>fs.rm(root,{recursive:true,force:true}));
  let active=true;const dir=path.join(root,'tokens');const tokens=new SourceRelayTokens(dir,{isActive:()=>active});
  const binding={grantId:id(),grantRevision:1,sourceNodeId:id(),hubNodeId:id(),projectId:id(),joinRequestId:id()};
  const values=await Promise.all(Array.from({length:8},()=>tokens.getOrCreate(binding)));
  assert.equal(new Set(values.map(x=>x.token)).size,1);assert.equal(values[0].tokenHash,hash(values[0].token));
  const file=path.join(dir,`${binding.grantId}.1.json`);assert.equal((await fs.stat(file)).mode&0o777,0o600);
  assert.equal((await fs.stat(dir)).mode&0o777,0o700);
  assert.equal((await tokens.getOrCreate(binding)).token,values[0].token);
  await assert.rejects(tokens.getOrCreate({...binding,joinRequestId:id()}),e=>e.status===409);
  active=false;await assert.rejects(tokens.getOrCreate(binding),e=>e.status===403);
  active=Promise.resolve(true);await assert.rejects(tokens.getOrCreate(binding),e=>e.status===403);
  await fs.chmod(file,0o644);active=true;await assert.rejects(tokens.getOrCreate(binding),e=>e.status===403);
});
