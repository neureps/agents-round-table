import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, rm, realpath } from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { Store } from '../src/core/store.js';
import { Engine } from '../src/engine.js';
import { CliAdapters } from '../src/agents/adapters.js';

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
// 작업이 도는 중에 서버가 꺼졌다 켜지는 경우(노트북 닫기·터미널 닫기·재시작). killed: 종료 절차 없이 끊긴 DB 사본으로 다시 띄운다.
async function interrupted(t, provider, how) {
  const dir = await realpath(await mkdtemp(path.join(os.tmpdir(), 'rt-cut-'))), work = path.join(dir, 'work'), file = path.join(dir, 's.sqlite');await mkdir(work);
  const sent = [];
  const make = () => {
    const adapters = new CliAdapters();adapters.probes = [{ provider, installed: true, managed: true }];
    adapters.diagnose = async () => ({ provider, canTest: true, checks: ['installed', 'cwd', 'login', 'auth', 'trust'].map(id => ({ id, status: 'ready' })) });
    adapters.deliver = (session, delivery, { signal } = {}) => {
      if (delivery.kind !== 'work') return Promise.resolve({ status: 'succeeded', nativeId: session.nativeId || 'n1', result: 'ok' });
      sent.push(delivery.body);
      return new Promise(resolve => signal?.addEventListener('abort', () => resolve({ status: 'uncertain', reason: '요청이 중단됐습니다.' }), { once: true }));
    };
    return adapters;
  };
  let store = new Store(file), engine = new Engine(store, { adapters: make() });engine.dataDir = path.join(dir, 'data');
  t.after(async () => { await engine.shutdown('abort');store.close();await rm(dir, { recursive: true, force: true }); });
  const spin = async until => { for (let i = 0; i < 100 && !until(); i++) { await engine.tick();await sleep(20); } };
  const session = await engine.createSession({ provider, cwd: work, mode: 'workspace-write', name: 'w' });
  const project = engine.createProject({ name: 'P' });
  const run = await engine.createRun({ sessionId: session.id, projectId: project.id, decisionFlow: false, goal: '작업', criteria: [{ label: '확인', type: 'manual' }] });
  engine.change(run.id, 'resume');await spin(() => sent.length);
  const copy = path.join(dir, 'copy.sqlite');
  if (how === 'killed') store.db.exec(`VACUUM INTO '${copy}'`);
  await engine.shutdown('abort');store.close();
  store = new Store(how === 'killed' ? copy : file);store.recover();
  engine = new Engine(store, { adapters: make() });engine.start({ dataDir: path.join(dir, 'data') });
  for (let i = 0; i < 20; i++) { await engine.tick();await sleep(20); }
  return { engine: () => engine, store: () => store, run, sent, spin };
}

for (const [provider, how] of [['claude', 'signal'], ['claude', 'killed'], ['codex', 'killed']]) {
  test(`98: ${provider} work cut off by a ${how} server stop offers one card that closes the old request and continues, without resending by itself`, async t => {
    const w = await interrupted(t, provider, how);
    assert.equal(w.sent.length, 1, 'nothing is resent by itself');
    assert.equal(w.store().get('runs', w.run.id).status, 'paused');assert.match(w.store().get('runs', w.run.id).reason, /복구 카드/);
    const cards = w.engine().decisions().items.filter(i => !i.info && i.runId === w.run.id);
    assert.deepEqual(cards.map(c => c.kind), ['recovery'], 'one card, not a second one that must be handled first');
    assert.match(cards[0].detail, /어디까지 했는지 알 수 없고/);
    assert.deepEqual(cards[0].options.map(o => [o.id, o.confirm === true]), [['resume', true], ['stop', true]]);
    await w.engine().answerDecision({ id: cards[0].id, option: 'resume' });
    await w.spin(() => w.sent.length > 1);
    assert.equal(w.sent.length, 2, 'sent again only after the click');
    assert.match(w.sent[1], /서버가 꺼져 결과를 받지 못했습니다.*지금 상태를 먼저 확인/);assert.doesNotMatch(w.sent[0], /서버가 꺼져/);
    assert.equal(w.store().all('deliveries').filter(d => d.kind === 'work' && d.status === 'cancelled').length, 1);
  });
}
test('98: the stop choice on that card ends the goal', async t => {
  const w = await interrupted(t, 'claude', 'killed');
  const card = w.engine().decisions().items.find(i => i.kind === 'recovery');
  await w.engine().answerDecision({ id: card.id, option: 'stop' });
  assert.equal(w.store().get('runs', w.run.id).status, 'cancelled');assert.equal(w.sent.length, 1);
});
