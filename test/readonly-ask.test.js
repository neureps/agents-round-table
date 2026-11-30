import test from 'node:test';
import assert from 'node:assert/strict';
import { askWithFormatRetries } from '../src/goals/quiet/readonly-ask.js';

const ok = text => ({ status: 'succeeded', text });
const accept = value => (value?.good ? { value } : { error: '필드를 확인하세요' });

test('readonly-ask: a good first reply returns at once; a bad one is asked again with the previous problem; the retries run out', async () => {
  const sent = [];
  const send = replies => async body => { sent.push(body);return replies.shift(); };
  assert.deepEqual(await askWithFormatRetries(send([ok('{"good":1}')]), { prompt: 'Q', retries: 2, suffix: '다시', accept }), { value: { good: 1 } });
  sent.length = 0;
  const r = await askWithFormatRetries(send([ok('nope'), ok('{"good":2}')]), { prompt: 'Q', retries: 2, suffix: '다시', accept });
  assert.deepEqual(r, { value: { good: 2 } });assert.equal(sent.length, 2);assert.equal(sent[0], 'Q');assert.match(sent[1], /\[형식 수정 요청\] 직전 응답의 문제: 필드를 확인하세요\n다시$/);
  sent.length = 0;
  const bad = await askWithFormatRetries(send([ok('a'), ok('b'), ok('c')]), { prompt: 'Q', retries: 2, suffix: '다시', accept });
  assert.deepEqual(bad, { exhausted: true, note: '필드를 확인하세요' });assert.equal(sent.length, 3, 'retries + 1 requests');
});

test('readonly-ask: aborted, busy and not-sent replies stop the loop without another request', async () => {
  const one = reply => askWithFormatRetries(async () => reply, { prompt: 'Q', retries: 2, suffix: 's', accept });
  assert.deepEqual(await one({ aborted: true }), { aborted: true });assert.deepEqual(await one({ status: 'busy' }), { busy: true });
  const failed = await one({ status: 'abandoned', uncertain: true, reason: 'x' });assert.equal(failed.notSucceeded, true);assert.equal(failed.sent.uncertain, true);
});
