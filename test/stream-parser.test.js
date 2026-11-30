import test from 'node:test';
import assert from 'node:assert/strict';
import { createEntryParser, entriesOf } from '../src/agents/providers/stream-entries.js';
import { CliAdapters } from '../src/agents/adapters.js';
import { Store } from '../src/core/store.js';
import { Engine } from '../src/engine.js';
import { id } from '../src/core/util.js';
import { PUBLIC_ACTOR } from '../src/core/actor.js';

const message = content => ({ type: 'message', role: 'assistant', content });
const tool = { type: 'tool_use', tool_name: 'shell', parameters: 'ls' };
const ok = { type: 'result', status: 'success' };
function setup(t) {
  const store = new Store(), engine = new Engine(store), adapters = new CliAdapters();
  t.after(async () => { await engine.shutdown(); store.close(); });
  adapters.authenticate = async () => ({ ok: true });
  const session = { provider: 'gemini', interface: 'cli', transport: 'managed', cwd: '/w', mode: 'read-only', requestedId: id(),
    authMode: 'subscription', nativeId: null };
  return { store, engine, adapters, session };
}
function runner(session, events, response = {}, after = () => {}) {
  return async (_command, _args, options) => {
    options.onLine(JSON.stringify({ type: 'init', session_id: session.requestedId }));
    for (const event of events) options.onLine(JSON.stringify(event));
    after(options);
    return { spawned: true, code: 0, stdout: '', stderr: '', ...response };
  };
}

test('Gemini buffers whitespace and text until a boundary, emits before tools, and finishes exactly once', () => {
  const p = createEntryParser('gemini');
  for (const piece of ['hello', ' ', 'world', '\n']) assert.deepEqual(p.push(message(piece)), []);
  assert.deepEqual(p.push(tool), [{ type: 'text', text: 'hello world\n' }, { type: 'tool', tool: 'shell', target: 'ls' }]);
  assert.deepEqual(p.push({ type: 'tool_result', output: 'done' }), [{ type: 'tool_result', text: 'done' }]);
  p.push(message('last'));
  assert.deepEqual(p.push(ok), [], 'success event alone is not a successful process exit');
  assert.deepEqual(p.finish(true), [{ type: 'text', text: 'last' }]);
  assert.deepEqual(p.finish(true), []);
  assert.deepEqual(p.push(message('late')), []);
});

test('overflow drops the entire block including later pieces and recovers at the next boundary', () => {
  const p = createEntryParser('gemini');
  p.push(message('x'.repeat(65530) + ' sk-'));
  p.push(message('abcdef1234567890'));
  p.push(message('tail'));
  assert.deepEqual(p.push(tool), [{ type: 'tool', tool: 'shell', target: 'ls' }]);
  p.push(message('next safe block'));
  assert.deepEqual(p.finish(true), [{ type: 'text', text: 'next safe block' }]);
});

test('separate parsers cannot mix concurrent deliveries and a discarded buffer cannot reach the next delivery', () => {
  const a = createEntryParser('gemini'), b = createEntryParser('gemini');
  a.push(message('delivery A'));
  b.push(message('delivery B'));
  assert.deepEqual(a.finish(false), []);
  assert.deepEqual(b.finish(true), [{ type: 'text', text: 'delivery B' }]);
  const c = createEntryParser('gemini');
  c.push(message('delivery C'));
  assert.deepEqual(c.finish(true), [{ type: 'text', text: 'delivery C' }]);
});

for (const pieces of [['sk-abcdef', '1234567890'], ['sk-', 'abcdef1234', '567890']])
  test(`CLI stores and publicly exposes only the masked complete secret (${pieces.length} pieces)`, async t => {
    const w = setup(t), delivery = { id: id(), body: 'x', runId: null }, seen = [];
    w.store.put('deliveries', delivery);
    w.adapters.runner = runner(w.session, [...pieces.map(message), tool, { type: 'tool_result', output: 'done' }, message('last'), ok]);
    const result = await w.adapters.deliver(w.session, delivery, { onEvent: event => {
      if (event.kind !== 'stream') return;
      seen.push(event.entry.type);
      w.engine.recordStream(delivery.id, event.entry);
    } });
    assert.equal(result.status, 'succeeded');
    assert.deepEqual(seen, ['text', 'tool', 'tool_result', 'text']);
    const rows = w.store.streamSince(delivery.id);
    assert.equal(rows[0].entry.text, '[redacted]');
    assert.equal(rows.at(-1).entry.text, 'last', 'the final block is flushed once');
    const publicText = JSON.stringify(w.engine.streamView(delivery.id, { actor: PUBLIC_ACTOR }));
    const storedText = JSON.stringify(rows);
    for (const piece of pieces) {
      assert.equal(publicText.includes(piece), false, `no public secret fragment: ${piece}`);
      assert.equal(storedText.includes(piece), false, `no stored secret fragment: ${piece}`);
    }
  });

