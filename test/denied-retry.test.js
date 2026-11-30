import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, realpath } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { Store } from '../src/core/store.js';
import { Engine } from '../src/engine.js';
import { CliAdapters } from '../src/agents/adapters.js';
import { splitDecisions } from '../src/goals/autonomy-policy.js';
import { m } from '../public/i18n/index.js';

// 첫 사용자(방해금지 끔)에서 명령 하나가 거절되면 「다시 시도」가 409로 끝나 목표가 멈춘 채였다.
async function world(t, language = 'ko', { declined = false } = {}) {
  const adapters = new CliAdapters(), sent = [];
  const store = new Store(), engine = new Engine(store, { adapters });
  adapters.deliver = async (_session, delivery) => { sent.push(delivery);if (declined && sent.length === 1) store.put('deliveries', { ...store.get('deliveries', delivery.id), approvalDeclined: true });return sent.length === 1
    ? { status: 'refused', result: 'partial', reason: String(m('srvagents.deliver.toolDenied')), reasonMsg: m('srvagents.deliver.toolDenied'), denials: [{ tool: 'Bash', target: 'node --test; echo "exit=$?"' }] }
    : { status: 'succeeded', result: 'done' }; };
  t.after(async () => { await engine.shutdown(); store.close(); });
  const cwd = await realpath(await mkdtemp(path.join(os.tmpdir(), 'rt-denied-')));
  const project = engine.createProject({ name: 'p', currentLocale: language });
  const session = await engine.createSession({ provider: 'claude', cwd, mode: 'workspace-write', name: 'worker', role: 'actor' });
  const run = await engine.createRun({ projectId: project.id, sessionId: session.id, decisionFlow: false, goal: 'Small local task', criteria: [{ label: 'proof', type: 'file', path: 'proof.txt' }] });
  const go = async () => { await engine.tick();await Promise.all([...engine.running.values()].map(j => j.promise)); };
  engine.change(run.id, 'resume');
  await go();
  return { engine, store, session, run: () => engine.run(run.id), sent, go };
}

