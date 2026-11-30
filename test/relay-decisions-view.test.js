import test from 'node:test';
import assert from 'node:assert/strict';
import { renderRelayDecisions } from '../public/views/render-relay-decisions.js';
test('remote decision notices keep projects and node selection isolated and show stale or partial state',()=>{
  const rows=[{sourceNodeId:'source-a',sourceName:'기기 <A>',projectId:'project-a',receivedAt:1000,offline:true,completeness:'partial',
    items:[{response:'source-only',summary:'소유 기기에서 확인하세요.'}]},
  {sourceNodeId:'source-b',sourceName:'기기 B',projectId:'project-b',receivedAt:1000,offline:false,completeness:'full',
    items:[{response:'source-only',summary:'소유 기기에서 확인하세요.'}]}];
  const html=renderRelayDecisions(rows,'source-a');assert.match(html,/기기 &lt;A&gt;/);assert.doesNotMatch(html,/기기 B/);
  assert.match(html,/연결 끊김/);assert.match(html,/일부 항목만 표시/);assert.equal(renderRelayDecisions(rows,'local'),'');
});
test('review buttons carry exact binding and are disabled for stale or offline sources',()=>{
  const row={sourceNodeId:'source-a',sourceName:'기기',projectId:'project-a',grantId:'grant-a',grantRevision:2,
    projectName:'프로젝트',receivedAt:1000,completeness:'full',items:[{id:'decision-a',response:'review',summary:'결과 확인'}]};
  const ready=renderRelayDecisions([row]);
  for(const expected of ['data-relay-review="decision-a"','data-relay-source="source-a"','data-relay-project="project-a"',
    'data-relay-grant="grant-a"','data-relay-revision="2"'])assert.ok(ready.includes(expected));
  assert.doesNotMatch(ready,/disabled/);
  for(const state of [{offline:true},{stale:true}])assert.match(renderRelayDecisions([{...row,...state}]),/disabled/);
});