for (const mode of ['result error', 'error', 'cancelled event', 'aborted signal', 'forced exit', 'missing completion', 'runner rejection'])
  test(`CLI discards the pending Gemini block on ${mode} and keeps only earlier completed blocks`, async t => {
    const w = setup(t), delivery = { id: id(), body: 'x', runId: null }, seen = [], controller = new AbortController();
    const events = [message('completed block'), tool, message('unfinished sk-abcdef')];
    if (mode === 'result error') events.push({ type: 'result', status: 'error' });
    else if (mode === 'error') events.push({ type: 'error', message: 'failed' });
    else if (mode === 'cancelled event') events.push({ type: 'cancelled' });
    else if (mode !== 'missing completion') events.push(ok);
    const response = mode === 'forced exit' ? { code: 137, reason: 'killed' } : {};
    w.adapters.runner = runner(w.session, events, response, () => {
      if (mode === 'aborted signal') controller.abort();
      if (mode === 'runner rejection') throw new Error('runner failed');
    });
    const run = () => w.adapters.deliver(w.session, delivery, { signal: controller.signal,
      onEvent: event => { if (event.kind === 'stream') seen.push(event.entry); } });
    if (mode === 'runner rejection') await assert.rejects(run, /runner failed/);
    else await run();
    assert.deepEqual(seen, [{ type: 'text', text: 'completed block' }, { type: 'tool', tool: 'shell', target: 'ls' }]);
    w.adapters.runner = runner(w.session, [message('next delivery'), ok]);
    const next = [];
    await w.adapters.deliver(w.session, { id: id(), body: 'next' }, {
      onEvent: event => { if (event.kind === 'stream') next.push(event.entry); }
    });
    assert.deepEqual(next, [{ type: 'text', text: 'next delivery' }]);
  });

test('command, file target and tool output retain slack until masking and only then get the display limit', t => {
  const w = setup(t);
  const secret = 'AKIAABCDEFGHIJKLMNOP';
  const samples = [
    ['claude', { type: 'assistant', message: { content: [{ type: 'tool_use', name: 'Bash', input: { command: 'x'.repeat(290) + ' ' + secret } }] } },
      'target', 300],
    ['claude', { type: 'assistant', message: { content: [{ type: 'tool_use', name: 'Read', input: { file_path: 'x'.repeat(190) + '/' + secret } }] } },
      'target', 300],
    ['codex', { type: 'item.started', item: { type: 'command_execution', command: 'x'.repeat(290) + ' ' + secret } }, 'target', 300],
    ['codex', { type: 'item.completed', item: { type: 'file_change', changes: [{ path: 'x'.repeat(190) + '/' + secret }] } }, 'target', 300],
    ['gemini', { type: 'tool_use', tool_name: 'Read', parameters: 'x'.repeat(190) + '/' + secret }, 'target', 300]
  ];
  for (const provider of ['claude', 'codex', 'gemini']) {
    const text = 'x'.repeat(1190) + ' ' + secret;
    const event = provider === 'claude' ? { type: 'user', message: { content: [{ type: 'tool_result', content: text }] } }
      : provider === 'codex' ? { type: 'item.completed', item: { type: 'command_execution', aggregated_output: text } }
        : { type: 'tool_result', output: text };
    samples.push([provider, event, 'text', 1024]);
  }
  for (const [provider, event, key, max] of samples) {
    const [entry] = entriesOf(provider, event);
    assert.ok(entry[key].includes(secret), `${provider} parser preserves the entire secret`);
    const shaped = w.engine.shapeStream(entry);
    assert.equal(shaped[key].includes('AKIA'), false);
    assert.ok(shaped[key].length <= max);
  }
});

test('CLI stream observer failure is contained and does not stop successful delivery', async t => {
  const w = setup(t);
  w.adapters.runner = runner(w.session, [message('first'), tool, message('last'), ok]);
  const result = await w.adapters.deliver(w.session, { id: id(), body: 'x' }, { onEvent: event => {
    if (event.kind === 'stream') throw new Error('observer unavailable');
  } });
  assert.equal(result.status, 'succeeded');
});

test('interleaved CLI deliveries each flush only their own Gemini buffer', async t => {
  const w = setup(t), seen = new Map([['A', []], ['B', []]]);
  let unblock;
  const gate = new Promise(resolve => { unblock = resolve; });
  w.adapters.runner = async (_command, _args, options) => {
    options.onLine(JSON.stringify({ type: 'init', session_id: w.session.requestedId }));
    options.onLine(JSON.stringify(message(options.input + ' first')));
    if (options.input === 'A') await gate;
    else unblock();
    options.onLine(JSON.stringify(message(' last')));
    options.onLine(JSON.stringify(ok));
    return { spawned: true, code: 0, stdout: '', stderr: '' };
  };
  const results = await Promise.all(['A', 'B'].map(key => w.adapters.deliver(w.session, { id: id(), body: key }, {
    sentAt: NaN,      // 이 시험은 입력을 그대로 비교한다(보낸 시각 줄 없이)
    onEvent: event => { if (event.kind === 'stream') seen.get(key).push(event.entry); }
  })));
  assert.ok(results.every(result => result.status === 'succeeded'));
  for (const key of ['A', 'B']) assert.deepEqual(seen.get(key), [{ type: 'text', text: `${key} first last` }]);
});
test('CLI checks the current destination after authentication and before launching the provider', async t => {
  const w=setup(t); let finishAuth;const gate=new Promise(r=>finishAuth=r);let spawned=0;
  w.adapters.authenticate=async()=>{await gate;return {ok:true};};w.adapters.runner=async()=>{spawned++;return {spawned:true,code:0};};
  let valid=true;const pending=w.adapters.deliver(w.session,{id:id(),body:'질문'}, {beforeSend:()=>{if(!valid)throw Error('대상 변경');}});
  valid=false;finishAuth();const result=await pending;assert.equal(result.status,'not_sent');assert.equal(spawned,0);
});