for (const language of ['ko', 'en']) {
  test(`${language}: a denied command names itself, and a person's retry releases the agent and tells it how to run commands`, async t => {
    const w = await world(t, language);
    assert.equal(w.run().status, 'blocked');
    assert.equal(w.engine.session(w.session.id).state, 'approval_required');
    assert.match(w.run().reason, /「node --test; echo "exit=\$\?"」/);
    const first = w.sent[0].body;
    assert.doesNotMatch(first, /\[다시 시도\]|\[Retry\]/, 'the first request is unchanged');
    assert.throws(() => w.engine.change(w.run().id, 'resume'), /승인 필요/, 'a resume that is not a person keeps it blocked and says what to do');
    const item = w.engine.decisions().items.find(i => i.kind === 'blocked');
    await w.engine.answerDecision({ id: item.id, option: 'retry' });
    await w.go();
    assert.equal(w.sent.length, 2);
    assert.match(w.sent[1].body, language === 'en' ? /\n\n\[Retry\] The previous command was denied: "node --test; echo/ : /\n\n\[다시 시도\] 직전 명령이 거절됐습니다: 「node --test; echo/);
    assert.ok(w.store.all('sessions').length && w.run().retryCommand === undefined);
  });
}

test('a retry does not release the agent while a request of it is still open', async t => {
  const w = await world(t);
  w.store.put('deliveries', { id: 'open', sessionId: w.session.id, status: 'uncertain', kind: 'user_chat' });
  assert.throws(() => w.engine.change(w.run().id, 'resume', { human: true }), /승인 필요/);
  assert.equal(w.engine.session(w.session.id).state, 'approval_required');
});

test('a command the person denied is not described as blocked by Roundtable', async t => {
  const w = await world(t, 'en', { declined: true });
  assert.match(w.run().reason, /직접 거절했거나/);
  assert.equal(w.run().deniedCommand, undefined);
  w.engine.change(w.run().id, 'resume', { human: true });
  await w.go();
  assert.doesNotMatch(w.sent[1].body, /\[Retry\]/);
});

// 결정 범위 분류는 언어와 무관해야 한다: 같은 뜻의 ko/en 항목이 같은 칸으로 간다.
test('the same decision sentences land in the same list in Korean and English', () => {
  const pairs = [
    ['파일 이름은 총괄이 정해도 됩니다', 'The Coordinator may decide the file names', 'leadMayDecide'],
    ['묻지 않고 정함: 소문자로 바꾼다', 'Default slug rules, decided without asking: lowercase the title', 'leadMayDecide'],
    ['폴더 구조는 총괄에게 맡김', 'The folder layout is left to the Coordinator', 'leadMayDecide'],
    ['의존성을 더하기 전에 물어보세요', 'Ask me before adding a dependency', 'mustAsk'],
    ['삭제는 사용자 승인 후에', 'Delete only after the user approves', 'mustAsk'],
    ['묻지 않고 지우지 마세요. 반드시 확인', 'Never decide to delete files without asking', 'mustAsk'],
    ['배포 대상', 'The deployment target', 'mustAsk'],
    ['총괄이 정하지 않는 것: 공개 API', 'The Coordinator may not decide the public API', 'mustAsk'],
    ['이름은 총괄이 정하되 공개 API는 제외', 'The Coordinator may decide names except the public API', 'mustAsk'],
    ['시험이 통과할 때만 총괄이 결정', 'The Coordinator may decide only after the tests pass', 'mustAsk'],
    ['총괄이 정해서는 안 됨: 배포', 'The Coordinator cannot decide the deployment', 'mustAsk'],
  ];
  for (const [ko, en, list] of pairs) for (const text of [ko, en]) {
    const out = splitDecisions(text);
    assert.deepEqual([out.leadMayDecide.length, out.mustAsk.length], list === 'mustAsk' ? [0, 1] : [1, 0], text);
  }
});

// 배포 전 리뷰(2026-11-30): 한 줄에 뜻이 섞이면 「꼭 물어볼 것」이 「총괄이 정해도 되는 것」으로 들어갔다. 사용자가 적은 정지 조건은 위임으로 바뀌면 안 된다.
test('a line that mixes delegating and asking is classified sentence by sentence, and anything unclear is asked', () => {
  const cases = [
    ['Naming is up to the Coordinator; deployment needs my go-ahead', ['Naming is up to the Coordinator'], ['deployment needs my go-ahead']],
    ['Naming is up to the Coordinator. Paid services need my OK first.', ['Naming is up to the Coordinator.'], ['Paid services need my OK first.']],
    ['The Coordinator may decide names, but I decide deployment', [], ['The Coordinator may decide names, but I decide deployment']],
    ['Naming is up to the Coordinator. Tell me before deleting anything', ['Naming is up to the Coordinator.'], ['Tell me before deleting anything']],
    ['파일 이름은 총괄이 정해도 됩니다; 삭제 전에 나에게 말해 줘', ['파일 이름은 총괄이 정해도 됩니다'], ['삭제 전에 나에게 말해 줘']],
    ['색은 알아서 해. 배포는 내가 정할게.', ['색은 알아서 해.'], ['배포는 내가 정할게.']],
    ['폴더 구조는 총괄에게 맡김. 결제는 먼저 알려 줘', ['폴더 구조는 총괄에게 맡김.'], ['결제는 먼저 알려 줘']],
    ['총괄이 정해도 되는 것: 이름, 색 반드시 물을 것: 배포', ['이름', '색'], ['배포']],
    ['총괄이 정해도 되는 것: 이름, 삭제는 나한테 말하기 반드시 물을 것: 배포', ['이름'], ['삭제는 나한테 말하기', '배포']],
    ['묻지 않고 정함: 소문자로 바꾼다; 앞뒤 공백을 지운다', ['소문자로 바꾼다', '앞뒤 공백을 지운다'], []],
    ['Decided without asking: lowercase the title; deployment needs my approval', ['lowercase the title'], ['deployment needs my approval']],
  ];
  for (const [text, lead, ask] of cases) {
    const out = splitDecisions(text);
    assert.deepEqual([out.leadMayDecide, out.mustAsk], [lead, ask], text);
  }
});
