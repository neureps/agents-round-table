import test from 'node:test';
import assert from 'node:assert/strict';
import { ui } from '../public/ui.js';
import { loadPlans, clearPlans } from '../public/views/plans.js';

test('a late response from the old team cannot overwrite the new preview', async t => {
  const previous=globalThis.fetch, requests=[];
  globalThis.fetch=()=>new Promise(resolve=>requests.push(value=>resolve({ok:true,json:async()=>value})));
  t.after(()=>{globalThis.fetch=previous;clearPlans();});
  clearPlans();const item={planInput:{projectId:'fixture',useProjectRoles:true}}, key=JSON.stringify(item.planInput);
  loadPlans([item]);assert.equal(requests.length,1);
  clearPlans();loadPlans([item]);assert.equal(requests.length,2);
  requests[1]({lines:[{model:'new'}]});await new Promise(resolve=>setImmediate(resolve));
  requests[0]({lines:[{model:'old'}]});await new Promise(resolve=>setImmediate(resolve));
  assert.equal(ui.plans[key].lines[0].model,'new');
});
