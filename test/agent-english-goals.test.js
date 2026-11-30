import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, realpath } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { Store } from '../src/core/store.js';
import { Engine } from '../src/engine.js';
import { CliAdapters } from '../src/agents/adapters.js';
import { fakeCodexModels } from './fixtures/fake-codex-models.js';
import { stampSentAt } from '../src/agents/adapters.js';
import { withReplyLanguage } from '../src/core/reply-language.js';
import { specBlock } from '../src/goals/spec-block.js';
import { attachmentBlocks } from '../src/goals/attachments.js';
import { prepareHandoff } from '../src/goals/lifecycle/handoff.js';

// 영어 프로젝트의 목표 지시문(작업·리마인드·리뷰·결정·정체 복구)에는 한글이 없다. 한국어 프로젝트는 한국어다.
const hangul = text => String(text).split('\n').filter(line => /[가-힣]/.test(line)).map(line => line.slice(0, 160));
async function world(t, language) {
  const adapters = new CliAdapters();
  adapters.codexModels = fakeCodexModels();
  const store = new Store(), engine = new Engine(store, { adapters });
  adapters.deliver = async () => ({ status: 'succeeded', result: 'Conclusion: ok\nStatus: Done' });
  t.after(async () => { await engine.shutdown(); store.close(); });
  const cwd = await realpath(await mkdtemp(path.join(os.tmpdir(), 'rt-goal-en-')));
  const project = engine.createProject({ name: 'p', currentLocale: language });
  const session = await engine.createSession({ provider: 'claude', cwd, mode: 'workspace-write', name: 'worker', role: 'actor' });
  const reviewer = await engine.createSession({ provider: 'claude', cwd, mode: 'read-only', name: 'review', role: 'reviewer' });
  const run = await engine.createRun({ projectId: project.id, sessionId: session.id, reviewerId: reviewer.id, goal: 'Add a CLI', description: 'Add it', criteria: [{ id: 'task', type: 'actor', label: 'Report the result' }, { id: 'rev', type: 'reviewer', label: 'Review passes' }, { id: 'ok', type: 'manual', label: 'You confirm' }] });
  return { engine, store, project, run, cwd, session };
}
const variants = run => [
  run,
  { ...run, iteration: 2, reviewFeedback: 'please fix', askApprovals: true },
  { ...run, delegateDecisions: true, noProgressReview: { stage: 'decision', reviewStatus: 'succeeded' } },
  { ...run, delegateDecisions: false, noProgressReview: { stage: 'decision' }, boundedFixState: { usedVersion: 1 } },
  { ...run, delegateDecisions: true }
];
for (const quiet of [false, true]) {
  test(`English goal requests read in English${quiet ? ' in Quiet Mode' : ''}`, async t => {
    const w = await world(t, 'en');
    if (quiet) w.store.update('projects', w.project.id, p => { p.quietMode = { enabled: true, state: 'running', policyRevision: 1, generation: 1, startedAt: w.engine.now() }; });
    const found = [];
    for (const [i, run] of variants(w.store.get('runs', w.run.id)).entries()) for (const kind of ['work', 'nudge', 'review', 'decision']) {
      const delivery = withReplyLanguage(w.store, { runId: run.id, body: w.engine.prompt(structuredClone(run), kind) });
      for (const line of hangul(stampSentAt(delivery, w.engine.now()).body)) found.push(`${i} ${kind}: ${line}`);
    }
    assert.deepEqual([...new Set(found)], []);
  });
}
test('Korean goal requests stay Korean', async t => {
  const w = await world(t, 'ko');
  for (const kind of ['work', 'review', 'decision']) assert.match(w.engine.prompt(w.store.get('runs', w.run.id), kind), /목표/);
});
test('specification, attachment and handoff blocks read in English for English projects', async t => {
  const w = await world(t, 'en');
  const project = { ...w.store.get('projects', w.project.id), intake: { status: 'confirmed', revision: 1, spec: { outcome: 'A CLI', done: 'Tests pass' }, sources: { outcome: { kind: 'requirement' }, done: { kind: 'proposal', confirmed: true } } } };
  assert.deepEqual(hangul(specBlock(project, 'work')), []);
  assert.deepEqual(hangul(attachmentBlocks([{ n: 1, name: 'notes.md', text: 'x'.repeat(40000), host: 'example.test' }], { project }).text), []);
  const handoff = prepareHandoff(w.engine, w.store.get('runs', w.run.id), w.session, { id: 'd', kind: 'work' }, { force: true });
  assert.deepEqual(hangul(handoff.text), []);
});
