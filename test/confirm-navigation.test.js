import test from 'node:test';
import assert from 'node:assert/strict';
import { resolveManualDecision, openConfirmedManual } from '../public/controllers/confirm-navigation.js';
const item = { id:'confirm:r:v1:i2:c', kind:'confirm', here:true, page:'run', runId:'r', criterionId:'c', resultId:'d' };
const run = { id:'r', version:1, iteration:2, status:'awaiting_user', lastDeliveryId:'d', criteria:[{id:'c',type:'manual',status:'pending'}] };
const state = () => ({ decisions:{items:[{...item}],errors:[]}, state:{runs:[structuredClone(run)]} });
test('a matching local current decision opens its exact result dialog, with no approval request', async()=>{
  const ui=state(), calls=[];
  const ok=await openConfirmedManual(ui,item.id,{toast:()=>calls.push('toast'),refresh:()=>calls.push('refresh'),view:v=>calls.push(v),
    closeSheet:()=>calls.push('close'),openManual:c=>calls.push(`manual:${c}`)});
  assert.equal(ok,true);assert.equal(ui.selectedRun,'r');assert.deepEqual(calls,['goals','close','manual:c']);
});
test('stale, missing, foreign and already-passed decisions do not navigate or open a dialog', async()=>{
  for(const mutate of [u=>u.state.runs[0].version++,u=>u.state.runs[0].iteration++,u=>u.state.runs[0].lastDeliveryId='other',
    u=>u.state.runs[0].status='completed',u=>u.state.runs[0].criteria[0].status='passed',u=>u.decisions.items[0].here=false,
    u=>u.decisions.items=[],u=>u.decisions.errors=['partial']]){
    const ui=state();mutate(ui);const calls=[];assert.equal(resolveManualDecision(ui,item.id),null);
    const result=await openConfirmedManual(ui,item.id,{toast:()=>calls.push('toast'),refresh:()=>calls.push('refresh'),view:()=>calls.push('view'),
      closeSheet:()=>calls.push('close'),openManual:()=>calls.push('manual')});
    assert.equal(result,false);assert.deepEqual(calls,['toast','refresh']);
  }
});
