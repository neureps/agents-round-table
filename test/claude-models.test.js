import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, writeFile, utimes, symlink } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { ClaudeModels, scanClaudeIds, claudeModelList, FIXED_IDS } from '../src/agents/claude-models.js';
import { modelStatus } from '../public/views/render-model-hint.js';

const fake = async (text, { pad = 0 } = {}) => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'rt-cm-')), file = path.join(dir, 'claude.exe');
  await writeFile(file, Buffer.concat([Buffer.alloc(pad, 1), Buffer.from(text, 'latin1')]));return { dir, file };
};
const runner = version => async () => ({ code: 0, stdout: `${version} (Claude Code)\n` });

test('scan: highest plain id per family, dated / suffixed / older generations are ignored, an id split across a chunk boundary is found', async () => {
  const { file } = await fake('x claude-opus-4-8 y claude-opus-5 claude-opus-5-5 claude-opus-4-5-20251101 claude-opus-9-9-fast claude-fable-5-1 claude-fable-5-2\0claude-haiku-4-5-20251001 claude-sonnet-5-6.beta');
  assert.deepEqual(await scanClaudeIds(file), { opus: 'claude-opus-5-5', fable: 'claude-fable-5-2' });
  const split = await fake('claude-sonnet-6-1 ', { pad: 100 - 7 });
  assert.deepEqual(await scanClaudeIds(split.file, { chunk: 100, overlap: 64 }), { sonnet: 'claude-sonnet-6-1' });
});

test('refresh: a newer CLI id replaces the fixed one, a lower one is ignored, the cache key (version, size, mtime) avoids a second read, and a change re-reads', async () => {
  const { file, dir } = await fake('claude-opus-5-7 claude-sonnet-5-1 claude-fable-5-3 claude-haiku-5-5');
  let reads = 0, version = '2.1.331';
  const m = new ClaudeModels({ runner: async (...a) => runner(version)(...a), find: async () => file, scan: async f => { reads++;return scanClaudeIds(f); }, recheckMs: 0 });
  assert.equal(m.snapshot().status, 'fixed', 'before any read: the fixed list');assert.equal(m.snapshot().failed, false);
  const first = await m.refresh();
  assert.deepEqual(first.ids, { fable: 'claude-fable-5-3', opus: 'claude-opus-5-7', sonnet: FIXED_IDS.sonnet, haiku: 'claude-haiku-5-5' });assert.equal(first.status, 'cli');assert.equal(first.version, '2.1.331');
  await m.refresh();assert.equal(reads, 1, 'same key, no second read');
  version = '2.1.332';await m.refresh();assert.equal(reads, 2, 'version change');
  await writeFile(file, 'claude-opus-6-0');await m.refresh();assert.equal(reads, 3, 'size/mtime change');assert.equal(m.snapshot().ids.opus, 'claude-opus-6-0');
  const link = path.join(dir, 'link');await symlink(file, link);
  const viaLink = new ClaudeModels({ runner: runner('1'), find: async () => link, scan: async f => { assert.equal(f, file.replace(/^\/private/, ''), 'the real path'); return {}; }, recheckMs: 0 });
  await viaLink.refresh().catch(() => {});
});

test('refresh failures fall back to the fixed list with the failed flag: no executable, unreadable file, zero ids; the request path never reads', async () => {
  const none = new ClaudeModels({ runner: runner('1'), find: async () => null, recheckMs: 0 });
  assert.equal((await none.refresh()).failed, true);assert.deepEqual(none.snapshot().ids, FIXED_IDS);
  const missing = new ClaudeModels({ runner: runner('1'), find: async () => '/nonexistent/claude', recheckMs: 0 });
  const r = await missing.refresh();assert.equal(r.failed, true);assert.equal(r.status, 'fixed');
  const empty = await fake('nothing here'), zero = new ClaudeModels({ runner: runner('1'), find: async () => empty.file, recheckMs: 0 });
  assert.equal((await zero.refresh()).failed, true);
  let scanned = 0;const lazy = new ClaudeModels({ runner: runner('1'), find: async () => empty.file, scan: async () => { scanned++;return {}; } });
  lazy.snapshot();lazy.snapshot();assert.equal(scanned, 0, 'snapshot never reads');
});

