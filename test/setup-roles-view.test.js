import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { SETUP_MODES, renderSetupRoles, roleStateDefaults, rolesReady, rolesRequest } from '../public/views/render-setup-roles.js';
import { renderSetupForm, setupReady } from '../public/views/render-intake.js';
import { roleDefaults } from '../src/goals/project-roles.js';
import { modelCatalog } from '../src/agents/models.js';

// 접수 setup 카드의 작업 방식·실행·리뷰 칸(순수 함수) — 서버 규칙(project-roles.js)과 같은 기본값을 채운다.
const catalog = modelCatalog();
const providers = [{ provider: 'claude', label: 'Claude Code', usable: true }, { provider: 'codex', label: 'Codex', usable: true },
  { provider: 'gemini', label: 'Gemini CLI', usable: false, line: '로그인이 필요합니다' }];
const ctx = { leadProvider: 'claude', catalog, providers, recent: ['claude', 'codex'] };

test('before a mode is chosen the card shows four mode buttons and the explanation, no rows, and start stays closed', () => {
  const html = renderSetupRoles(undefined, ctx);
  assert.deepEqual([...html.matchAll(/data-setup-workmode="(\w+)" aria-pressed="false"/g)].map(m => m[1]), ['lead', 'pair', 'solo', 'review']);
  assert.deepEqual(SETUP_MODES.map(m => m[1]), ['총괄 + 실행 + 리뷰 (추천 · 3명)', '총괄 + 실행 (2명)', '혼자', '실행 + 리뷰']);
  assert.match(html, /먼저 작업 방식을 고르세요/);
  assert.equal(html.includes('data-setup-role-row'), false);
  assert.equal(rolesReady(undefined), false);
  assert.equal(setupReady({ provider: 'claude', model: 'opus', folder: '/w', rolesOk: false }), false, 'start needs the roles');
  assert.equal(setupReady({ provider: 'claude', model: 'opus', folder: '/w' }), true, 'callers that know no roles are unchanged');
});

test('each mode fills its rows with defaults: solo none, review a reviewer of another provider, lead also an executor of the lead\'s provider with the ' +
  'actor model', () => {
  const solo = roleStateDefaults('solo', ctx);
  assert.deepEqual(solo, { workMode: 'solo' });
  assert.equal(renderSetupRoles(solo, ctx).includes('data-setup-role-row'), false);
  assert.deepEqual(rolesRequest(solo), { workMode: 'solo' });
  const review = roleStateDefaults('review', ctx);
  assert.deepEqual([review.reviewer.provider, review.worker], ['claude', undefined], 'the same provider reviews by default (2026-11-21 user decision)');
  const reviewHtml = renderSetupRoles(review, ctx);
  assert.match(reviewHtml, /data-setup-role-row="reviewer"/);
  assert.equal(reviewHtml.includes('data-setup-role-row="worker"'), false);
  assert.match(reviewHtml, /data-setup-workmode="review" aria-pressed="true"/);
  const lead = roleStateDefaults('lead', ctx);
  assert.deepEqual(lead.worker, { provider: 'claude', model: 'claude-sonnet-5-5', effort: 'medium' });
  const leadHtml = renderSetupRoles(lead, ctx);
  assert.match(leadHtml, /data-setup-role-row="worker"/);
  assert.match(leadHtml, /<input type="hidden" data-setup-role="worker" data-setup-role-field="model"[^>]*value="claude-sonnet-5-5"/, 'the default model is selected');
  assert.match(leadHtml, /<option value="claude" selected>Claude<\/option>/, 'the default reviewer provider (same as the lead) is selected');
  assert.match(leadHtml, /<option value="gemini" disabled>Gemini — 쓸 수 없음\(로그인이 필요합니다\)<\/option>/, 'an uninstalled agent is shown disabled with the reason');
  assert.deepEqual(rolesRequest(lead), { workMode: 'lead', worker: lead.worker, reviewer: lead.reviewer });
  assert.equal(rolesReady(lead), true);
  assert.equal(rolesRequest({ workMode: 'review' }), null, 'a reviewer is required');
  assert.equal(rolesRequest({ workMode: 'lead', reviewer: lead.reviewer }), null, 'an executor is required');
});

test('the client defaults equal the server rule (roleDefaults), for every mode and several provider sets', () => {
  for (const usable of [['claude', 'codex', 'gemini'], ['claude'], ['claude', 'gemini'], ['codex', 'claude']]) {
    const list = providers.map(p => ({ ...p, usable: usable.includes(p.provider) }));
    for (const mode of ['pair', 'solo', 'review', 'lead']) {
      for (const leadProvider of ['claude', 'codex']) {
        const client = roleStateDefaults(mode, { leadProvider, catalog, providers: list, recent: ['claude', 'gemini'] });
        const server = roleDefaults(mode, { lead: { provider: leadProvider }, usableProviders: usable, recentProviders: ['claude', 'gemini'] });
        assert.deepEqual([client.worker, client.reviewer], [server.worker, server.reviewer], `${mode} lead ${leadProvider} usable ${usable}`);
      }
    }
  }
});

