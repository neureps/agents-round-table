import test from 'node:test';
import assert from 'node:assert/strict';
import { lastResult, manualReady, renderManualBody, manualSuggestion, resultSummary } from '../public/views/render-manual.js';
import { renderDecisionCard } from '../public/views/render-decisions.js';

// 수동 완료 확인 창(순수 함수): 판단할 결과를 보이고, 승인은 확인 표시 전에는 꺼져 있으며, 판정은 빈 값으로 시작한다.
const criterion = { id: 'c1', label: '사용자가 결과를 확인한다', type: 'manual', status: 'pending', evidence: [] };
const run = (over = {}) => ({ id: 'r1', goal: '업로드 오류 고치기\n자세한 설명', lastDeliveryId: 'd2', changedFiles: undefined,
  criteria: [{ id: 'f', label: 'proof.txt가 있다', type: 'file', status: 'passed',
    evidence: [{ detail: 'proof.txt 확인\n둘째 줄', hash: 'abcdef0123456789abcd' }] }, criterion], ...over });
const deliveries = [{ id: 'd1', runId: 'r1', result: '옛 결과' }, { id: 'd2', runId: 'r1', result: '<b>수정 완료</b>: 업로드 한도를 늘렸습니다.' },
  { id: 'd9', runId: 'other', result: '다른 목표' }];

test('the dialog shows what is being judged: the agent\'s last result (escaped), every criterion with its verdict and evidence, and no verdict select', () => {
  const html = renderManualBody({ run: run(), criterion, deliveries });
  assert.match(html, /<h3>에이전트의 마지막 결과<\/h3>/);
  assert.match(html, /&lt;b&gt;수정 완료&lt;\/b&gt;: 업로드 한도를 늘렸습니다\./);
  assert.equal(html.includes('옛 결과') || html.includes('다른 목표'), false, 'only the delivery the server will approve');
  assert.equal(html.includes('<b>'), false);
  assert.match(html, /<th scope="row">proof\.txt가 있다<\/th><td>통과<\/td><td class="hint">proof\.txt 확인 <code>abcdef012345<\/code>/);
  assert.match(html, /<tr class="current-criterion"><th scope="row">사용자가 결과를 확인한다<\/th><td>미확인<\/td>/);
  assert.match(html, /지금 판단할 조건: <strong>사용자가 결과를 확인한다<\/strong>/);
  assert.equal(/<select/.test(html), false, 'no verdict select that defaults to approval');
  assert.match(html, /data-manual-decide="approve" disabled>승인하고 완료/, 'approval starts disabled');
  assert.match(html, /data-manual-decide="revise">수정 요청 보내기/);
  assert.match(html, /<input type="checkbox" data-manual-seen> 위 결과를 확인했습니다/);
  assert.match(html, /수정 지시\(수정 요청에는 필수, 승인에는 선택\)/);
  assert.ok(html.indexOf('id="manual-detail"') < html.indexOf('data-manual-seen'));
  assert.ok(html.indexOf('data-manual-seen') < html.indexOf('data-manual-decide="approve"'));
  assert.match(html, /class="manual-seen check-label"/);
});

test('a long result is a short summary with the whole text folded (cut at a cap), the changed files appear when known, and no result is a warning', () => {
  const long = '가'.repeat(2000);
  const html = renderManualBody({ run: run({ changedFiles: ['src/a.js', '<x>.md'] }), criterion, deliveries: [{ id: 'd2', runId: 'r1', result: long }] });
  assert.match(html, /에이전트가 요약을 쓰지 않아 앞부분을 발췌했습니다/);
  assert.match(html, /<details data-manual-full><summary>회신 전문 보기\(2000자\)<\/summary>/);
  assert.match(html, /<h3>바뀐 파일<\/h3><ul><li><code>src\/a\.js<\/code><\/li><li><code>&lt;x&gt;\.md<\/code><\/li>/);
  const huge = renderManualBody({ run: run(), criterion, deliveries: [{ id: 'd2', runId: 'r1', result: '나'.repeat(49000) }] });
  assert.match(huge, /…\(이후 생략\)/);
  const none = renderManualBody({ run: run({ lastDeliveryId: null }), criterion, deliveries });
  assert.match(none, /볼 수 있는 실행 결과가 없습니다/);
  assert.equal(none.includes('data-manual-summary'), false);
  assert.match(renderManualBody({ run: null, criterion }), /확인할 조건을 찾지 못했습니다/);
});

test('result lookup and the readiness rule: approve needs the seen mark, revise does not need it (it needs a note, checked when sending)', () => {
  assert.equal(lastResult(run(), deliveries).id, 'd2');
  assert.equal(lastResult(run({ id: 'other' }), deliveries), null, 'another goal\'s delivery does not count');
  assert.deepEqual(resultSummary(null), { text: '', short: '', long: false, full: '', cut: false });
  assert.deepEqual(manualReady({ seen: false }), { approve: false, revise: true });
  assert.deepEqual(manualReady({ seen: true }), { approve: true, revise: true });
});

