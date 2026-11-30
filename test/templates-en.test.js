import test from 'node:test';
import assert from 'node:assert/strict';
import { access, mkdtemp, readFile, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { Store } from '../src/core/store.js';
import { Engine } from '../src/engine.js';
import { id } from '../src/core/util.js';
import { FORBIDDEN } from '../public/i18n/en/glossary.js';

// docs/templates의 영어판. 프로그램은 템플릿의 제목을 읽지 않고 자료(첨부)로 그대로 넘긴다: 두 언어는 같은 모양이어야 하고 같은 길로 첨부된다.
const NAMES = ['BACKLOG_TEMPLATE', 'README', 'SHORT_EXAMPLE'];
const at = name => new URL(`../docs/templates/${name}`, import.meta.url);
const shape = text => text.split('\n').map(line => /^(#{1,6} |- |\d+\. |> )/.exec(line)?.[0] ?? (line.trim() ? 'text' : ''));

test('each template has an English version with the same shape, no Korean, the fixed terms and links to English files', async () => {
  for (const name of NAMES) {
    const korean = await readFile(at(`${name}.md`), 'utf8'), english = await readFile(at(`${name}.en.md`), 'utf8');
    assert.deepEqual(shape(english), shape(korean), name);
    assert.doesNotMatch(english, /[ᄀ-ᇿ㄰-㆏가-힣]/, name);
    // 백로그 양식의 「hashes」는 적어야 할 값의 이름이라 화면 문구의 쉬운 말 규칙에서 뺀다.
    for (const [word, instead] of FORBIDDEN) if (!word.test('hashes')) assert.doesNotMatch(english, word, `${name}: use ${instead}`);
    for (const [, link] of english.matchAll(/\]\(([^)]+)\)/g)) {
      assert.match(link, /\.en\.md$/, `${name}: ${link}`);
      await access(at(link));
    }
  }
});

test('the English backlog template is attached to a new intake as it is, like the Korean one', async t => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'rt-templates-')), store = new Store(), engine = new Engine(store);
  engine.dataDir = root;
  t.after(async () => { await engine.shutdown(); store.close(); await rm(root, { recursive: true, force: true }); });
  for (const name of ['BACKLOG_TEMPLATE.md', 'BACKLOG_TEMPLATE.en.md']) {
    const text = await readFile(at(name), 'utf8'), uploadId = id();
    const project = engine.startIntakeSetup({ uploads: [{ id: uploadId, name }] });
    await engine.addAttachment(project.id, { uploadId, name, text });
    const saved = store.get('projects', project.id).intake;
    assert.equal(saved.status, 'setup', name);
    assert.deepEqual(saved.attachments.map(a => a.name), [name]);
  }
});
