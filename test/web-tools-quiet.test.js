import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, realpath, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { Store } from '../src/core/store.js';
import { Engine } from '../src/engine.js';
import { CliAdapters } from '../src/agents/adapters.js';
import { id } from '../src/core/util.js';
import { quietApprove } from '../src/goals/quiet/tool-decision.js';
import { toolDenied } from '../src/core/failure.js';
import { render } from '../public/i18n/index.js';
import { quietReady } from './helpers/quiet-v2.js';

// 결함 150(2026-11-29): 「인터넷 사용」을 허용한 방해금지에서 WebSearch가 거절됐고, 선택적인 도구 거절 하나로 목표가 「CLI의 권한 설정을 확인하세요」와 함께 막혔다.
async function world(t, shell) {
  const root = await realpath(await mkdtemp(path.join(os.tmpdir(), 'rt-web-'))), folder = path.join(root, 'work');
  await mkdir(folder);
  const store = new Store(), engine = new Engine(store);
  t.after(async () => { await engine.shutdown(); store.close(); await rm(root, { recursive: true, force: true }); });
  const project = engine.createProject({ name: 'Game' });
  const seats = await quietReady(engine, store, project.id, { folder });
  const saved = store.get('projects', project.id);saved.autonomyPolicy.shell = shell;store.put('projects', saved);
  engine.setProjectQuietMode(project.id, true);
  const run = { id: id(), projectId: project.id, status: 'waiting_result', goal: '화면', version: 1, iteration: 1, startedAt: 10, createdAt: 1, cwd: folder, criteria: [], sessionId: seats.worker.id, workerId: seats.worker.id, reviewerId: seats.reviewer.id, coordinatorId: seats.lead.id, limits: {} };
  store.put('runs', run);
  const ask = (tool, input) => quietApprove(engine, store.get('runs', run.id), { tool, input });
  return { store, engine, id: project.id, run: run.id, ask };
}
test('with internet allowed, Claude’s web search and fetch pass in Quiet Mode', async t => {
  const w = await world(t, { workFolder: true, network: true });
  for (const [tool, input] of [['WebSearch', { query: 'canvas touch events' }], ['WebFetch', { url: 'https://example.com/doc', prompt: 'x' }]]) assert.equal((await w.ask(tool, input)).allow, true, tool);
});
test('without it they are refused, the goal goes on, and the card offers the switch', async t => {
  for (const shell of [{}, { network: true }, { workFolder: true }]) {
    const w = await world(t, shell);
    const answer = await w.ask('WebSearch', { query: 'x' });
    assert.equal(answer.allow, false);assert.match(answer.message, /인터넷/);
    assert.equal(w.store.get('runs', w.run).status, 'waiting_result', 'one refused lookup does not stop the goal');
    assert.ok(w.engine.decisions().items.some(i => i.projectId === w.id && i.kind === 'accessneed'));
  }
});
const claude = (denials, { result = '결론' } = {}) => {
  const native = id(), runner = async (command, args, options) => { for (const event of [{ type: 'system', session_id: native }, { type: 'result', session_id: native, result, permission_denials: denials }]) options.onLine?.(JSON.stringify(event));return { code: 0, stdout: '', stderr: '', spawned: true }; };
  return new CliAdapters({ authenticate: async () => ({ source: 'test', env: process.env }), runner }).deliver({ provider: 'claude', mode: 'workspace-write', cwd: '/tmp', nativeId: native }, { body: 'x' }, { tolerateOptionalDenials: true });
};
test('a refused lookup or command does not block a goal that finished its work; a refused file write still does', async () => {
  for (const tool of ['WebSearch', 'WebFetch', 'Bash', 'Read']) {
    const out = await claude([{ tool_name: tool, tool_input: {} }]);
    assert.equal(out.status, 'succeeded', tool);assert.equal(out.deniedIgnored, 1);
  }
  assert.equal((await claude([{ tool_name: 'Write', tool_input: { file_path: '/x' } }])).status, 'refused');
});
test('the stop reason names the refused tool and what to do, and no longer points at CLI settings', async () => {
  const out = await claude([{ tool_name: 'WebSearch', tool_input: {} }], { result: '' });
  assert.equal(out.status, 'refused');
  assert.match(out.reason, /도구가 거절됐습니다: 웹 검색\(WebSearch\)/);assert.match(out.reason, /허용/);assert.doesNotMatch(out.reason, /CLI/);
  assert.match(render(out.reasonMsg, 'en'), /web search \(WebSearch\)/i);assert.doesNotMatch(render(out.reasonMsg, 'en'), /CLI/);
  assert.equal(toolDenied({ reason: out.reason }), true);
});