test('in the decision box the confirmation item is one summary line with the result and a button to the goal; the options stay in the data for voice', () => {
  const item = { id: 'confirm:r1', runId: 'r1', kind: 'confirm', title: '업로드 오류 고치기', here: true, who: '총괄', pageOnly: true, page: 'run',
    summary: '작업 결과를 확인하고 승인할지 결정하세요: 수정 완료 <i>', detail: 'x',
    options: [{ id: 'approve', label: '승인', text: 'optional' }, { id: 'reject', label: '수정 요청', text: 'required' }] };
  const html = renderDecisionCard(item);
  assert.match(html, /작업 결과를 확인하고 승인할지 결정하세요: 수정 완료 &lt;i&gt;/);
  assert.match(html, /<button type="button" class="primary" data-manual-decision="[^"]+">결과 보고 결정<\/button>/);
  assert.equal(html.includes('data-decision-option'), false, 'no quick approve in the box');
  assert.equal(item.options.length, 2);
});

test('the request a dialog button sends: approving needs the seen mark and carries the result id; a revision needs a note and carries none', async () => {
  const { manualRequest } = await import('../public/views/render-manual.js');
  const base = { criterionId: 'c1', resultId: 'd2' };
  assert.match(manualRequest({ ...base, approve: true, seenChecked: false }).error, /확인했다고 표시/);
  assert.match(manualRequest({ ...base, approve: true, seenChecked: true, resultId: '' }).error, /확인할 결과가 없습니다/);
  assert.deepEqual(manualRequest({ ...base, approve: true, seenChecked: true, detail: ' 좋아요 ' }).body,
    { criterionId: 'c1', passed: true, detail: '좋아요', seen: 'd2' });
  assert.deepEqual(manualRequest({ ...base, approve: true, seenChecked: true, detail: '' }).body,
    { criterionId: 'c1', passed: true, detail: '', seen: 'd2' });
  assert.match(manualRequest({ ...base, approve: false, detail: '  ' }).error, /지시를 적어야/);
  assert.deepEqual(manualRequest({ ...base, approve: false, detail: '고치세요' }).body, { criterionId: 'c1', passed: false, detail: '고치세요' });
  const named = renderManualBody({ run: run(), criterion, deliveries });
  assert.match(named, /<div data-manual-result="d2"><\/div>/, 'the dialog names the result on screen');
  assert.match(renderManualBody({ run: run({ lastDeliveryId: null }), criterion, deliveries }), /data-manual-result=""/);
});

test('a path-only reply is not presented as a concrete outcome', () => {
  const html = renderManualBody({run:run(),criterion,deliveries:[{id:'d2',runId:'r1',result:'보고서: docs/report.md'}]});
  assert.match(html,/구체적인 결과 요약 없음/); assert.match(html,/회신 전문 보기/);
});
test('unreadable evidence preserves the reply and revision request while warning that approval is blocked',()=>{
  const html=renderManualBody({run:run(),criterion,deliveries,readError:true});
  assert.match(html,/승인을 잠시 막았습니다/);assert.match(html,/회신 전문 보기/);assert.match(html,/수정 요청 보내기/);
});


test('manual suggestion cites only a current ready coordinator judgment or unmet conditions', () => {
  const r={version:2,iteration:3,reviewedIteration:2,lastDeliveryId:'work',decisionRequested:'2:3:2:work',
    decisionNotice:{id:'j',status:'ready',reason:'검증 근거',recommendation:'범위 내 보완'},
    criteria:[{type:'manual',label:'승인',status:'pending'},{type:'file',label:'결과 파일',status:'failed'}]};
  assert.match(manualSuggestion(r),/총괄 검토 근거: 검증 근거/);
  assert.match(manualSuggestion(r),/총괄 검토 제안: 범위 내 보완/);
  for(const change of [{decisionRequested:'old'},{reviewedIteration:3},{lastDeliveryId:'old'},{decisionNotice:{...r.decisionNotice,status:'pending'}}]) {
    const draft=manualSuggestion({...r,...change});assert.match(draft,/결과 파일/);assert.doesNotMatch(draft,/총괄 검토 근거|승인/);
  }
  assert.match(manualSuggestion({...r,decisionRequested:null,criteria:[]}),/완료 조건/);
  const long=manualSuggestion({...r,decisionNotice:{...r.decisionNotice,reason:'가'.repeat(10000)}});
  assert.match(long,/총괄 검토 제안: 범위 내 보완/);assert.ok(long.length<=4000);
});
