import test from 'node:test';
import assert from 'node:assert/strict';
import { renderRemoteReview } from '../public/views/render-remote-review.js';

test('review view shows the whole result and all conditions escaped, with actions initially disabled',()=>{
  const long='한'.repeat(9000)+'<script>tail</script>';
  const html=renderRemoteReview({goal:'목표 <a>',result:long,criteria:[{label:'조건 <b>',status:'pending',evidence:[{detail:'근거 <img>'}]}]});
  assert.ok(html.includes('한'.repeat(9000)));assert.match(html,/&lt;script&gt;tail&lt;\/script&gt;/);
  assert.match(html,/조건 &lt;b&gt;/);assert.match(html,/근거 &lt;img&gt;/);assert.doesNotMatch(html,/<script>/);
  assert.match(html,/data-remote-reviewed/);assert.match(html,/data-remote-action="approve" disabled/);
  assert.match(html,/data-remote-action="reject" disabled/);
  assert.match(renderRemoteReview(null),/원래 기기/);
});
test('review names the bound source and project and labels full reasons without raw status or JSON',()=>{
  const packet={sourceNodeId:'aaaaaaaa-1',projectId:'bbbbbbbb-1',goal:'목표',result:'전체 결과',criteria:[
    {label:'보고',status:'passed',evidence:[{source:'actor',passed:true,detail:'전문 <안전>'},{source:'reviewer',passed:false,detail:'다시 확인'}]},
    {label:'확인',status:'pending',evidence:[]}]};
  const html=renderRemoteReview(packet,{sourceName:'Mac <A>',projectName:'같은 이름'});
  assert.match(html,/Mac &lt;A&gt; › 같은 이름/);assert.match(html,/실행 에이전트 보고/);assert.match(html,/리뷰 보고 \(자체 보고, 독립 검증 아님\)/);
  assert.match(html,/전문 &lt;안전&gt;/);assert.match(html,/아직 기록된 근거가 없습니다/);assert.match(html,/미확인/);
  assert.doesNotMatch(html,/>pending|\[\]|"detail"/);
  assert.match(renderRemoteReview(packet),/aaaaaaaa › bbbbbbbb/);
  assert.match(renderRemoteReview({...packet,sourceNodeId:'cccccccc-2'},{sourceName:'Mac B',projectName:'같은 이름'}),/Mac B › 같은 이름/);
});
