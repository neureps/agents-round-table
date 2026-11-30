import test from 'node:test';
import assert from 'node:assert/strict';
import { chatActionRows, startWaiting, failedChatActions, waitingItems } from '../src/goals/waiting-items.js';

const rows = [
  { id: 'a', kind: 'chat-action', projectId: 'p', type: 'start_goal', status: 'waiting', summary: '목표 시작', at: 1 },
  { id: 'b', kind: 'chat-action', projectId: 'p', type: 'request_access', status: 'pending_click', summary: '접근', at: 2 },
  { id: 'c', kind: 'chat-action', projectId: 'p', type: 'fix_goal', status: 'refused', summary: '수정', at: 3 },
  { id: 'd', kind: 'chat-action', projectId: 'p', type: 'fix_goal', status: 'refused', dismissed: true, summary: '버림', at: 4 },
  { id: 'e', kind: 'chat-action', projectId: 'p', type: 'decision', status: 'pending', clicked: true, summary: '결정', at: 5 },
  { id: 'f', kind: 'chat-action', projectId: 'q', type: 'start_goal', status: 'waiting', summary: '다른 프로젝트', at: 6 },
  { id: 'g', kind: 'chat-action', projectId: 'p', type: 'decision', status: 'applied', summary: '끝', at: 7 }
];
const engine = (done = new Set()) => ({ store: { where: (table, field, value) => (table === 'meta' && field === 'kind' ? rows.filter(r => r.kind === value) : []) },
  chatActionAlreadyDone: row => done.has(row.id), chatOpenItems: () => [{ id: 'dec1', title: '결정 1' }] });

test('3 (1): the ledger reads chat actions, failed instructions and open decisions as one list, read-only', () => {
  const e = engine();
  assert.deepEqual(chatActionRows(e, 'p').map(r => r.id), ['a', 'b', 'c', 'd', 'e', 'g']);
  assert.equal(startWaiting(e, 'p'), true);assert.equal(startWaiting(e, 'zzz'), false);
  assert.deepEqual(failedChatActions(e, 'p').map(r => r.id), ['c']);
  assert.deepEqual(failedChatActions(engine(new Set(['c'])), 'p').map(r => r.id), [], 'a later goal that already did it ends the instruction');
  const list = waitingItems(e, 'p');
  assert.deepEqual(list.map(i => [i.id, i.type, i.state]), [['a', 'chat_action', 'waiting'], ['b', 'access', 'open'], ['e', 'chat_action', 'clicked'], ['chatfail:c', 'chat_failed', 'open'], ['dec1', 'decision', 'open']]);
  assert.deepEqual(list.find(i => i.id === 'b').surfaces, ['chat']);assert.deepEqual(list.find(i => i.id === 'dec1').surfaces, ['inbox', 'chat']);
});
