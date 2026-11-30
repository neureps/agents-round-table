import test from 'node:test';
import assert from 'node:assert/strict';
import { parseReplySummary, SUMMARY_RULE } from '../src/goals/reply-summary.js';
import { excerpt, nextActions, renderSummaryBlock, summaryOf } from '../public/views/reply-summary.js';
import { renderDecisionCard } from '../public/views/render-decisions.js';
import { renderManualBody } from '../public/views/render-manual.js';

// 회신 요약 소제목: 서버가 맨 위 3줄을 읽고(없으면 null), 화면이 크게 보이고 상세는 접는다. 모든 글은 이스케이프한다.
test('the summary lines are read in the usual forms: plain, markdown, full-width colon; the first of each wins; states are normalized; nothing means null',
  () => {
  assert.deepEqual(parseReplySummary('결론: 고쳤습니다.\n다음 할 일: 사용자가 승인하세요.\n상태: 완료\n상세'), { conclusion: '고쳤습니다.', next: '사용자가 승인하세요.', state: '완료' });
  assert.deepEqual(parseReplySummary('**결론:** 막혔습니다\n- 다음 할 일： ssh 허용이 필요합니다\n# 상태: 막힘.\n'), { conclusion: '막혔습니다', next: 'ssh 허용이 필요합니다', state: '막힘' });
  assert.equal(parseReplySummary('상태: 부분완료').state, '부분 완료');
  assert.equal(parseReplySummary('상태: 진행 중').state, '진행 중', 'an unknown state is kept as written');
  assert.equal(parseReplySummary('결론: 처음\n결론: 나중').conclusion, '처음');
  assert.equal(parseReplySummary('그냥 문장입니다.\n둘째 줄'), null);
  assert.equal(parseReplySummary(null), null);
  assert.equal(parseReplySummary(`${'줄\n'.repeat(20)}결론: 너무 늦게 나옴`), null, 'only the top of the reply counts');
  assert.equal(parseReplySummary('결론: password=hunter2 로 접속').conclusion, '로 접속'.length ? 'password=[redacted] 로 접속' : '', 'secrets are masked');
  assert.match(SUMMARY_RULE, /「결론: …」/);
});

test('without the lines the first two sentences are excerpted (code blocks and JSON are skipped), and a given summary wins', () => {
  assert.equal(excerpt('작업을 끝냈습니다. 테스트도 통과했습니다. 세 번째 문장입니다.'), '작업을 끝냈습니다. 테스트도 통과했습니다.');
  assert.equal(excerpt('```json\n{"a":1}\n```\n실제 설명입니다. 둘째.'), '실제 설명입니다. 둘째.');
  assert.equal(excerpt('{\n"criteria": []\n}'), '');
  assert.deepEqual(summaryOf({ summary: { conclusion: '결론', next: null, state: '완료' }, result: '다른 글' }), { conclusion: '결론', next: null, state: '완료',
    auto: false });
  assert.deepEqual(summaryOf({ result: '앞 문장입니다. 둘째 문장입니다. 셋째.' }), { conclusion: '앞 문장입니다. 둘째 문장입니다.', next: null, state: null, auto: true });
  assert.equal(summaryOf({ result: '' }), null);
  assert.equal(summaryOf(null), null);
});

test('the block shows the conclusion, next step and state first and folds the detail; an excerpt says so; every text is escaped', () => {
  const html = renderSummaryBlock({ conclusion: '<b>끝</b>', next: '사용자: 결과를 승인하세요', state: '완료', auto: false }, { detail: '<pre>상세</pre>', runId: 'r1' });
  assert.match(html, /<h3 class="rs-conclusion"><span class="badge run">완료<\/span> 결론: &lt;b&gt;끝&lt;\/b&gt;<\/h3>/);
  assert.match(html, /<p class="rs-next"><strong>다음 할 일:<\/strong> 사용자: 결과를 승인하세요<\/p>/);
  assert.match(html, /<details class="reply-detail"><summary>자세히 보기<\/summary><pre>상세<\/pre><\/details>/);
  assert.ok(html.indexOf('rs-conclusion') < html.indexOf('reply-detail'), 'the summary comes first');
  assert.equal(html.includes('<b>끝'), false);
  const auto = renderSummaryBlock({ conclusion: '발췌 문장', next: null, state: null, auto: true });
  assert.match(auto, /is-auto/);
  assert.match(auto, /에이전트가 요약을 쓰지 않아 앞부분을 발췌했습니다/);
  assert.match(html, /<p class="hint rs-source">에이전트가 쓴 요약입니다\(사실 확인은 자세히 보기에서\)\.<\/p>/, 'the source of the summary is stated');
  assert.equal(auto.includes('결론:'), false, 'an excerpt is not presented as the agent\'s conclusion');
  assert.equal(renderSummaryBlock(null), '');
  assert.match(renderSummaryBlock(null, { detail: '<p>x</p>' }), /자세히 보기/);
  assert.match(renderSummaryBlock({ conclusion: null, next: null, state: '막힘' }), /<h3 class="rs-conclusion"><span class="badge stop">막힘<\/span> <\/h3>/);
});

