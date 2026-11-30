import test from 'node:test';
import assert from 'node:assert/strict';
import { autopilot } from '../src/goals/autopilot.js';
import { Store } from '../src/core/store.js';
import { usageDeliveries } from '../src/core/delivery-queries.js';

test('shared lead records are scoped by immutable project/run ownership and measured delivery identity',t=>{
  const runs=[{id:'r1',projectId:'p1'},{id:'r2',projectId:'p2'}],good={scope:'delivery',status:'measured',total:12};
  const rows=[
    {id:'a',projectId:'p1',runId:null,sessionId:'lead',status:'succeeded',telemetry:{usageEvidence:good}},
    {id:'b',projectId:'p2',runId:null,sessionId:'lead',status:'succeeded',telemetry:{usageEvidence:good}},
    {id:'c',projectId:'p1',runId:'r2',sessionId:'lead',status:'succeeded',telemetry:{usageEvidence:good}},
    {id:'d',runId:null,sessionId:'lead',status:'succeeded',telemetry:{usageEvidence:good}},
    {id:'e',runId:'r1',sessionId:'lead',status:'cancelled',telemetry:{dispatchStatus:'uncertain',usageEvidence:good}},
    {id:'f',projectId:'p1',runId:'r1',sessionId:'lead',status:'not_sent',telemetry:{dispatchStatus:'not_sent',usageEvidence:good}},
    {id:'h',projectId:'p1',runId:null,sessionId:'oldlead',status:'succeeded',telemetry:{usageEvidence:good}},
    {id:'i',projectId:'p1',runId:'r1',status:'cancelled',telemetry:{dispatchStatus:'uncertain',usageEvidence:{scope:'delivery',status:'unknown',total:null}}},
    {id:'j',projectId:'p1',runId:'r1',status:'cancelled'},
    {id:'g',projectId:'p1',runId:'r1',sessionId:'lead',status:'succeeded',telemetry:{usageEvidence:{scope:'session',status:'measured',total:99}}}
  ];
  const store=new Store();t.after(()=>store.close());for(const run of runs)store.put('runs',run);for(const row of rows)store.put('deliveries',row);
  const got=autopilot.autopilotTotals.call({store},{id:'p1',intake:{lead:{sessionId:'lead'}}},[runs[0]]);
  assert.equal(got.tokens,36);assert.deepEqual(got.usageCoverage,{measured:3,partial:0,unknown:2});assert.equal(got.calls,5);
  const again=autopilot.autopilotTotals.call({store},{id:'p1',intake:{lead:{sessionId:'newlead'}}},[runs[0]]);assert.deepEqual(again,got);
});

test('SQL usage projection never returns raw contents even for large records',t=>{
  const store=new Store();t.after(()=>store.close());
  store.put('deliveries',{id:'d',projectId:'p',runId:null,status:'succeeded',body:'PRIVATE_PROMPT'.repeat(10000),result:'PRIVATE_REPLY'.repeat(10000),usage:{secret:'PRIVATE_USAGE'},telemetry:{dispatchStatus:'succeeded',usageEvidence:{status:'measured',scope:'delivery',total:7}}});
  store.put('deliveries',{id:'other',projectId:'other',status:'succeeded',body:'OTHER_PRIVATE'.repeat(10000)});
  const rows=usageDeliveries(store,'p',[]),text=JSON.stringify(rows);assert.equal(rows.length,1);assert.equal(rows[0].usageEvidence.total,7);
  for(const marker of ['PRIVATE_PROMPT','PRIVATE_REPLY','PRIVATE_USAGE','OTHER_PRIVATE'])assert.equal(text.includes(marker),false);
});
