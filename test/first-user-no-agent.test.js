import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { renderHomeNoAgent, renderDetect } from '../public/views/render-agents.js';
import { renderLeadSelection, renderSetupForm } from '../public/views/render-intake-lead.js';
import { renderSetupRoles } from '../public/views/render-setup-roles.js';
import { describeAgent } from '../src/agents/detect.js';

// 처음 쓰는 사람의 컴퓨터(2026-11-27 새 clone 확인): 에이전트 CLI가 없거나 로그인하지 않았다.
const missing = ['codex', 'claude'].map(provider => describeAgent(provider, { diagnosis: { checks: [{ id: 'installed', status: 'blocked' }] }, executable: null }));
const loggedOut = describeAgent('claude', { diagnosis: { checks: [{ id: 'installed', status: 'ready', detail: '2.0' }, { id: 'login', status: 'blocked' }] }, executable: '/x/claude' });
const ready = describeAgent('claude', { diagnosis: { checks: [{ id: 'installed', status: 'ready', detail: '2.0' }, { id: 'login', status: 'ready' }] }, executable: '/x/claude' });

test('the agents screen shows detection first and outside the advanced fold, with how to install and log in', async () => {
  const html = await readFile(new URL('../public/index.html', import.meta.url), 'utf8');
  const view = html.slice(html.indexOf('id="view-sessions"'));
  const card = view.indexOf('id="detect-card"'), list = view.indexOf('id="session-list"'), fold = view.indexOf('<details class="advanced-fold" data-adv="sessions"');
  assert.ok(card > 0 && card < list && list < fold, `detect ${card} < list ${list} < fold ${fold}`);
  const rows = renderDetect([...missing, loggedOut]);
  assert.match(rows, /설치 안 됨/);
  assert.match(rows, /npm install -g @openai\/codex/);
  assert.match(rows, /터미널에서 로그인하세요: codex login/);
  assert.match(rows, /로그인 필요\. 터미널에서 claude auth login/);
});

test('home asks to install or log in first, and only while nothing is usable', async () => {
  const card = renderHomeNoAgent(missing, 0);
  assert.match(card, /먼저 에이전트를 설치·로그인하세요/);
  assert.match(card, /Codex: 설치 안 됨 · Claude Code: 설치 안 됨/);
  assert.match(card, /data-view="sessions"/);
  assert.match(renderHomeNoAgent([missing[0], loggedOut], 2), /Claude Code: 로그인 필요/);
  assert.equal(renderHomeNoAgent(null, 0), '', 'not detected yet');
  assert.equal(renderHomeNoAgent([missing[0], ready], 0), '');
  assert.equal(renderHomeNoAgent([{ ...loggedOut, state: 'auth-mismatch' }], 1), '', 'someone already working with another sign-in is not told to install');
  assert.match(await readFile(new URL('../public/views/home.js', import.meta.url), 'utf8'), /renderHomeNoAgent\(ui\.detect/);
});

test('intake: providers that cannot be chosen say why, and the warning comes before a work mode is picked', () => {
  const select = renderLeadSelection('new', [], {}, {}, [missing[0], loggedOut]);
  assert.match(select, /<option value="codex" disabled>Codex — 설치 안 됨<\/option>/);
  assert.match(select, /<option value="claude" disabled>Claude — 로그인 필요<\/option>/);
  assert.doesNotMatch(renderLeadSelection('new', [], {}, {}, null), /설치 안 됨|확인 필요/, 'before detection nothing is claimed');
  const item = { id: 'intake:p1:setup', projectId: 'p1', setup: { local: true, folders: [], names: {} } };
  const form = renderSetupForm(item, {}, { providers: missing });
  assert.match(form, /data-view="sessions"/);
  assert.equal(form.match(/data-no-agent/g).length, 1);
  assert.ok(form.indexOf('data-no-agent') < form.indexOf('작업 폴더') && form.indexOf('data-no-agent') < form.indexOf('data-setup-workmode'), 'before any field');
  for (const providers of [null, [ready]]) assert.doesNotMatch(renderSetupForm(item, {}, { providers }), /data-no-agent/);
  assert.doesNotMatch(renderSetupRoles({ workMode: 'pair' }, { providers: null }), /쓸 수 있는 에이전트가 없습니다/);
});
