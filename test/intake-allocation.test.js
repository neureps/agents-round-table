import test from 'node:test';
import assert from 'node:assert/strict';
import { Store } from '../src/core/store.js';
import { IntakeAllocation } from '../src/goals/intake-allocation.js';
const draft = id => ({id,name:'fixture',createdAt:1,intake:{status:'setup',folder:'/fixture',requirement:'fixture requirement',spec:{},sources:{}}});
const setup = {folder:'/fixture',lead:{kind:'new',confirm:true,provider:'codex',model:'gpt-6-sol',effort:'high'}};
function fixture(t) {
  const store=new Store(),claims=new Map(),calls={prepare:0,dispatch:0},jobs=new Set();let next=0;
  const preparation={workFolder:async folder=>folder,prepare:async input=>{calls.prepare++;return {...input,id:'session-'+(++next),instance:'instance',
    interface:'cli',transport:'managed',state:'prepared'};}};
  const service=new IntakeAllocation({store,claims,now:()=>100,isDraining:()=>false,sessionPreparation:preparation,
    usage:{blockers:session=>claims.has(session.id)?[{reason:'fixture claimed'}]:[]},detection:{detect:async()=>[]},folders:{resolve:folder=>folder},
    dispatch:{hasJob:id=>jobs.has(id),proposeAccess:async()=>{},defaults:async()=>{},startRound:id=>{calls.dispatch++;jobs.add(id);},fail:()=>{}}});
  t.after(()=>store.close());return{store,claims,calls,jobs,preparation,service};
}
test('allocation runs against explicit ports alone and persists registration/project in one outer commit',async t=>{
  const w=fixture(t),project=draft('project');w.store.put('projects',project);let commits=0;w.store.on('committed',()=>{commits++;});
  const result=await w.service.finish(project.id,setup);
  assert.equal(w.calls.prepare,1);assert.equal(w.calls.dispatch,1);assert.equal(commits,1);
  const session=w.store.get('sessions',result.intake.lead.sessionId);assert.equal(session.createdFor,project.id);assert.equal(session.mode,'read-only');
  assert.equal(w.claims.get(session.id),project.id);w.service.release(project.id);assert.equal(w.claims.size,0);
  await w.service.finish(project.id,setup);assert.equal(w.calls.prepare,1);assert.equal(w.calls.dispatch,1);
});
test('new preparation failure leaves no persisted legacy draft or registration and same request can retry safely',async t=>{
  const w=fixture(t),prepare=w.preparation.prepare,project=draft('legacy');project.intake.legacyRequestId='legacy-request-1';
  w.preparation.prepare=async()=>{throw Error('fixture prepare failed');};
  await assert.rejects(w.service.startLegacy(project,setup.lead),/fixture prepare failed/);
  assert.equal(w.store.all('projects').length,0);assert.equal(w.store.all('sessions').length,0);assert.equal(w.claims.size,0);
  assert.equal(w.service.drafts.size,0);assert.equal(w.service.legacyFlights.size,0);w.preparation.prepare=prepare;
  const result=await w.service.startLegacy(project,setup.lead);assert.equal(result.id,'legacy');assert.equal(w.calls.dispatch,1);
});
test('legacy request fingerprint coalesces concurrent work and lost-response retries without extra dispatch',async t=>{
  const w=fixture(t),first=draft('first'),second=draft('second');first.intake.legacyRequestId=second.intake.legacyRequestId='legacy-request-2';
  let release,entered;const ready=new Promise(resolve=>{entered=resolve;}),prepare=w.preparation.prepare;
  w.preparation.prepare=async input=>{entered();await new Promise(resolve=>{release=resolve;});return prepare(input);};
  const pending=w.service.startLegacy(first,setup.lead);await ready;const duplicate=w.service.startLegacy(second,setup.lead);release();
  const[a,b]=await Promise.all([pending,duplicate]);assert.equal(a.id,b.id);assert.equal(w.calls.prepare,1);assert.equal(w.calls.dispatch,1);
  assert.equal((await w.service.startLegacy(second,setup.lead)).id,a.id);assert.equal(w.calls.dispatch,1);
  await assert.rejects(w.service.startLegacy({...second,name:'different input'},setup.lead),e=>e.status===409);
});
test('binding rollback does not leave either half of a new allocation or a claim',async t=>{
  const w=fixture(t),project=draft('project');w.store.put('projects',project);const event=w.store.event.bind(w.store);
  w.store.event=(kind,...args)=>{if(kind==='project.intake_started')throw Error('fixture event failure');return event(kind,...args);};
  await assert.rejects(w.service.finish(project.id,setup),/fixture event failure/);
  assert.equal(w.store.get('projects',project.id).intake.status,'setup');assert.equal(w.store.all('sessions').length,0);
  assert.equal(w.calls.dispatch,0);assert.equal(w.claims.size,0);assert.equal(w.store.depth,0);
});

test('legacy binding rollback keeps the caller draft retryable and publishes only committed project/session bindings',async t=>{
  const w=fixture(t),project=draft('legacy-rollback');project.intake.legacyRequestId='legacy-rollback-request';
  const event=w.store.event.bind(w.store);let fail=true;const published=[];
  w.store.event=(kind,...args)=>{
    if(kind==='project.created')assert.ok(w.store.get('projects',project.id),'project exists inside its creation transaction');
    if(kind==='project.intake_started'&&fail)throw Error('fixture binding rollback');return event(kind,...args);
  };
  w.store.on('event',event=>{
    if(['project.created','project.intake_started'].includes(event.kind)){
      const bound=w.store.get('projects',event.data.projectId);published.push({kind:event.kind,project:bound,session:w.store.get('sessions',bound.intake.lead.sessionId)});
    }
  });
  await assert.rejects(w.service.startLegacy(project,setup.lead),/fixture binding rollback/);
  assert.equal(project.intake.status,'setup');assert.equal(project.intake.lead,undefined);
  assert.equal(w.store.all('projects').length,0);assert.equal(w.store.all('sessions').length,0);assert.equal(published.length,0);
  assert.equal(w.calls.dispatch,0);assert.equal(w.claims.size,0);assert.equal(w.service.drafts.size,0);
  fail=false;const result=await w.service.startLegacy(project,setup.lead);
  assert.equal(project.intake.status,'setup','caller draft is still a draft after success');assert.equal(result.intake.status,'asking');
  assert.equal(w.store.all('projects').length,1);assert.equal(w.store.all('sessions').length,1);assert.equal(w.calls.dispatch,1);
  assert.equal(published.length,2);assert.ok(published.every(row=>row.project.intake.lead.sessionId===row.session.id));
  assert.equal((await w.service.startLegacy(project,setup.lead)).id,result.id);assert.equal(w.calls.dispatch,1);
});