test('list and screen line: exact ids as people-readable names (no aliases in the list), the origin label, the failure notice, and the recently confirmed alias targets as names', () => {
  const ok = claudeModelList({ status: 'cli', source: 'cli', version: '2.1.331', checkedAt: '2026-11-22', failed: false, ids: { ...FIXED_IDS, opus: 'claude-opus-5-7' } }, { opus: 'claude-opus-5-7' });
  assert.deepEqual(ok.models.map(x => x.id), ['claude-fable-5-2', 'claude-opus-5-7', 'claude-sonnet-5-5', 'claude-haiku-5-5']);
  assert.deepEqual(ok.models.map(x => x.label), ['Fable 5.2', 'Opus 5.7', 'Sonnet 5.5', 'Haiku 5.5']);assert.equal(ok.origin, 'Claude CLI 목록 확인 · 2.1.331 · 2026-11-22');
  const line = modelStatus('claude', ok, 'claude-opus-5-7', 'high');assert.match(line, /Claude CLI 목록 확인 · 2\.1\.331 · 2026-11-22/);assert.match(line, /별칭은 최신 모델을 씁니다/);assert.match(line, /Opus \(최신\) → Opus 5\.7/);assert.doesNotMatch(line, /읽지 못해|claude-opus/);
  const fixed = claudeModelList({ status: 'fixed', source: 'fixed', version: null, checkedAt: '2026-11-21', failed: true, ids: FIXED_IDS });
  assert.equal(fixed.origin, '고정 목록 사용 · 2026-11-21');assert.match(modelStatus('claude', { status: 'loading', models: [] }, '', ''), /확인하고 있습니다/);assert.match(modelStatus('claude', fixed, 'opus', 'high'), /CLI 목록을 읽지 못해 고정 목록 사용/);
});

test('R4: after a failed read the next check reads again (the key is not kept), the fixed list is not sticky until the CLI changes', async () => {
  const { file } = await fake('claude-opus-5-7');
  let broken = true;
  const m = new ClaudeModels({ runner: runner('2.1.331'), find: async () => file, scan: async f => (broken ? {} : scanClaudeIds(f)), recheckMs: 0 });
  assert.equal((await m.refresh()).failed, true);
  broken = false;const second = await m.refresh();
  assert.equal(second.status, 'cli');assert.equal(second.ids.opus, 'claude-opus-5-7');
});

test('R6: a match that ends exactly at a chunk end is judged again with the next chunk (a dated id cut after "9-9" is not a version)', async () => {
  const text = 'claude-opus-9-9-20251101';
  for (let offset = 60; offset < 110; offset++) {
    const pad = ' '.repeat(offset), { file } = await fake(pad + text + ' claude-sonnet-5-6 ');
    const found = await scanClaudeIds(file, { chunk: 100, overlap: 64 });
    assert.equal(found.opus, undefined, `offset ${offset}`);assert.equal(found.sonnet, 'claude-sonnet-5-6', `offset ${offset}`);
  }
});

test('R10: the alias -> real id table is filled when a delivery is stored and rebuilt from the stored deliveries, the request path only reads the table', () => {
  const m = new ClaudeModels({ runner: runner('1') });
  m.noteActual({ provider: 'claude', model: 'opus' }, { model: 'claude-opus-5-5' }, 10);m.noteActual({ provider: 'claude', model: 'opus' }, { model: 'claude-opus-5-9' }, 5);
  m.noteActual({ provider: 'codex', model: 'opus' }, { model: 'x' }, 20);m.noteActual({ provider: 'claude', model: 'claude-opus-5-5' }, { model: 'y' }, 20);
  assert.deepEqual(m.actualIds(), { opus: 'claude-opus-5-5' }, 'the newer one wins, other providers and exact ids are ignored');
  m.rebuild([{ requestedModel: { provider: 'claude', model: 'fable' }, actualModel: { model: 'claude-fable-5-2' }, finishedAt: 3 }]);
  assert.deepEqual(m.actualIds(), { fable: 'claude-fable-5-2' }, 'rebuild starts from the stored deliveries (M10: a deleted project no longer counts)');
});

