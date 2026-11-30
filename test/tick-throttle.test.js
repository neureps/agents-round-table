import test from 'node:test';
import assert from 'node:assert/strict';
import { Store } from '../src/core/store.js';
import { Engine } from '../src/engine.js';

// 결함 31: 결정함 전체를 계산하는 자동 진행·방해금지 tick은 운영(quietTickMinMs)에서 최소 간격을 두고, 시험(기본 0)에서는 매 tick 돈다.
test('the decision-heavy ticks run at most once per quietTickMinMs; with 0 they run every tick', async t => {
  const counts = async minMs => {
    const store = new Store(), engine = new Engine(store, { quietTickMinMs: minMs });
    t.after(async () => { await engine.shutdown(); store.close(); });
    let n = 0;engine.autopilotTick = () => { n++; };engine.quietLoopTick = () => {};engine.quietGuardTick = () => {};
    for (let i = 0; i < 5; i++) await engine.tick();
    return n;
  };
  assert.equal(await counts(0), 5, 'tests and the default run every tick');
  assert.equal(await counts(60000), 1, 'with a minimum gap the five quick ticks run the heavy part once');
});
