import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, realpath } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { Store } from '../src/core/store.js';
import { Engine } from '../src/engine.js';
import { CliAdapters } from '../src/agents/adapters.js';
import { prepareHandoff } from '../src/goals/lifecycle/handoff.js';
import { hash } from '../src/core/util.js';

// 결함 130: 앱의 인계 틀(문장·언어)이 바뀌어도 저장해 둔 인계 문서 때문에 다음 목표가 멈추지 않는다. 저장 뒤 문서를 고치면 멈춘다.
async function world(t, language) {
  const adapters = new CliAdapters();
  const store = new Store(), engine = new Engine(store, { adapters });
  adapters.deliver = async () => ({ status: 'succeeded', result: 'ok' });
  t.after(async () => { await engine.shutdown(); store.close(); });
  const cwd = await realpath(await mkdtemp(path.join(os.tmpdir(), 'rt-handoff-')));
  const project = engine.createProject({ name: 'p', currentLocale: language });
  const session = await engine.createSession({ provider: 'claude', cwd, mode: 'workspace-write', name: 'w', role: 'actor' });
  const run = await engine.createRun({ projectId: project.id, sessionId: session.id, workMode: 'general', goal: 'Add a CLI', description: 'd', completion: 'confirm' });
  const prepare = (extra = {}) => prepareHandoff(engine, store.get('runs', run.id), session, { id: 'd1', kind: 'work' }, { force: true, ...extra });
  return { store, engine, project, run, session, prepare };
}
for (const language of ['en', 'ko']) {
  test(`${language}: a handoff saved with an older template does not stop the next send; the old document stays`, async t => {
    const w = await world(t, language);
    const first = w.prepare(), saved = w.store.get('meta', first.manifest.docId);
    const older = saved.body.replace('"boundary":"', '"boundary":"(older wording) ');
    assert.notEqual(older, saved.body);
    w.store.put('meta', { ...saved, body: older, bodyHash: hash(older) });      // 옛 틀로 온전히 저장된 문서
    const second = w.prepare();
    assert.notEqual(second.manifest.docId, first.manifest.docId);
    assert.equal(w.store.get('meta', first.manifest.docId).body, older, 'kept as saved');
    assert.equal(w.store.get('meta', second.manifest.docId).bodyHash, second.manifest.bodyHash);
    assert.equal(w.prepare().manifest.docId, second.manifest.docId, 'the new document is reused');
  });
  test(`${language}: a document changed after it was saved still stops, with its own code`, async t => {
    const w = await world(t, language);
    const first = w.prepare(), saved = w.store.get('meta', first.manifest.docId);
    w.store.put('meta', { ...saved, body: `${saved.body} edited` });
    assert.throws(() => w.prepare(), error => error.handoffCode === 'HANDOFF_DOCUMENT_CHANGED');
  });
}
test('switching the project language between sends makes a new document instead of stopping', async t => {
  const w = await world(t, 'ko');
  const korean = w.prepare();
  w.engine.setProjectLanguage(w.project.id, { language: 'en' });
  const english = w.prepare();
  assert.notEqual(english.manifest.docId, korean.manifest.docId);
  assert.match(english.text, /Required project handoff/);
});
