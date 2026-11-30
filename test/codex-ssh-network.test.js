import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, realpath } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { Store } from '../src/core/store.js';
import { Engine } from '../src/engine.js';
import { codexNetworkHint, renderCodexNetworkHint } from '../public/views/render-status.js';
import { CODEX_NOTE, renderGrantsCard } from '../public/views/render-grants.js';

// Codex 에이전트는 ssh만 따로 열 수 없다(샌드박스 네트워크): Codex가 있는 프로젝트의 ssh 허용은 네트워크 허용과 함께 기록된다. 별칭은 가상 이름, 모델 호출 0.
async function world(t, provider = 'codex') {
  const root = await realpath(await mkdtemp(path.join(os.tmpdir(), 'roundtable-codexnet-')));
  const store = new Store(), engine = new Engine(store);
  engine.dataDir = path.join(root, 'data');
  await mkdir(engine.dataDir, { recursive: true, mode: 0o700 });
  t.after(async () => { await engine.shutdown(); store.close(); });
  const project = engine.createProject({ name: 'Album' }), saved = store.get('projects', project.id);
  saved.roles = { preset: 'lead', lead: { provider }, worker: { provider }, reviewer: { provider: 'claude' } };
  store.put('projects', saved);
  return { engine, store, project };
}
const grantsOf = async w => (await w.engine.listAccessGrants(w.project.id)).filter(g => g.status === 'granted').map(g => [g.kind, g.source]);

test('one approval of an ssh grant also records the network grant when Codex works in the project, and the card says so', async t => {
  const w = await world(t);
  await w.engine.proposeAccess(w.project.id, 'ssh lab-box 에서 확인해 주세요', 'goal-user');
  const card = w.engine.decisions().items.find(i => i.kind === 'access');
  assert.match(card.detail, /Codex 에이전트는 ssh만 따로 열 수 없어 이 기기의 모든 네트워크 접속이 함께 열립니다\. 승인하면 ssh와 네트워크 두 허용이 함께 기록되고/);
  await w.engine.answerDecision({ id: card.id, option: 'grant' });
  assert.deepEqual((await grantsOf(w)).sort(), [['network', 'coupled:ssh'], ['ssh', 'goal-user']]);
  const event = w.store.latestEvents(50).filter(e => e.kind === 'project.access_decided').at(-1);
  assert.equal(event.data.coupledNetwork, true);
  const again = await w.engine.listAccessGrants(w.project.id);
  assert.equal(again.filter(g => g.kind === 'network' && g.status === 'granted').length, 1);
});

test('a Claude-only project grants ssh alone, an existing network grant is not duplicated, a revoked one is granted again, and the manual add couples too',
  async t => {
  const claude = await world(t, 'claude');
  await claude.engine.proposeAccess(claude.project.id, 'ssh lab-box 에서 확인해 주세요', 'goal-user');
  const card = claude.engine.decisions().items.find(i => i.kind === 'access');
  assert.equal(/Codex/.test(card.detail), false, 'no Codex sentence for Claude');
  await claude.engine.answerDecision({ id: card.id, option: 'grant' });
  assert.deepEqual(await grantsOf(claude), [['ssh', 'goal-user']]);
  const w = await world(t);
  await w.engine.addAccessGrant(w.project.id, { kind: 'network' });
  await w.engine.addAccessGrant(w.project.id, { kind: 'ssh', value: 'lab-box' });
  assert.equal((await w.engine.listAccessGrants(w.project.id)).filter(g => g.kind === 'network').length, 1, 'not duplicated');
  assert.equal((await w.engine.listAccessGrants(w.project.id)).find(g => g.kind === 'network').source, 'manual',
    'the person\'s own network grant keeps its source');
  const network = (await w.engine.listAccessGrants(w.project.id)).find(g => g.kind === 'network');
  await w.engine.revokeAccessGrant(w.project.id, network.id);
  await w.engine.addAccessGrant(w.project.id, { kind: 'ssh', value: 'other-box' });
  const after = await w.engine.listAccessGrants(w.project.id);
  assert.deepEqual(after.filter(g => g.kind === 'network').map(g => [g.status, g.source]), [['revoked', 'manual'], ['granted', 'coupled:ssh']],
    'the revoked record stays as history and a new coupled record is made');
  assert.equal(after.filter(g => g.kind === 'ssh' && g.status === 'granted').length, 2);
  const coupledNet = after.find(g => g.kind === 'network' && g.status === 'granted'), otherSsh = after.find(g => g.kind === 'ssh' && g.value === 'other-box');
  assert.equal(coupledNet.coupledTo, otherSsh.id, 'the coupled network grant remembers which ssh grant it belongs to');
});

