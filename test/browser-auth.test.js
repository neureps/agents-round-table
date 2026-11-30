import test from 'node:test';
import assert from 'node:assert/strict';
import { authenticateBrowser } from '../public/shared/browser-auth.js';

const error = status => Object.assign(new Error('failed'),{status});
const local = {protocol:'http:',hostname:'127.0.0.1'};
test('initial browser auth only falls back locally on a 401 and preserves bootstrap precedence',async()=>{
  const calls=[];let firstError=error(401);
  const api=async (...args)=>{calls.push(args);if(args[0]==='/auth')throw firstError;return {csrf:'test'};};
  assert.deepEqual(await authenticateBrowser({api,location:local}),{csrf:'test'});
  assert.deepEqual(calls.map(c=>c[0]),['/auth','/local-session']);
  calls.length=0;await authenticateBrowser({api,location:local,token:'one-use'});assert.deepEqual(calls.map(c=>c[0]),['/auth','/bootstrap']);
  calls.length=0;await assert.rejects(authenticateBrowser({api,location:{protocol:'https:',hostname:'table.example'}}),{status:401});assert.deepEqual(calls.map(c=>c[0]),['/auth']);
  calls.length=0;firstError=error(503);await assert.rejects(authenticateBrowser({api,location:local}),{status:503});assert.deepEqual(calls.map(c=>c[0]),['/auth']);
  calls.length=0;firstError=error(401);assert.equal(await authenticateBrowser({api,location:local,isCurrent:()=>false}),null);assert.deepEqual(calls.map(c=>c[0]),['/auth']);
  calls.length=0;assert.deepEqual(await authenticateBrowser({api:async(...args)=>{calls.push(args);return {csrf:'existing'};},location:local,token:'old'}),{csrf:'existing'});assert.deepEqual(calls.map(c=>c[0]),['/auth']);
});
