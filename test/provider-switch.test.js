import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync, statSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { Store } from '../src/core/store.js';
import { Engine } from '../src/engine.js';
import { CliAdapters } from '../src/agents/adapters.js';
import { describeAgent } from '../src/agents/detect.js';
import { providerOff, PROVIDER_OFF_REASON } from '../src/agents/providers/index.js';
import { PROVIDER_OFF_MSG } from '../src/agents/providers/commands.js';
import { doctorText } from '../src/doctor-report.js';
import { setDisabledProviders } from '../public/shared/labels.js';
import { renderRolesForm } from '../public/views/render-roles.js';
import { renderLeadSelection } from '../public/views/render-intake-lead.js';
import { renderSetupRoles } from '../public/views/render-setup-roles.js';
import { renderDetect } from '../public/views/render-agents.js';

const withSwitch = (on, fn) => async () => {
  const before = process.env.ROUNDTABLE_ENABLE_ANTIGRAVITY;
  if (on) process.env.ROUNDTABLE_ENABLE_ANTIGRAVITY = '1'; else delete process.env.ROUNDTABLE_ENABLE_ANTIGRAVITY;
  setDisabledProviders(on ? [] : ['antigravity']);
  try { await fn(); } finally { if (before === undefined) delete process.env.ROUNDTABLE_ENABLE_ANTIGRAVITY; else process.env.ROUNDTABLE_ENABLE_ANTIGRAVITY = before;setDisabledProviders(['antigravity']); }
};
const diagnosis = { checks: [{ id: 'installed', status: 'ready', detail: '1.5.15' }, { id: 'login', status: 'ready' }] };
const providers = ['claude', 'antigravity'].map(provider => ({ provider, label: provider, usable: provider === 'claude' }));
const screens = () => [
  renderRolesForm({ catalog: {}, sel: { lead: {}, worker: {} }, info: { idleConfig: false, hasReviewer: false, hasWorker: false, workers: [], intake: false, project: { roles: {} } } }),
  renderRolesForm({ catalog: {}, sel: { lead: { provider: 'claude' }, worker: { provider: 'claude' } }, info: { idleConfig: true, project: { roles: { worker: {} } } } }),
  renderLeadSelection('new', [], {}, {}, providers.map(p => ({ ...p, usable: true }))),
  renderSetupRoles({ workMode: 'pair', worker: { provider: 'claude' } }, { leadProvider: 'claude', providers: providers.map(p => ({ ...p, usable: true })), catalog: {} })];

test('Antigravity is off by default: the server refuses it and nothing is sent', withSwitch(false, async () => {
  assert.equal(providerOff('antigravity'), true);assert.equal(providerOff('claude'), false);
  const adapters = new CliAdapters();
  assert.throws(() => adapters.session({ provider: 'antigravity', cwd: '/w', mode: 'workspace-write', role: 'actor' }), error => error.status === 409 && error.message === PROVIDER_OFF_REASON);
  assert.deepEqual(await adapters.deliver({ provider: 'antigravity', interface: 'cli', transport: 'managed' }, { body: 'x' }), { status: 'not_sent', reason: PROVIDER_OFF_REASON, reasonMsg: PROVIDER_OFF_MSG });
  const engine = new Engine(new Store(), { adapters });
  await assert.rejects(engine.quickAgent({ provider: 'antigravity' }, '/tmp'), /지금은 꺼져/);
  await assert.rejects(engine.quickAgentFor('antigravity', '/w', '/w'), /지금은 꺼져/);
  await engine.shutdown();engine.store.close();
  assert.match(PROVIDER_OFF_REASON, /역할 바꾸기/);
}));
test('Antigravity off: detection, doctor and every chooser show it as an experimental feature that is off', withSwitch(false, async () => {
  const row = describeAgent('antigravity', { diagnosis, executable: '/bin/agy' });
  assert.deepEqual([row.state, row.usable, row.action], ['disabled', false, null]);assert.match(row.line, /실험 기능 · 꺼짐/);assert.doesNotMatch(row.line, /바로 사용 가능/);
  const text = doctorText({ node: 'v24.19.0', os: 'linux', dataDir: '/d', adapters: [{ provider: 'antigravity', installed: true, version: '1.5.15' }] });
  assert.match(text, /– Antigravity 실험 기능 · 꺼짐/);assert.doesNotMatch(text, /✓ Antigravity/);
  const [change, idle, lead, setup] = screens();
  for (const html of [idle, lead, setup]) {
    assert.match(html, /<option value="antigravity"[^>]*disabled[^>]*>Antigravity \(실험 기능 · 지금은 꺼져 있음\)/);
    assert.match(html, /계정을 정지한 사례/);
  }
  assert.doesNotMatch(change, /<option value="antigravity"(?![^>]*disabled)/);
  const list = renderDetect([row]);
  assert.match(list, /실험 기능 · 지금은 꺼져 있음/);assert.match(list, /로그인 토큰을 읽거나 꺼내지 않습니다/);assert.doesNotMatch(list, /data-quick="antigravity"/);
}));
test('with ROUNDTABLE_ENABLE_ANTIGRAVITY=1 it can be chosen again and keeps the experimental mark', withSwitch(true, async () => {
  const session = new CliAdapters().session({ provider: 'antigravity', cwd: '/w', mode: 'workspace-write', role: 'actor' });
  assert.equal(session.provider, 'antigravity');
  assert.equal(describeAgent('antigravity', { diagnosis, executable: '/bin/agy' }).usable, true);
  assert.match(doctorText({ node: 'v24.19.0', os: 'linux', dataDir: '/d', adapters: [{ provider: 'antigravity', installed: true, version: '1' }] }), /✓ Antigravity \(실험 기능\)/);
  const [, idle, , setup] = screens();
  assert.match(idle, /<option value="antigravity">Antigravity \(실험 기능\)<\/option>/);
  assert.match(setup, /<option value="antigravity">Antigravity \(실험 기능\)/);
}));

// 로그인 토큰 미사용 원칙: 소스는 CLI의 로그인 파일을 읽거나 OS 키체인을 조회하지 않는다. 새로 생기면 이 시험이 실패한다.
test('no source file reads a CLI login file or queries the OS keychain', () => {
  const root = fileURLToPath(new URL('..', import.meta.url));
  const walk = dir => readdirSync(path.join(root, dir)).flatMap(name => { const file = path.join(dir, name);return statSync(path.join(root, file)).isDirectory() ? walk(file) : [file]; });
  const banned = /\.credentials\.json|(?<![\w-])auth\.json(?!\w)|oauth_creds|oauth_token|google_accounts\.json|application_default_credentials|Claude Code-credentials|find-(?:generic|internet)-password|secret-tool|['"`]security['"`]\s*,|\bsecurity\s+(?:find-|dump-)|keytar|CryptUnprotectData/;
  const files = [...walk('src'), ...walk('scripts')].filter(f => /\.(m?js|sh)$/.test(f));
  assert.ok(files.length > 100);
  const found = files.flatMap(f => readFileSync(path.join(root, f), 'utf8').split('\n').map((line, i) => (banned.test(line) ? `${f}:${i + 1} ${line.trim().slice(0, 100)}` : null)).filter(Boolean));
  assert.deepEqual(found, []);
  for (const sample of ["readFile(path.join(home, '.codex', 'auth.json'))", "execFile('security', ['find-generic-password'])", "'~/.claude/.credentials.json'", 'oauth_creds.json']) assert.match(sample, banned, sample);
});
