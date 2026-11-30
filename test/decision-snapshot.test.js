import test from 'node:test';
import assert from 'node:assert/strict';
import { snapshotDecisions } from '../public/controllers/decision-snapshot.js';
test('one state response owns its decision snapshot, and failure clears prior counts',()=>{
  const partial={items:[{id:'permission',kind:'permission'}],counts:{here:1},errors:['access']};
  assert.deepEqual(snapshotDecisions({decisionSnapshot:partial}),{decisions:partial,failed:false});
  const failed=snapshotDecisions({decisionSnapshot:null});assert.equal(failed.failed,true);assert.equal(failed.decisions.counts.here,0);assert.deepEqual(failed.decisions.items,[]);
});
