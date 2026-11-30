import test from 'node:test';import assert from 'node:assert/strict';
import {prompts} from '../src/goals/prompts.js';

function fixture(){const run={id:'r',version:2,goal:'기존 결과 보완',description:'원본 보존',cwd:'/work',iteration:3,sessionId:'worker',reviewerId:'reviewer',
 criteria:[{id:'task',label:'실행 결과 보고',type:'actor',status:'passed',evidence:[{detail:'이전 실행 결과'}]},
  {id:'legacy_artifact_1',label:'원본 파일',type:'file',status:'passed',path:'original.txt',evidence:[{detail:'파일 검증'}]},
  {id:'quiet_review',label:'독립 리뷰',type:'reviewer',status:'awaiting_review',evidence:[]},
  {id:'user_confirm',label:'사용자 확인',type:'manual',status:'pending',evidence:[]}]};
 const context={session:()=>({mode:'workspace-write',interface:'cli'}),workSession:()=> 'worker',specFor:()=>'',accessNotice:()=>'',resources:null};return{run,context};}
test('a work follow-up shows passed actor conditions as required response IDs and identifies reviewer conditions as context',()=>{
 const {run,context}=fixture(),body=prompts.promptBody.call(context,run,'work');
 assert.match(body,/"id":"task"[^\n]*"type":"actor","status":"passed"/);
 assert.match(body,/이번 작업 응답에 판정과 근거를 넣을 actor 조건 ID: \["task"\]/);
 assert.match(body,/이전에 통과한 actor 조건도 이번 응답에서 각각 보고/);
 assert.match(body,/reviewer 조건은 독립 리뷰의 몫이며 참고만/);
 assert.match(body,/파일·명령 검증과 수동 확인을 대신 판정하지 마세요/);
});
test('review presents all evidence but asks for verdicts only for reviewer condition IDs',()=>{
 const {run,context}=fixture(),body=prompts.promptBody.call(context,run,'review');
 assert.match(body,/"id":"task"/);assert.match(body,/"id":"legacy_artifact_1"/);assert.match(body,/"id":"user_confirm"/);
 assert.match(body,/이번 리뷰에서 판정할 reviewer 조건 ID: \["quiet_review"\]/);
 assert.match(body,/actor·파일·명령·수동 조건은 참고하며 해당 조건의 판정을 대신하지 마세요/);
});