test('the next-step text becomes buttons the person can press only for harmless actions: decisions and the goal; access and network words never get a ' +
  'button, only a note that it is the agent\'s suggestion', () => {
  assert.deepEqual(nextActions('ssh 접근 허용을 추가하세요', { runId: 'r1' }), [], 'no button for access');
  assert.deepEqual(nextActions('결과를 확인하고 승인하세요').map(a => a.label), ['결정함 열기']);
  assert.deepEqual(nextActions('목표 범위를 고쳐 주세요', { runId: 'r1' }).map(a => a.attr), ['data-run="r1"']);
  assert.deepEqual(nextActions('목표를 고치려면 접근 허용과 승인이 필요합니다', { runId: 'r1' }).map(a => a.label), ['목표 화면 열기'],
    'the decision button is dropped when access is mentioned');
  assert.deepEqual(nextActions('에이전트가 테스트를 더 돌립니다'), []);
  assert.deepEqual(nextActions('목표 화면에서 고치세요'), [], 'a goal button needs a run id');
  const html = renderSummaryBlock({ conclusion: 'c', next: '네트워크 접근 허용을 추가하세요', state: '막힘' });
  assert.equal(html.includes('data-next-access'), false);
  assert.match(html, /<p class="hint rs-suggestion">에이전트의 제안입니다\. 접근·네트워크 허용은 직접 판단해서/);
  assert.equal(renderSummaryBlock({ conclusion: 'c', next: '결과를 확인하세요', state: '완료' }).includes('rs-suggestion'), false);
});

test('the decision card and the manual-approval window put the summary on top and keep the full text folded', () => {
  const card = renderDecisionCard({ id: 'blocked:1', kind: 'blocked', runId: 'r1', detail: '막힘 이유', options: [{ id: 'retry', label: '다시 시도', text: 'none' }],
    here: true,
    replySummary: { conclusion: '접근 권한이 없어 멈췄습니다', next: '사용자: ssh 접근 허용을 추가하세요', state: '막힘' } });
  assert.match(card, /<h3 class="rs-conclusion"><span class="badge stop">막힘<\/span> 결론: 접근 권한이 없어 멈췄습니다<\/h3>/);
  assert.equal(card.includes('data-next-access'), false, 'no access button on a card');
  assert.match(card, /에이전트의 제안입니다/);
  assert.ok(card.indexOf('rs-conclusion') < card.indexOf('막힘 이유'), 'the summary is above the detail');
  const run = { id: 'r1', goal: '목표', lastDeliveryId: 'd1', criteria: [{ id: 'c1', label: '확인', status: 'pending', evidence: [] }], changedFiles: [] };
  const body = renderManualBody({ run, criterion: run.criteria[0],
    deliveries: [{ id: 'd1', runId: 'r1', result: '결론: 끝났습니다\n다음 할 일: 승인하세요\n상태: 완료\n상세 본문' }] });
  assert.ok(body.indexOf('rs-conclusion') < body.indexOf('data-manual-full'), 'the summary block precedes the folded full result');
  assert.match(body, /<details data-manual-full><summary>회신 전문 보기/);
  const plain = renderManualBody({ run, criterion: run.criteria[0], deliveries: [{ id: 'd1', runId: 'r1', result: '첫 문장입니다. 둘째 문장입니다. 셋째 문장입니다.' }] });
  assert.match(plain, /에이전트가 요약을 쓰지 않아 앞부분을 발췌했습니다/);
});

test('summary lines inside code fences or quotes are ignored, hidden and direction characters are removed, markup in the next step stays text, and a huge ' +
  'line is not a time bomb', () => {
  assert.equal(parseReplySummary('```\n결론: 코드 안의 글\n```\n> 결론: 인용 안의 글\n그냥 문장'), null);
  assert.equal(parseReplySummary('결론: 진짜\n```\n다음 할 일: 가짜\n```').next, null);
  const sneaky = parseReplySummary(`결론: 안녕${String.fromCharCode(0x202e)}${String.fromCharCode(0x200b)}하세요${String.fromCharCode(7)}`);
  assert.equal(sneaky.conclusion, '안녕하세요', 'control and bidi characters are removed');
  const html = renderSummaryBlock({ conclusion: 'c', next: '<script>alert(1)</script> 확인하세요', state: '완료' });
  assert.equal(html.includes('<script>'), false);
  assert.match(html, /&lt;script&gt;alert\(1\)&lt;\/script&gt;/);
  const started = Date.now();
  parseReplySummary(`결론: a${' '.repeat(300000)}b`);
  parseReplySummary(`${'결론: x '.repeat(40000)}`);
  parseReplySummary(`${'*'.repeat(300000)}결론: z`);
  assert.ok(Date.now() - started < 1000, `${Date.now() - started}ms`);
});

// 2026-11-29: 값 맨 앞의 인라인 코드 백틱이 강조 기호와 함께 지워져 「export PATH` 명령으로 …」처럼 뒤 백틱만 남았다.
test('inline code and bold at either end of a summary value stay whole; only unpaired marks left by a bold label are removed', () => {
  const value = line => parseReplySummary(line)?.conclusion;
  for (const [line, shown] of [
    ['결론: `export PATH` 명령으로 메모를 씁니다.', '`export PATH` 명령으로 메모를 씁니다.'],
    ['**결론:** `x` 명령을 더했습니다.', '`x` 명령을 더했습니다.'],
    ['결론: **굵게** 강조한 결과', '**굵게** 강조한 결과'],
    ['**결론**: `x`', '`x`'],
    ['결론: 마지막에 쓰는 명령은 `ls -l`', '마지막에 쓰는 명령은 `ls -l`'],
    ['**결론: 문장 전체를 굵게**', '문장 전체를 굵게'],
    ['**결론:** **중요** 한 가지', '**중요** 한 가지'],
    ['`결론: 코드로 감싼 줄`', '코드로 감싼 줄'],
    ['_결론_: __init__ 파일을 고쳤습니다', '__init__ 파일을 고쳤습니다']
  ]) assert.equal(value(line), shown, line);
});
