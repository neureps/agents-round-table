import test from 'node:test';
import assert from 'node:assert/strict';
import { parseReplySummary, summaryRule } from '../src/goals/reply-summary.js';
import { coordinatorAdvice } from '../public/views/render-manual.js';

// 결함 131: 영어 작업 답이 ```json 하나이고 요약 세 줄이 summary 칸에 있어도 결론·다음·상태를 읽는다.
const lines = 'Conclusion: added the --help option\nNext: the user can confirm the result\nStatus: Partly done';
const reply = summary => '```json\n' + JSON.stringify({ criteria: [{ id: 'task', passed: true, reason: 'done' }], summary, blocked: false }, null, 2) + '\n```';
const read = { conclusion: 'added the --help option', next: 'the user can confirm the result', state: '부분 완료' };

test('summary lines inside the JSON summary field are read, fenced or bare', () => {
  assert.deepEqual(parseReplySummary(reply(lines)), read);
  assert.deepEqual(parseReplySummary(JSON.stringify({ summary: lines })), read);
  assert.deepEqual(parseReplySummary(`Here is the result.\n\n${reply(lines)}`), read);
  assert.equal(parseReplySummary(reply('결론: 고쳤습니다\n상태: 완료')).state, '완료');
});
test('lines at the top of the reply still win, and a plain JSON summary is not invented into three lines', () => {
  assert.equal(parseReplySummary(`Conclusion: top\nStatus: Done\n\n${reply(lines)}`).conclusion, 'top');
  assert.equal(parseReplySummary(reply('added the option')), null);
  assert.equal(parseReplySummary('```json\n{"done":true}\n```'), null);
});
test('the English rule puts the three lines above the code block', () => {
  assert.match(summaryRule({ language: 'en' }), /above the code block/);
  assert.doesNotMatch(summaryRule({}), /above the code block/);
});
test('a long Coordinator recommendation ends at a word', () => {
  const text = `${'word '.repeat(200)}end`;
  const html = coordinatorAdvice({ version: 1, iteration: 1, lastDeliveryId: 'd', decisionRequested: '1:1:0:d', decisionNotice: { status: 'ready', recommendation: text } });
  assert.match(html, /word…/);
});
