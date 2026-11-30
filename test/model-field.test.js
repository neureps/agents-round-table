import test from 'node:test';
import assert from 'node:assert/strict';
import { modelField, modelOptions, ownModelValue, modelFieldFooter } from '../public/views/render-model-field.js';
import { setupModelFields } from '../public/views/render-intake-lead.js';
import { renderRolesForm } from '../public/views/render-roles.js';
import { renderSetupRoles } from '../public/views/render-setup-roles.js';
import { renderQuickOptions } from '../public/views/render-quick.js';
import { modelCatalog } from '../src/agents/models.js';

const catalog = { ...modelCatalog(), codex: { ...modelCatalog().codex, models: [{ id: 'gpt-6-astra', label: 'GPT-6-Astra' }, { id: 'gpt-6-sol', label: 'GPT-6-Sol' }, { id: 'gpt-5.6-terra', label: 'GPT-5.6-Terra' }], efforts: ['low', 'high'] },
  gemini: { models: [], efforts: [], defaults: {}, noEffort: true } };
const idsIn = html => [...html.matchAll(/data-model-options="([^"]*)"/g)].flatMap(m => JSON.parse(m[1].replace(/&quot;/g, '"')).map(o => o.id));
const FOREIGN = { claude: ['gpt-6-astra', 'gpt-6-sol', 'gpt-5.6-terra'], codex: ['claude-opus-5-5', 'claude-fable-5-2', 'claude-sonnet-5-5', 'claude-haiku-5-5'], gemini: [] };
const providers = ['claude', 'codex', 'gemini'].map(provider => ({ provider, usable: true }));

test('every model field shows only the models of the provider chosen in that field (provider A never lists provider B models)', () => {
  const seen = [];
  for (const provider of ['claude', 'codex', 'gemini']) {
    const fields = {
      intakeLead: setupModelFields(catalog, provider, { model: '' }),
      roleChange: renderRolesForm({ catalog, sel: { lead: { provider }, worker: { provider }, reviewer: { provider } }, info: { project: { name: 'p' }, intake: false, idleConfig: false, hasReviewer: true, hasWorker: true, workers: [{ id: 'w', name: 'w' }] } }),
      setupWorker: renderSetupRoles({ workMode: 'lead', worker: { provider, model: null, effort: null }, reviewer: { provider, model: null, effort: null } }, { leadProvider: 'claude', catalog, providers }),
      quick: renderQuickOptions({ models: catalog, providers, folders: [], recentFolders: [], completions: ['confirm'], minutes: [60] }, providers, { provider, preset: 'review', reviewer: provider, models: {} }),
    };
    for (const [name, html] of Object.entries(fields)) {
      seen.push(name);
      for (const other of FOREIGN[provider]) assert.equal(idsIn(html).includes(other), false, `${name}: ${provider} field lists ${other}`);
      assert.doesNotMatch(html, /datalist|data-model-picker|role-model-options/, `${name}: no datalist or details list`);
    }
  }
  assert.equal(new Set(seen).size, 4);
});

test('a model value left from another provider is replaced by this provider default; a typed custom value stays with a note; an alias shows as latest', () => {
  assert.equal(ownModelValue(catalog, 'codex', 'claude-opus-5-5', 'gpt-6-sol'), 'gpt-6-sol');
  assert.equal(ownModelValue(catalog, 'claude', 'gpt-6-astra', 'claude-opus-5-5'), 'claude-opus-5-5');
  assert.equal(ownModelValue(catalog, 'claude', 'my-model', 'claude-opus-5-5'), 'my-model');
  assert.equal(ownModelValue(catalog, 'claude', 'opus', 'claude-opus-5-5'), 'opus');
  const entry = catalog.codex, stale = modelField({ entry, provider: 'codex', catalog, value: 'claude-opus-5-5', defaultId: 'gpt-6-sol', attrs: 'data-x="1"' });
  assert.match(stale, /<input type="hidden" data-x="1" data-model-input value="gpt-6-sol">/);assert.match(stale, /data-model-display[^>]*value="GPT 6 Sol"/);
  assert.match(modelField({ entry, provider: 'codex', catalog, value: 'my-model', attrs: '' }), /이 공급자 목록에 없음/);
});