test('nothing usable and no reviewer candidate are said plainly; the model field is a text box for a provider without a catalog; texts are escaped', () => {
  const none = renderSetupRoles({ workMode: 'review' }, { ...ctx, providers: providers.map(p => ({ ...p, usable: false })) });
  assert.match(none, /쓸 수 있는 에이전트가 없습니다/);
  const noReviewer = renderSetupRoles({ workMode: 'review' }, ctx);
  assert.match(noReviewer, /리뷰로 쓸 수 있는 에이전트가 없습니다/);
  const codex = renderSetupRoles({ workMode: 'review', reviewer: { provider: 'gemini', model: '<b>x</b>', effort: null } }, ctx);
  assert.match(codex, /<input data-setup-role="reviewer" data-setup-role-field="model"[^>]* value="&lt;b&gt;x&lt;\/b&gt;"/);
  assert.equal(codex.includes('<b>x'), false);
});

test('the setup form puts the folder first and keeps the role details after the model; the glue sends the roles and keeps typed values on a redraw', async () => {
  const item = { id: 'intake:p1:setup', projectId: 'p1', setup: { local: true, folders: [], names: {} } };
  const form = renderSetupForm(item, catalog, { roles: roleStateDefaults('review', ctx), providers, leadProvider: 'claude' });
  assert.ok(form.indexOf('작업 폴더') < form.indexOf('data-setup-kind') && form.indexOf('data-setup-kind') < form.indexOf('data-setup-roles-box'));
  assert.match(form, /data-setup-workmode="review" aria-pressed="true"/);
  const project = await readFile(new URL('../public/views/intake-setup.js', import.meta.url), 'utf8');
  assert.match(project, /roles: values\.roles/, 'the roles go with the setup answer');
  const page = await readFile(new URL('../public/views/intake-page.js', import.meta.url), 'utf8');
  assert.match(page, /restoreSetup\(card\);/, 'typed values survive a redraw (read from drafts.js)');
});

test('with Codex the setup card shows dropdowns and fills the confirmed role defaults: lead Sol, executor Luna, reviewer Astra', () => {
  const codexLead = roleStateDefaults('lead', { leadProvider: 'codex', catalog, providers, recent: ['claude'] });
  assert.deepEqual(codexLead.worker, { provider: 'codex', model: 'gpt-6-luna', effort: 'medium' }, 'the executor is Luna');
  const claudeLead = roleStateDefaults('review', { leadProvider: 'claude', catalog, providers, recent: ['codex'] });
  assert.deepEqual(claudeLead.reviewer, { provider: 'claude', model: 'claude-fable-5-2', effort: 'medium' }, 'the same provider reviews by default');
  const codexReviewer = { ...claudeLead, reviewer: { provider: 'codex', model: 'gpt-6-astra', effort: 'high' } };      // 사용자가 다른 공급자를 고른 경우
  const html = renderSetupRoles(codexReviewer, { leadProvider: 'claude', catalog, providers });
  assert.match(html, /<input type="hidden" data-setup-role="reviewer" data-setup-role-field="model"[^>]*value="gpt-6-astra"/);
  assert.match(html, /&quot;id&quot;:&quot;gpt-5\.6-terra&quot;/, 'the previous generation is offered too');
  assert.match(html, /<option value="high" selected>high<\/option>/);
  assert.equal(html.includes('data-fill-model'), false, 'with a list there is no name chip');
});

test('item 8: before a lead is chosen the review row says 「총괄을 먼저 고르세요」, not that no review agent exists; with a lead and nothing usable the old warning stays', () => {
  const html = renderSetupRoles({ workMode: 'review' }, { leadProvider: '', catalog, providers });
  assert.match(html, /총괄을 먼저 고르세요/);assert.doesNotMatch(html, /리뷰로 쓸 수 있는 에이전트가 없습니다/);
  const none = renderSetupRoles({ workMode: 'review' }, { leadProvider: 'claude', catalog, providers });
  assert.match(none, /리뷰로 쓸 수 있는 에이전트가 없습니다/);
});

test('item 6: the saved setup draft is read again when the draft scope arrives after the first paint, and a model list reload keeps the typed setup (static wiring)', async () => {
  const { readFile } = await import('node:fs/promises');
  const core = await readFile(new URL('../public/core.js', import.meta.url), 'utf8'), setup = await readFile(new URL('../public/views/intake-setup.js', import.meta.url), 'utf8'), page = await readFile(new URL('../public/views/intake-page.js', import.meta.url), 'utf8');
  assert.match(core, /dispatchEvent\(new CustomEvent\('setup-draft-scope'\)\)/);assert.match(setup, /addEventListener\('setup-draft-scope'/);assert.match(setup, /restoreSetup\(card, saved\.values\)/);
  assert.match(page, /restoreSetup\(c\);/);assert.match(setup, /불러오기 전 값으로 채운다/);
});
