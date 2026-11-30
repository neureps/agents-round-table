import test from 'node:test';
import assert from 'node:assert/strict';
import {modelCallLabel, sessionProjects, displaySessions} from '../public/views/render-agent-list.js';
test('legacy unknown model call counts remain unknown; recorded zero is explicit',()=>{
  assert.equal(modelCallLabel({}), '모델 요청 횟수 미확인');assert.equal(modelCallLabel({modelCalls:0}),'모델 요청 0회');
  assert.equal(modelCallLabel({modelCalls:-1}),'모델 요청 횟수 미확인');
});
test('agent projects include resumable limits and current intake/roles, while display-only archives stay separate',()=>{
  const state={projects:[{id:'p',name:'현재 작업',intake:{lead:{sessionId:'lead'}}}],runs:[{projectId:'p',sessionId:'worker',status:'limit_reached'}]};
  assert.equal(sessionProjects('worker',state)[0].name,'현재 작업');assert.equal(sessionProjects('lead',state)[0].name,'현재 작업');
  assert.deepEqual(sessionProjects('free',state),[]);
  assert.deepEqual(displaySessions({sessions:[{id:'active'}],archivedSessions:[{id:'old'}]}).map(s=>s.id),['active','old']);
});