test('the Claude coordinator field uses the same combobox as every provider: only names are listed, the exact id is the stored value, the status line is under the field, the effort label is 추론 강도', async () => {
  const { setupModelFields } = await import('../public/views/render-intake-lead.js');
  const list = claudeModelList({ status: 'cli', source: 'cli', version: '2.1.331', checkedAt: '2026-11-22', failed: false, ids: FIXED_IDS }, { opus: 'claude-opus-5-5' });
  const catalog = { claude: { ...list, efforts: ['low', 'high'], defaults: { lead: { model: 'claude-opus-5-5', effort: 'high' } } } };
  const html = setupModelFields(catalog, 'claude', { model: 'claude-opus-5-5' });
  assert.match(html, /role="combobox"/);assert.match(html, /<input type="hidden" data-setup-field="model" data-model-input value="claude-opus-5-5">/);assert.match(html, /data-model-display[^>]*value="Opus 5\.5"/);
  const options = JSON.parse(html.match(/data-model-options="([^"]*)"/)[1].replace(/&quot;/g, '"'));
  assert.deepEqual(options.map(o => o.label), ['Fable 5.2', 'Opus 5.5', 'Sonnet 5.5', 'Haiku 5.5']);assert.equal(options.some(o => ['fable', 'opus', 'sonnet', 'haiku'].includes(o.id)), false);assert.equal(options.find(o => o.id === 'claude-opus-5-5').isDefault, true);
  assert.doesNotMatch(html, /datalist|정확한 ID|별칭 ·/);
  assert.match(html, /Claude CLI 목록 확인 · 2\.1\.331/);assert.match(html, /aria-label="총괄 추론 강도"/);assert.doesNotMatch(html, /노력/);
  assert.match(setupModelFields(catalog, 'claude', { model: 'opus' }), /data-model-display[^>]*value="Opus \(최신\)"/, 'a stored alias shows as Opus (최신)');
  assert.match(setupModelFields(catalog, 'claude', { model: 'my-custom' }), /이 공급자 목록에 없음/);
  const loading = setupModelFields({ claude: { models: [], efforts: [], defaults: {}, status: 'loading' } }, 'claude', {});
  assert.match(loading, /Claude 모델 목록을 확인하고 있습니다/);
});

test('S8: defaults are families, resolved to the latest exact id the CLI reported (fixed list when none), by the same function for the server catalog and the screens', async () => {
  const { modelDefaults, modelCatalog, setLatestClaudeIds, CATALOG } = await import('../src/agents/models.js');
  const { resolveClaudeFamily } = await import('../public/shared/model-names.js');
  setLatestClaudeIds(null);      // 이 파일의 앞선 시험이 읽은 값이 남아 있을 수 있다
  assert.deepEqual([CATALOG.claude.defaults.lead.model, CATALOG.claude.defaults.reviewer.model, CATALOG.claude.defaults.actor.model], ['opus', 'fable', 'sonnet'], 'declared as families');
  assert.equal(modelDefaults('claude', 'lead').model, 'claude-opus-5-5', 'fixed list without a CLI read');
  const { file } = await fake('claude-opus-5-9 claude-sonnet-5-5 claude-fable-5-4 claude-haiku-5-5');
  const m = new ClaudeModels({ runner: runner('2.2.0'), find: async () => file, recheckMs: 0 });
  try {
    await m.refresh();
    assert.deepEqual([modelDefaults('claude', 'lead').model, modelDefaults('claude', 'reviewer').model, modelDefaults('claude', 'actor').model], ['claude-opus-5-9', 'claude-fable-5-4', 'claude-sonnet-5-5'], 'a new model the CLI reports becomes the default');
    assert.equal(modelCatalog().claude.defaults.lead.model, 'claude-opus-5-9');
    assert.equal(resolveClaudeFamily('opus', { opus: 'claude-opus-5-9' }), 'claude-opus-5-9');assert.equal(resolveClaudeFamily('my-model', {}), 'my-model');assert.equal(modelDefaults('codex', 'lead').model, 'gpt-6-sol', 'other providers are unchanged');
    const none = new ClaudeModels({ runner: runner('2.2.0'), find: async () => null, recheckMs: 0 });await none.refresh();
    assert.equal(modelDefaults('claude', 'lead').model, 'claude-opus-5-5', 'a failed read falls back to the fixed list');
  } finally { setLatestClaudeIds(null); }
});