test('the goal shows the network hint only when ssh was really tried: a system failure is stated, a claim in the agent\'s own words is marked as a guess; ' +
  'nothing for ' +
  'Claude or other failures', () => {
  const sessions = [{ id: 's1', provider: 'codex' }, { id: 's2', provider: 'claude' }];
  const run = { id: 'r1', sessionId: 's2', workerId: 's1' };
  const failed = { runId: 'r1', createdAt: 5, commandLog: ['ssh -- lab-box hostname'], reason: 'ssh: connect to host lab-box: Operation not permitted' };
  assert.match(codexNetworkHint(run, { sessions, deliveries: [failed] }), /^Codex는 네트워크 허용이 필요합니다 → 프로젝트 화면의 「허용된 접근」에서 「네트워크 전체」를 추가/);
  assert.match(codexNetworkHint(run, { sessions,
    deliveries: [{ runId: 'r1', createdAt: 5, commandLog: ['ssh -- lab-box ls'], diagnostic: 'connect: EPERM' }] }),
    /^Codex는 네트워크 허용이 필요합니다/);
  const said = codexNetworkHint(run, { sessions,
    deliveries: [{ runId: 'r1', createdAt: 5, commandLog: ['ssh -- lab-box ls'], result: '`ssh` 이 `Operation not permitted` 로 실패했습니다.' }] });
  assert.match(said, /^에이전트 회신에 ssh가 막혔다는 말이 있지만 도구 기록에서 네트워크 오류를 확인하지는 못했습니다\. 회신 내용만으로는 허용을 권하지 않습니다\.$/);
  assert.equal(said.includes('추가하세요'), false, 'a guess never recommends granting');
  assert.equal(codexNetworkHint(run, { sessions,
    deliveries: [{ runId: 'r1', createdAt: 5, result: '`ssh -- lab-box hostname` 이 `Operation not permitted` 로 실패했습니다.' }] }), '',
    'text alone, without a recorded ssh command, never produces a hint (an injected sentence cannot imitate a system warning)');
  assert.equal(codexNetworkHint(run, { sessions, deliveries: [{ runId: 'r1', createdAt: 5, commandLog: ['ls -la'], reason: 'Operation not permitted' }] }),
    '', 'no ssh command');
  assert.equal(codexNetworkHint({ ...run, workerId: null }, { sessions, deliveries: [failed] }), '', 'a Claude-only run is not a Codex sandbox problem');
  assert.equal(codexNetworkHint(run, { sessions, deliveries: [{ ...failed, runId: 'other' }] }), '');
  assert.equal(codexNetworkHint(run, { sessions, deliveries: [{ ...failed, createdAt: 1 }, { runId: 'r1', createdAt: 2 }, { runId: 'r1', createdAt: 3 },
    { runId: 'r1', createdAt: 4 }] }),
    '', 'only the last three deliveries count');
  assert.match(renderCodexNetworkHint(run, { sessions, deliveries: [failed] }), /<p class="warning-box codex-hint" role="status">/);
  assert.match(renderCodexNetworkHint(run, { sessions, deliveries: [{ runId: 'r1', createdAt: 5, commandLog: ['ssh a'], result: 'EPERM' }] }),
    /<p class="hint codex-hint" role="status">/,
    'a guess is not a warning');
  assert.equal(renderCodexNetworkHint(null, {}), '');
  const card = renderGrantsCard([], { codex: true });
  assert.ok(card.includes(CODEX_NOTE().slice(0, 30)) && card.includes('codex-note'));
  assert.equal(renderGrantsCard([], { codex: false }).includes('codex-note'), false);
  const coupled = renderGrantsCard([{ id: 'g1', kind: 'network', value: 'all', status: 'granted', source: 'coupled:ssh', decidedAt: 1, decidedBy: 'local' }]);
  assert.match(coupled, /ssh 허용과 함께 열림\(Codex는 ssh만 따로 열 수 없음\) · ssh를 모두 철회하면 함께 철회됩니다/);
});

test('revoking the last ssh grant also revokes the network grant that was opened with it; a network grant the person added is left alone; another ssh ' +
  'keeps it open', async t => {
  const w = await world(t);
  await w.engine.addAccessGrant(w.project.id, { kind: 'ssh', value: 'lab-box' });
  await w.engine.addAccessGrant(w.project.id, { kind: 'ssh', value: 'gpu-box' });
  const list = await w.engine.listAccessGrants(w.project.id), [labBox, gpuBox] = ['lab-box', 'gpu-box'].map(v => list.find(g => g.value === v));
  const first = await w.engine.revokeAccessGrant(w.project.id, labBox.id);
  assert.equal(first.alsoRevoked, undefined, 'gpu-box still needs the network');
  assert.deepEqual((await grantsOf(w)).map(g => g[0]).sort(), ['network', 'ssh']);
  const last = await w.engine.revokeAccessGrant(w.project.id, gpuBox.id);
  assert.equal(last.alsoRevoked.length, 1, 'the coupled network goes with the last ssh');
  assert.deepEqual(await grantsOf(w), []);
  const mine = await world(t);
  await mine.engine.addAccessGrant(mine.project.id, { kind: 'network' });
  await mine.engine.addAccessGrant(mine.project.id, { kind: 'ssh', value: 'lab-box' });
  const ssh = (await mine.engine.listAccessGrants(mine.project.id)).find(g => g.kind === 'ssh');
  assert.equal((await mine.engine.revokeAccessGrant(mine.project.id, ssh.id)).alsoRevoked, undefined);
  assert.deepEqual(await grantsOf(mine), [['network', 'manual']], 'the person\'s own network grant stays');
});

test('the roles decide whether Codex is in the project; the intake lead only counts for old projects without roles', async t => {
  const w = await world(t, 'claude');
  const saved = w.store.get('projects', w.project.id);
  saved.intake = { ...(saved.intake || {}), lead: { provider: 'codex' } };
  w.store.put('projects', saved);
  assert.equal(w.engine.projectUsesCodex(w.store.get('projects', w.project.id)), false, 'roles say Claude: the intake lead does not turn it on');
  assert.equal(w.engine.projectUsesCodex({ intake: { lead: { provider: 'codex' } } }), true, 'an old project without roles uses its intake lead');
  assert.equal(w.engine.projectUsesCodex({ roles: { reviewer: { provider: 'codex' } } }), false, 'a read-only reviewer does not count');
});
