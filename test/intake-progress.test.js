import test from 'node:test';
import assert from 'node:assert/strict';
import { intakeProgress, renderIntakePage } from '../public/views/render-intake-page.js';
const project={id:'p',intake:{status:'confirmed',goalChoices:[{id:'c',index:0,status:'proposed'}],firstGoals:[{title:'검토'}],planApproval:{candidates:[{id:'c'}]}}};
test('a current plan takes priority, and approval is shown only with complete decisions',()=>{
  assert.equal(intakeProgress(project,{items:[{projectId:'p',kind:'intakeplan'}]}),'');
  assert.match(intakeProgress(project),/계획을 승인했습니다/);
  assert.equal(intakeProgress(project,{decisionsComplete:false}),'');
  assert.equal(intakeProgress({...project,intake:{...project.intake,planDeferred:{}}}),'');
});
test('only same-project actual runs link; queued is not described as started',()=>{
  const p={...project,intake:{...project.intake,goalChoices:[{id:'c',runId:'r'}]}};
  const run={id:'r',projectId:'p',status:'ready',goal:'첫 목표',createdAt:1};
  assert.equal(intakeProgress(p,{runs:[{...run,projectId:'other'}]}),'');
  const html=intakeProgress(p,{runs:[run],deliveries:[{runId:'r',kind:'work',status:'claimed',createdAt:1}]});
  assert.match(html,/목표를 등록했습니다/);assert.doesNotMatch(html,/목표를 시작했습니다/);assert.match(html,/data-run="r"/);
});
test('work completion and review phase are reported with actual evidence',()=>{
  const p={...project,intake:{...project.intake,goalChoices:[{id:'c',runId:'r'}]}};
  const run={id:'r',projectId:'p',status:'waiting_review',goal:'첫 목표',createdAt:1};
  const work={runId:'r',kind:'work',status:'succeeded',createdAt:1};
  assert.match(intakeProgress(p,{runs:[run],deliveries:[work,{runId:'r',kind:'review',status:'claimed',createdAt:2}]}),/목표를 시작했습니다.*검토 요청 대기/);
  assert.match(intakeProgress(p,{runs:[run],deliveries:[work,{runId:'r',kind:'review',status:'running',createdAt:2}]}),/검토 중/);
  assert.match(intakeProgress(p,{runs:[run],deliveries:[work,{runId:'r',kind:'review',status:'uncertain',createdAt:2}]}),/멈춤/);
});

test('question elapsed time binds only the current project lead intake delivery', () => {
  const project = {id:'p',name:'P',intake:{status:'asking',round:2,lead:{sessionId:'s'},questions:[],attachments:[]}};
  const deliveries = [{id:'old',projectId:'p',sessionId:'s',kind:'intake',status:'succeeded',createdAt:10},
    {id:'foreign',projectId:'q',sessionId:'s',kind:'intake',status:'running',createdAt:30},
    {id:'current',projectId:'p',sessionId:'s',kind:'intake',status:'running',createdAt:20}];
  assert.match(renderIntakePage(project,{deliveries}),/data-intake-elapsed="20"/);
  assert.doesNotMatch(renderIntakePage(project,{deliveries:deliveries.slice(0,2)}),/data-intake-elapsed/);
});
test('a prior version result does not imply the current goal has started', () => {
  const p={...project,intake:{...project.intake,goalChoices:[{id:'c',runId:'r'}]}};
  const run={id:'r',projectId:'p',version:2,status:'ready',goal:'새 시도'};
  assert.match(intakeProgress(p,{runs:[run],deliveries:[{runId:'r',version:1,kind:'work',status:'succeeded'}]}),/목표를 등록했습니다/);
});
