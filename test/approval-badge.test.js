import test from 'node:test';
import assert from 'node:assert/strict';
import { approvalStates } from '../public/shared/approval-state.js';
import { renderProjectChatFeed } from '../public/views/render-project-chat.js';
import { setLocale } from '../public/i18n/index.js';

// 결함 127: 허용한 뒤에는 대기 행의 배지도 결과(허용함·거절됨·시간 초과)로 보인다. 두 언어 모두.
const row = (seq, entry) => ({ seq, at: seq, entry });
const delivery = entries => [{ id: 'd', kind: 'work', status: 'running', createdAt: 1, entries }];
const badges = html => [...html.matchAll(/<span class="badge[^"]*">([^<]*)<\/span>/g)].map(m => m[1]);

test('a settled approval shows its outcome on both rows; an open one stays waiting', () => {
  const entries = [row(1, { type: 'approval', state: 'waiting', text: 'a' }), row(2, { type: 'approval', state: 'allowed', text: 'ok' }),
    row(3, { type: 'approval', state: 'waiting', text: 'b' }), row(4, { type: 'approval', state: 'timeout', text: 'late' }),
    row(5, { type: 'approval', state: 'waiting', text: 'c' })];
  assert.deepEqual(badges(renderProjectChatFeed(delivery(entries))), ['허용함', '허용함', '시간 초과', '시간 초과', '승인 대기']);
  setLocale('en');
  try { assert.deepEqual(badges(renderProjectChatFeed(delivery(entries))), ['Allowed', 'Allowed', 'Timed out', 'Timed out', 'Waiting for approval']); } finally { setLocale('ko'); }
});
test('rows stored before the state field are read by their message key', () => {
  const old = [{ entry: { type: 'approval', text: 'w', textMsg: { k: 'srvcards.stream.approvalWaiting', a: ['Bash'] } } }, { entry: { type: 'approval', text: 'r', textMsg: { k: 'srvcards.stream.rejected', a: [] } } }];
  assert.deepEqual([...approvalStates(old).values()], ['denied', 'denied']);
});
