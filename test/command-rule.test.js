import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, realpath } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { Store } from '../src/core/store.js';
import { Engine } from '../src/engine.js';
import { CliAdapters } from '../src/agents/adapters.js';
import { fakeCodexModels } from './fixtures/fake-codex-models.js';

// 첫 작업 요청부터 「명령은 한 번에 하나씩」을 알린다(거절된 뒤의 다시 시도 안내에만 있던 것). 리뷰 요청에는 없다.
test('work and nudge requests say to run one command at a time, once; review requests do not', async t => {
  const adapters = new CliAdapters();
  adapters.codexModels = fakeCodexModels();
  const store = new Store(), engine = new Engine(store, { adapters });
  adapters.deliver = async () => ({ status: 'succeeded', result: 'ok' });
  t.after(async () => { await engine.shutdown(); store.close(); });
  const cwd = await realpath(await mkdtemp(path.join(os.tmpdir(), 'rt-rule-')));
  const project = engine.createProject({ name: 'p' });
  const session = await engine.createSession({ provider: 'claude', cwd, mode: 'workspace-write', name: 'worker', role: 'actor' });
  const run = await engine.createRun({ projectId: project.id, sessionId: session.id, workMode: 'general', goal: 'g', description: 'd', completion: 'confirm' });
  const line = '\n명령은 한 번에 하나씩 실행하고, $ 확장과 ;·&&·| 로 묶는 것은 쓰지 마세요.\n';
  for (const kind of ['work', 'nudge']) assert.equal(engine.prompt(store.get('runs', run.id), kind).split(line).length, 2, kind);
  assert.equal(engine.prompt(store.get('runs', run.id), 'review').includes('명령은 한 번에 하나씩'), false);
});
