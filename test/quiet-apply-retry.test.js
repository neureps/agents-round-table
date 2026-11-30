import test from 'node:test';
import assert from 'node:assert/strict';
import { quietDelegateApply } from '../src/goals/quiet/delegate/apply.js';
import { decisionItems } from '../src/goals/decisions.js';
import { quietLoopKey } from '../src/goals/quiet/loop-key.js';

// 결함 47 후속: 일시 오류가 아닌 적용 실패는 같은 항목을 최대 2번 다시 시도하고, 그래도 실패하면 사유가 결정함 카드에 보인다.
function fixture() {
  const item = { id: 'confirm:r:v1:i1:decision', kind: 'confirm', runId: 'r', criterionId: 'decision', options: [{ id: 'approve' }] };
  const store = { data: { projects: { p: { id: 'p', quietMode: { enabled: true, policyRevision: 1, startedAt: 1, endedAt: null, state: 'running', idleReason: null, generation: 1 }, quietLoop: { itemKey: quietLoopKey(item), generation: 1, itemId: item.id } } }, runs: { r: { id: 'r', status: 'awaiting_user', goal: 'g', version: 1 } } },
    get(kind, key) { return this.data[kind][key]; }, put(kind, row) { this.data[kind][row.id] = row; }, event() {} };
  const records = [], handled = [];
  const self = Object.assign(Object.create(quietDelegateApply), { store, now: () => 1000, quietLoopApplying: new Set(), records, quietBusySince: new Map(),
    answerDecision: async () => { throw new Error('검증 파일을 다시 확인하세요.'); },
    recordQuietDecision: (projectId, entry) => records.push(entry), quietNoteFailure: () => ({}), quietLoopMarkRun() {}, clearQuietBusy() {} });
  const ctx = { projectId: 'p', item, generation: 1, evidence: [], live: () => true };
  const apply = () => self.quietLoopApply(ctx, { choice: 'approve', rationale: 'r' }, [], { goalTitle: 'g', kind: 'confirm', done: () => handled.push(true), options: [{ id: 'approve', label: '승인' }] });
  return { store, records, handled, apply, item };
}
test('a non-transient apply failure is retried twice (1 min apart), then recorded on the run and shown on the card', async () => {
  const f = fixture();
  await f.apply();assert.equal(f.handled.length, 0, 'first failure: retry later');assert.equal(f.store.get('projects', 'p').quietLoop.applyFails, 1);assert.equal(f.store.get('projects', 'p').quietLoop.nextAt, 1000 + 60_000);
  await f.apply();assert.equal(f.handled.length, 0, 'second failure: retry later');assert.equal(f.records.length, 0);
  await f.apply();assert.equal(f.handled.length, 1, 'third failure: give up');assert.equal(f.records.length, 1);
  const run = f.store.get('runs', 'r');assert.match(run.quietApplyFailed.message, /검증 파일/);
  const items = decisionItems({ runs: [{ ...run, goal: 'g', criteria: [{ id: 'decision', type: 'manual', status: 'pending', label: '결과 보고 결정', evidence: [] }], iteration: 1, startedAt: 1, messages: 0, createdAt: 1 }], deliveries: [], sessions: [], elapsed: () => 0 });
  const card = (items.items || items).find(i => i.kind === 'confirm');
  assert.ok(card, 'the confirm card exists');assert.match(card.detail, /^대신 결정 적용 실패: 검증 파일/);assert.equal(card.applyFailed, true);
});
