import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { ApprovalQueue, TOOL_METHOD } from '../src/agents/approvals.js';
import { httpPost, waitingFetch } from '../src/agents/mcp-approval.js';
import { decisionItems } from '../src/goals/decisions.js';
import { homeCards } from '../public/views/work-summary.js';

const ask = queue => queue.request({ runId: 'r1', deliveryId: 'd1', sessionId: 's1', method: TOOL_METHOD, params: { tool: 'Bash', command: 'node --test', cwd: '/w/app', always: false } });
const run = { id: 'r1', projectId: 'p1', status: 'waiting_result', title: '통계 CLI', goal: '통계 CLI', criteria: [], version: 1, createdAt: 1, sessionId: 's1' };
const collect = (queue, runs = [run]) => decisionItems({ runs, deliveries: [], sessions: [], elapsed: () => 0, approvals: queue.list(), expiredApprovals: queue.expiredList(), now: Date.now() }).items;

// 결함 88: 승인 서버는 사람이 답할 때까지 기다리고(전역 fetch는 5분에 끊는다), 요청은 홈 맨 위에 보이며, 답이 없어 거절한 것은 카드로 남는다.
test('the approval server waits on node:http by default and passes the answer through', async t => {
  const server = http.createServer((req, res) => { let body = ''; req.on('data', c => { body += c; }); req.on('end', () => setTimeout(() => res.end(JSON.stringify({ behavior: 'allow', got: JSON.parse(body).tool_name })), 50)); });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));t.after(() => server.close());
  assert.equal(httpPost.toString().includes('fetchImpl = waitingFetch'), true);
  assert.deepEqual(await httpPost({ url: `http://127.0.0.1:${server.address().port}/x`, token: 't' })({ tool_name: 'Bash' }), { behavior: 'allow', got: 'Bash' });
  await assert.rejects(waitingFetch(`http://127.0.0.1:${server.address().port}/x`, { method: 'POST', headers: {}, body: '{"tool_name":"x"}', signal: AbortSignal.timeout(5) }));
});
test('an open approval is the first thing on the home to-do list', () => {
  const queue = new ApprovalQueue();const pending = ask(queue);
  const items = collect(queue), card = items.find(i => i.kind === 'approval');
  assert.ok(card.notify && card.here && card.options.some(o => o.id === 'accept'));
  const other = { id: 'x', kind: 'blocked', projectId: 'p1', summary: '막힘', options: [{ id: 'retry' }], here: true };
  const home = homeCards({ projects: [{ id: 'p1', name: 'P' }], runs: [run], sessions: [], deliveries: [], decisions: [other, card] });
  assert.equal(home.todo[0].id, `decision:${card.id}`);
  queue.answer(pending.id, 'accept');
  assert.equal(queue.expiredList().length, 0, 'an answered request leaves no notice');
});
test('a request nobody answered stays as a card until acknowledged', async () => {
  for (const how of ['timeout', 'gone']) {
    const queue = new ApprovalQueue({ timeoutMs: how === 'timeout' ? 5 : 60000 });const pending = ask(queue);
    if (how === 'gone') queue.giveUp(pending.id); else await new Promise(resolve => setTimeout(resolve, 20));
    assert.equal(await pending.answer, 'decline');
    const card = collect(queue).find(i => i.kind === 'approvalexpired');
    assert.match(card.summary, /^응답이 없어 거절했습니다: node --test/);
    assert.match(card.detail, /다시 시도/);
    assert.equal(collect(queue, [{ ...run, status: 'completed' }]).some(i => i.kind === 'approvalexpired'), false);
    queue.dismissExpired(card.approvalId);
    assert.equal(collect(queue).some(i => i.kind === 'approvalexpired'), false);
    assert.throws(() => queue.dismissExpired(card.approvalId), /이미 처리/);
    queue.giveUp(pending.id);
  }
});

test('the work request tells an agent whose commands are asked about to try them (quiet mode off)', async () => {
  const { prompts } = await import('../src/goals/prompts.js').then(m => ({ prompts: Object.values(m).find(v => v && typeof v.prompt === 'function') }));
  const body = ({ quiet = false, ask = true, supported = true, criteria = [{ id: 'task', type: 'actor', label: 'x', evidence: [] }] } = {}) => {
    const engine = { ...prompts, store: { get: () => ({ quietMode: { enabled: quiet, policyRevision: 1, startedAt: 1, endedAt: null, state: 'running', idleReason: null, generation: 1 }, autonomyPolicy: { shell: { workFolder: true } } }), peek: () => null, where: () => [], all: () => [] },
      session: () => ({ id: 's1', mode: 'workspace-write', interface: 'cli' }), workSession: () => 's1', specFor: () => '', accessNotice: () => '', approvalsSupported: () => supported };
    return engine.prompt({ ...run, askApprovals: ask, cwd: '/w', iteration: 1, criteria }, 'work');
  };
  assert.match(body(), /직접 시도하세요.*승인 카드/);
  assert.doesNotMatch(body(), /승인 필요한 작업은 거절|감독기가 별도로 실행/);
  assert.doesNotMatch(body({ quiet: true }), /직접 시도하세요/);
  assert.match(body({ ask: false }), /그 밖에 승인이 필요한 작업은 거절됩니다/);
  assert.doesNotMatch(body({ supported: false }), /직접 시도하세요/);
  assert.match(body({ criteria: [{ id: 'c', type: 'command', label: 'x', command: 'npm', evidence: [] }] }), /검증 명령은 감독기가 별도로 실행/);
});
