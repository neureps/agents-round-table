import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, realpath } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { Store } from '../src/core/store.js';
import { Engine } from '../src/engine.js';
import { CliAdapters } from '../src/agents/adapters.js';
import { fakeCodexModels } from './fixtures/fake-codex-models.js';
import { localizeResponse } from '../public/shared/localize.js';
import { setLocale } from '../public/i18n/index.js';

// 결함 124: 영어 프로젝트의 접근 요청 카드(제목·요약·본문·체크 목록·단추)에 한글이 남지 않는다. 한국어 글자는 그대로다.
const korean = (value, at, out) => {
  if (Array.isArray(value)) value.forEach((v, i) => korean(v, `${at}[${i}]`, out));
  else if (value && typeof value === 'object') { for (const [k, v] of Object.entries(value)) if (!/(Ko|Msg|Msgs)$/.test(k)) korean(v, `${at}.${k}`, out); }
  else if (typeof value === 'string' && /[가-힣]/.test(value)) out.push(`${at}: ${value.slice(0, 200)}`);
  return out;
};
for (const provider of ['claude', 'codex']) {
  test(`English ${provider} project: every access request card reads in English`, async t => {
    const adapters = new CliAdapters();
    adapters.codexModels = fakeCodexModels();
    const store = new Store(), engine = new Engine(store, { adapters });
    adapters.deliver = async () => ({ status: 'succeeded', result: 'Conclusion: ok\nStatus: Done' });
    t.after(async () => { await engine.shutdown(); store.close(); });
    const cwd = await realpath(await mkdtemp(path.join(os.tmpdir(), 'rt-card-')));
    const project = engine.createProject({ name: 'p', currentLocale: 'en' });
    const session = await engine.createSession({ provider, cwd, mode: 'workspace-write', name: 'worker', role: 'actor' });
    const run = await engine.createRun({ projectId: project.id, sessionId: session.id, workMode: 'general', goal: 'Add a CLI', description: 'Add it', completion: 'confirm' });
    const sets = {
      shell: [{ kind: 'shell', value: 'workFolder' }],
      all: [{ kind: 'shell', value: 'workFolder' }, { kind: 'shell', value: 'localServer' }, { kind: 'readFolder', value: cwd }, { kind: 'writeFolder', value: `${cwd}/out` }, { kind: 'network', value: 'package install' },
        { kind: 'allowedCommand', value: '/usr/bin/git push origin main' }, { kind: 'allowedCommand', value: '/usr/local/bin/node --test' }, { kind: 'allowedCommand', value: 'node -e 1; echo' }, { kind: 'modelCopy', value: 'tiny-model' }],
      manual: [{ kind: 'allowedCommand', value: '/bin/rm -rf build' }]
    };
    for (const [name, needs] of Object.entries(sets)) {
      store.update('runs', run.id, r => { r.status = 'blocked'; });
      const row = engine.recordAccessGap(project.id, store.get('runs', run.id), `t-${name}`, needs);
      const items = engine.quietNeedItems(store.get('projects', project.id)).filter(i => i.quietRecordId === `t-${name}`);
      const korea = JSON.parse(JSON.stringify(items));
      setLocale('en');
      let english; try { english = localizeResponse(structuredClone(korea)); } finally { setLocale('ko'); }
      assert.deepEqual(korean(english, name, []), []);
      for (const item of korea) assert.match(item.detail, /[가-힣]/, 'the stored Korean card is unchanged');
      store.put('meta', { ...store.get('meta', row.id), resolvedAt: engine.now() });
    }
  });
}
