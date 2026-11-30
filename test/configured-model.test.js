import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { spawnSync } from 'node:child_process';
import { mkdir, mkdtemp, realpath, symlink, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { Store } from '../src/core/store.js';
import { Engine } from '../src/engine.js';
import { startServer } from '../src/web/server.js';
import { configuredModel, geminiModel } from '../src/agents/configured-model.js';
import { modelCatalog, modelChoice } from '../src/agents/models.js';
import { modelHelp, modelPlaceholder } from '../public/views/render-model-hint.js';
import { renderSetupForm, setupModelFields } from '../public/views/render-intake.js';
import { renderSetupRoles } from '../public/views/render-setup-roles.js';
import { renderRolesForm } from '../public/views/render-roles.js';

// 모델 목록이 없는 공급자(Codex·Gemini): 로컬 설정에서 현재 모델 이름만 읽어 칩으로 보인다. 읽기만, 이름 형식 검사, 경로·다른 값 비노출.
async function home(t) {
  const dir = await realpath(await mkdtemp(path.join(os.tmpdir(), 'roundtable-home-')));
  await mkdir(path.join(dir, '.codex'));
  await mkdir(path.join(dir, '.gemini'));
  return dir;
}

test('Gemini: the model is read from settings.json (a string or model.name), anything odd gives nothing', () => {
  assert.equal(geminiModel('{"model":"gemini-2.5-pro"}'), 'gemini-2.5-pro');
  assert.equal(geminiModel('{"model":{"name":"gemini-2.5-flash"}}'), 'gemini-2.5-flash');
  assert.equal(geminiModel('{"model":{"name":5}}'), null);
  assert.equal(geminiModel('not json'), null);
});

test('configuredModel reads one file under the home folder: valid names only, no file, a link, a big file or a bad value give null', async t => {
  const dir = await home(t), file = path.join(dir, '.gemini', 'settings.json');
  assert.equal(configuredModel('gemini', { home: dir, fresh: true }), null, 'no file: no chip');
  await writeFile(file, '{"model":"gemini-2.5-pro","apiKey":"secret-value"}');
  assert.equal(configuredModel('gemini', { home: dir, fresh: true }), 'gemini-2.5-pro');
  await writeFile(file, '{"model":"한글 모델"}');
  assert.equal(configuredModel('gemini', { home: dir, fresh: true }), null, 'a wrong value is not shown');
  await writeFile(file, `{"model":"${'a'.repeat(80)}"}`);
  assert.equal(configuredModel('gemini', { home: dir, fresh: true }), null);
  await writeFile(file, `{"pad":"${'x'.repeat(200000)}","model":"late"}`);
  assert.equal(configuredModel('gemini', { home: dir, fresh: true }), null, 'a file over the size limit is not read');
  const real = path.join(dir, 'real.json');
  await writeFile(real, '{"model":"linked"}');
  await import('node:fs/promises').then(fs => fs.rm(file));
  await symlink(real, file);
  assert.equal(configuredModel('gemini', { home: dir, fresh: true }), null, 'a link is not followed');
  assert.equal(configuredModel('claude', { home: dir, fresh: true }), null, 'providers with a catalog have none');
  assert.equal(configuredModel('codex', { home: dir, fresh: true }), null, 'Codex has its list in the catalog and is not read');
});

test('the catalog adds the configured name only for providers without a list, and never a path or another value', async t => {
  const dir = await home(t);
  await writeFile(path.join(dir, '.gemini', 'settings.json'), '{"model":"gemini-2.5-pro","apiKey":"sk-secret"}', { mode: 0o600 });
  await writeFile(path.join(dir, '.codex', 'config.toml'), 'model = "gpt-5.5"\n', { mode: 0o600 });
  const catalog = modelCatalog({ home: dir });
  assert.equal(catalog.gemini.configured, 'gemini-2.5-pro');
  assert.equal('configured' in catalog.claude, false);
  assert.equal('configured' in catalog.codex, false, 'Codex has a list');
  assert.equal(JSON.stringify(catalog).includes(dir) || JSON.stringify(catalog).includes('sk-secret'), false);
  assert.equal('configured' in modelCatalog({ home: path.join(dir, 'none') }).gemini, false);
});

test('the rejection says what is allowed and that the field may stay empty; empty means the provider default', () => {
  assert.throws(() => modelChoice('gemini', { model: '한글 이름' }), /예: gpt-5\.5.*비워도 됩니다/);
  assert.deepEqual(modelChoice('gemini', { model: '' }), { model: null, effort: null });
  assert.deepEqual(modelChoice('gemini', {}), { model: null, effort: null });
});

test('the screens show the chip and the help for a provider without a list, and nothing extra when no setting was found', () => {
  const withCfg = { codex: { models: [], efforts: [], defaults: {}, configured: 'gpt-5.5' }, claude: modelCatalog().claude };
  const none = { codex: { models: [], efforts: [], defaults: {} } };
  assert.match(modelHelp('Codex', withCfg.codex), /data-fill-model="gpt-5\.5">현재 설정: gpt-5\.5<\/button>/);
  assert.match(modelHelp('Codex', withCfg.codex), /Codex 설정의 모델 이름을 그대로 적으세요\(영문·숫자·\.-_ 만, 한글·공백 불가\)\. 비우면 Codex 기본 모델\(gpt-5\.5\)을 씁니다/);
  assert.equal(modelHelp('Codex', none.codex).includes('data-fill-model'), false);
  assert.match(modelHelp('Codex', none.codex, { required: true }), /이 칸은 비울 수 없습니다/);
  assert.equal(modelPlaceholder(withCfg.codex, { name: 'Codex' }), '비우면 Codex 기본(gpt-5.5)');
  assert.equal(modelPlaceholder(none.codex), '모델 이름(비우면 공급자 기본)');
  const lead = setupModelFields(withCfg, 'codex');
  assert.match(lead, /data-model-input[^>]*placeholder="예: gpt-5\.5"/);
  assert.match(lead, /data-fill-model="gpt-5\.5"/);
  const roles = renderSetupRoles({ workMode: 'review', reviewer: { provider: 'codex', model: null, effort: null } },
    { leadProvider: 'claude', catalog: withCfg, providers: [{ provider: 'claude', usable: true }, { provider: 'codex', usable: true }] });
  assert.match(roles, /<input data-setup-role="reviewer" data-setup-role-field="model" data-model-input[^>]*placeholder="비우면 Codex 기본\(gpt-5\.5\)"/);
  assert.match(roles, /data-fill-model="gpt-5\.5"/);
  const dialog = renderRolesForm({ catalog: withCfg, sel: { reviewer: { provider: 'codex' } }, info: { project: {}, hasReviewer: true, hasWorker: false,
    workers: [], intake: false } });
  assert.match(dialog, /data-fill-model="gpt-5\.5"/);
  assert.equal(renderSetupForm({ id: 'i', projectId: 'p', setup: { local: true, folders: [], names: {} } }, none).includes('data-fill-model'), false);
});

test('the models route returns the configured name only (no path, no other value)', async t => {
  const dir = await home(t), saved = process.env.HOME;
  await writeFile(path.join(dir, '.gemini', 'settings.json'), '{"model":"gemini-2.5-pro","secret":"x"}');
  process.env.HOME = dir;
  const store = new Store(), engine = new Engine(store), web = await startServer({ store, engine, port: 0, defaultCwd: dir, onDiagnostic: () => {} });
  t.after(async () => { process.env.HOME = saved; web.close(); await engine.shutdown(); store.close(); });
  const text = await new Promise((resolve, reject) => http.get(`${web.origin}/api/agents/models`, { headers: { Authorization: `Bearer ${web.adminToken}` } },
    res => {
    const parts = [];
    res.on('data', c => parts.push(c));
    res.on('end', () => resolve(Buffer.concat(parts).toString()));
  }).on('error', reject));
  assert.equal(JSON.parse(text).catalog.gemini.configured, 'gemini-2.5-pro');
  assert.equal(text.includes(dir) || text.includes('secret'), false);
});

test('a settings file that is a FIFO does not block, and the answer is cached for 30 seconds', async t => {
  const dir = await home(t), file = path.join(dir, '.gemini', 'settings.json');
  assert.equal(spawnSync('mkfifo', [file]).status, 0);
  const started = Date.now();
  assert.equal(configuredModel('gemini', { home: dir, fresh: true }), null, 'a FIFO is not a settings file');
  assert.ok(Date.now() - started < 2000, 'opening it did not wait for a writer');
  const second = await home(t);
  await writeFile(path.join(second, '.gemini', 'settings.json'), '{"model":"gemini-2.5-pro"}');
  assert.equal(configuredModel('gemini', { home: second }), 'gemini-2.5-pro');
  await writeFile(path.join(second, '.gemini', 'settings.json'), '{"model":"changed"}');
  assert.equal(configuredModel('gemini', { home: second }), 'gemini-2.5-pro', 'cached: the file is not read again within 30 seconds');
  assert.equal(configuredModel('gemini', { home: second, fresh: true }), 'changed');
});

test('the help text escapes the provider name and the configured name', () => {
  const html = modelHelp('Co<b>dex', { configured: 'x"><img src=x>' });
  assert.equal(html.includes('<b>dex') || html.includes('<img'), false);
  assert.match(html, /data-fill-model="x&quot;&gt;&lt;img src=x&gt;"/);
});
