import test from 'node:test';
import assert from 'node:assert/strict';
import { pendingDecision } from '../public/shared/decision-pending.js';
import { goalStatus } from '../public/views/render-status.js';
import { workSummary, homeCards, renderWorkSummary } from '../public/views/work-summary.js';
import { workStatusStrip } from '../public/views/work-status-strip.js';

test('every work surface treats bound pending coordinator delivery as progress, not user turn',()=>{
  const project={id:'p',name:'프로젝트'},run={id:'r',projectId:'p',version:2,status:'awaiting_user',goal:'목표',startedAt:1,
    decisionNotice:{id:'n',status:'pending',deliveryId:'d'}},delivery={id:'d',runId:'r',version:2,kind:'decision'};
  for(const [status,evaluated] of [['queued',false],['claimed',false],['running',false],['succeeded',false]]) {
    const state={projects:[project],runs:[run],sessions:[],deliveries:[{...delivery,status,evaluated}],decisions:[]};
    assert.ok(pendingDecision(run,state.deliveries));assert.equal(goalStatus(run,{deliveries:state.deliveries}).label,'총괄 판단 중');
    const strip=workStatusStrip({state,view:'goals',selectedProject:'p'});assert.match(strip.label,/총괄 판단/);assert.equal(strip.decision,undefined);
    const summary=workSummary(project,state);assert.equal(summary.stage,'총괄 판단');assert.equal(summary.count,0);
    assert.doesNotMatch(renderWorkSummary(project,state),/내 결정 \d|결과 보고 결정/);
    assert.equal(homeCards(state).todo[0].id,'empty');
  }
  const ready={...run,decisionNotice:{status:'ready',deliveryId:'d'}},item={id:'confirm:r:v2:i1:c',runId:'r',kind:'confirm',page:'run',here:true,options:[{id:'approve'}]};
  const state={projects:[project],runs:[ready],sessions:[],deliveries:[{...delivery,status:'succeeded',evaluated:true}],decisions:[item]};
  assert.equal(pendingDecision(ready,state.deliveries),null);assert.equal(goalStatus(ready,{deliveries:state.deliveries}).label,'내 결정 필요');
  assert.equal(workSummary(project,state).count,1);assert.match(renderWorkSummary(project,state),/결과 보고 결정/);
});