test('list items are people-readable names; default is marked; names never carry the exact id text or alias notes; the list has no alias entries', () => {
  const options = modelOptions({ models: [{ id: 'claude-opus-5-5', label: 'Claude Opus 5.5 (정확한 ID)' }, { id: 'opus', label: 'Opus (별칭 · 항상 최신)' }, { id: 'gpt-6-astra', label: 'GPT-6-Astra' }] }, 'gpt-6-astra', null);
  assert.deepEqual(options.map(o => o.label), ['Opus 5.5', 'GPT 6 Astra']);assert.equal(options[1].isDefault, true);
});

test('every field has the same status line and refresh button format (roles keep one shared refresh button)', () => {
  const html = modelFieldFooter('codex', { status: 'ready', models: [{ id: 'gpt-6-sol' }], checkedAt: '12:00' }, 'gpt-6-sol', 'high');
  assert.match(html, /Codex CLI 목록 조회 완료 · 12:00/);assert.match(html, /data-models-refresh>모델 목록 다시 불러오기/);
  assert.doesNotMatch(modelFieldFooter('codex', { status: 'ready', models: [] }, '', '', { refresh: false }), /data-models-refresh/);
  assert.match(modelFieldFooter('gemini', { models: [], efforts: [] }), /Gemini/);
});

test('S1/S6: the agent model window uses the agent\'s own value when it opens (typed text only survives a list redraw), and a typed custom model keeps the screen from redrawing', async () => {
  const { readFile } = await import('node:fs/promises');
  const sessions = await readFile(new URL('../public/views/sessions.js', import.meta.url), 'utf8'), field = await readFile(new URL('../public/views/model-field.js', import.meta.url), 'utf8'), page = await readFile(new URL('../public/views/intake-page.js', import.meta.url), 'utf8');
  assert.match(sessions, /function paintSessionModel\(s, entry, \{ keepTyped = false \} = \{\}\)/);assert.match(sessions, /typed = keepTyped \?/);
  assert.match(sessions, /paintSessionModel\(s, entry\);/, 'opening the window passes no keepTyped');assert.match(sessions, /\{ keepTyped: true \}\);/, 'the models-updated redraw keeps the typed value');
  assert.match(field, /input\[data-model-input\], input\[data-model-display\]/);assert.match(page, /input\[data-model-display\]\[aria-label=/);
});

test('the model box and the 추론 강도 select are one look: labels for both, the same 44px box, border, radius and chevron, the read-only grey background overridden', async () => {
  const { readFile } = await import('node:fs/promises');
  const css = await readFile(new URL('../public/style.css', import.meta.url), 'utf8'), html = await readFile(new URL('../public/index.html', import.meta.url), 'utf8');
  const rule = css.match(/\.model-field \.model-field-input,select\[data-setup-field="effort"\][^{]*\{([^}]*)\}/)[1];
  for (const part of ['min-height:44px', 'height:44px', 'border:1px solid', 'border-radius:8px', 'background-color:var(--surface', 'appearance:none', 'linear-gradient(45deg']) assert.ok(rule.includes(part), part);
  for (const sel of ['select[data-setup-field="effort"]', 'select[data-field="effort"]', 'select[data-setup-role-field="effort"]', '#session-effort']) assert.ok(css.includes(sel), sel);
  assert.match(css, /\.model-field \.model-field-input\[readonly\]\{background-color:var\(--surface/, 'beats input[readonly]{background:var(--panel-alt)}');
  assert.match(html, /<label><span data-i18n="page\.model\.model">모델<\/span><div id="session-model-field"><\/div><\/label>/, 'the agent model window labels the model like the effort');
  const catalog = { claude: { models: [{ id: 'claude-opus-5-5', label: 'Opus 5.5' }], efforts: ['low', 'high'], defaults: { actor: { model: 'claude-opus-5-5', effort: 'low' } } } };
  assert.match(renderSetupRoles({ workMode: 'lead', worker: { provider: 'claude', model: 'claude-opus-5-5', effort: 'low' }, reviewer: { provider: 'claude', model: 'claude-opus-5-5', effort: 'low' } }, { leadProvider: 'claude', catalog, providers }), /<label>모델<div class="model-field"[\s\S]*<label>추론 강도<select/, '실행·리뷰 rows: both are labels');
  const roles = renderRolesForm({ catalog, sel: { lead: { provider: 'claude', model: 'claude-opus-5-5', effort: 'high' } }, info: { project: { name: 'p' }, intake: true, idleConfig: false, hasReviewer: false, hasWorker: false, workers: [] } });
  assert.match(roles, /<label>모델<div class="model-field"[\s\S]*<label>추론 강도<select/, 'the role dialog labels both too');
});
