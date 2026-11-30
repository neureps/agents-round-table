import { test } from 'node:test';
import assert from 'node:assert/strict';
import { homeCards } from '../public/views/work-summary.js';
test('home surfaces exact actionable decisions and latest active goal', () => {
  const state = { projects: [{ id: 'p', name: '<Project>' }], runs: [
    { id: 'active', projectId: 'p', goal: 'Current', status: 'waiting_review', reviewerId: 's', createdAt: 1 },
    { id: 'old', projectId: 'p', goal: 'Old', status: 'completed', createdAt: 2 }], sessions: [{ id: 's', name: 'Reviewer' }],
    deliveries: [{ runId: 'active', sessionId: 's', status: 'claimed' }], decisions: [
      { id: 'confirm:exact', kind: 'confirm', page: 'run', projectId: 'p', runId: 'active', summary: '결과 확인', here: true, options: [{}] },
      { id: 'other', kind: 'blocked', projectId: 'p', detail: '막힌 이유', here: true, options: [{}] },
      { id: 'remote', here: false, options: [{}] }] };
  const { todo, work } = homeCards(state);
  assert.equal(todo.length, 2); assert.match(todo[0].html, /data-manual-decision="confirm:exact"/);
  assert.match(todo[1].html, /data-home-decision="other"/); assert.match(todo[1].html, /막힌 이유/);
  assert.match(work[0].html, /Current/); assert.doesNotMatch(work[0].html, />Old</); assert.match(work[0].html, /요청을 처리 중/);
  assert.doesNotMatch(work[0].html, /<Project>/);
  state.deliveries[0].status = 'running'; assert.match(homeCards(state).work[0].html, /검토 중/);
  state.connectionIssue = true; assert.match(homeCards(state).work[0].html, /연결 확인 필요/);
});
test('home does not claim no work when decisions fail and links intake directly', () => {
  const state = { projects: [{id:'p',name:'계획',intake:{status:'waiting'}}], decisions: [] };
  assert.match(homeCards(state).todo[0].html, /data-open-intake="p"/);
  assert.match(homeCards({...state, decisionsFailed:true}).todo[0].html, /불러오지 못했습니다/);
});
test('old delivery evidence and remote approvals are represented without claiming active work', () => {
  const state = { projects: [{id:'p',name:'Project'}], runs:[{id:'r',projectId:'p',version:2,goal:'new',status:'waiting_result'}],
    deliveries:[{id:'d',runId:'r',version:1,status:'running',kind:'work',sessionId:'s'}],
    decisions:[{id:'perm',kind:'approval',here:false,where:'Codex 앱',detail:'도구 허용 요청'}] };
  const {todo,work}=homeCards(state);
  assert.match(todo[0].html,/Codex 앱에서 권한을 확인/);
  assert.doesNotMatch(work[0].html,/작업 중/);
});
