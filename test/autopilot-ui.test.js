import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { mkdir, mkdtemp, realpath, readFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { Store } from '../src/core/store.js';
import { Engine } from '../src/engine.js';
import { CliAdapters } from '../src/agents/adapters.js';
import { startServer } from '../src/web/server.js';
import { renderAutopilotCard, hasAutoValues } from '../public/views/render-autopilot.js';
import { renderSetupForm } from '../public/views/render-intake.js';

// WO-14 화면: 자동 진행 카드(순수 함수), 설정 카드의 진행 방식 칸, 모드·멈추기·이어서·예산 경로.
const lead = { provider: 'claude', model: 'opus', effort: 'high' };
const base = (ap, intake = {}) => ({ id: 'p1', intake: { status: 'confirmed', sources: {}, ...intake }, autopilot: { mode: 'auto', steps: 3, calls: 1,
  started: 2, budget: { rounds: 5, goals: 3, minutes: 360 }, budgetBase: { goals: 0, rounds: 0, at: 0 }, ...ap } });

test('the card shows the stage, the next intervention point and a stop button; stopped shows the reason and resume; step mode offers auto', () => {
  const running = renderAutopilotCard(base({ stage: '목표 실행 중: 업로드', next: '결과를 확인하고 승인하세요' }));
  assert.match(running, /목표 실행 중: 업로드/);
  assert.match(running, /다음 개입 지점: 결과를 확인하고 승인하세요/);
  assert.match(running, /data-auto-action="stop"/);
  assert.match(running, /예산: 자동 질문 회차 0\/5회 · 자동 목표 2\/3개 · 누적 시간 상한 360분/);
  assert.match(running, /data-auto-action="budget"/);
  assert.match(running, /안전한 명령은 묻지 않고|안전한 명령|읽기·조회/);
  assert.match(running, /자동 단계 3회 · 에이전트 요청\/전달 1건 · 토큰 미측정 · 자동으로 시작한 목표 2개/);
  const stopped = renderAutopilotCard(base({ stopped: { reason: '3번 연속 실패했습니다', hint: '이어서 자동 진행을 누르세요' } }));
  assert.match(stopped, /3번 연속 실패했습니다/);
  assert.match(stopped, /data-auto-action="resume"/);
  assert.equal(stopped.includes('data-auto-action="stop"'), false);
  assert.match(renderAutopilotCard(base({ budget: null })), /예산: 상한 없음/);
  const step = renderAutopilotCard(base({ mode: 'step' }));
  assert.match(step, /data-auto-action="auto"/);
  assert.match(step, /단계마다 확인/);
  assert.match(renderAutopilotCard(base({ nightHold: true })), /밤\(서버 컴퓨터 시간 00–07시\)에는 새 목표를 시작하지 않고/);
  assert.equal(renderAutopilotCard({ id: 'p', intake: { status: 'setup' }, autopilot: { mode: 'auto' } }), '', 'nothing before the setup is done');
  assert.equal(renderAutopilotCard({ id: 'p', intake: { status: 'confirmed' } }), '', 'projects without autopilot show nothing');
});

test('auto-filled values get the confirmed notice with a way back; texts are escaped', () => {
  const sources = { scope_in: { kind: 'answer', auto: true } };
  assert.equal(hasAutoValues({ sources }), true);
  assert.equal(hasAutoValues({ sources: { scope_in: { kind: 'answer' } } }), false);
  const html = renderAutopilotCard(base({}, { sources }));
  assert.match(html, /data-auto-notice[^>]*>확정됨 — 자동이 채운 값이 있습니다/);
  assert.match(html, /data-open-intake="p1"/);
  assert.equal(renderAutopilotCard(base({}, { sources: {} })).includes('data-auto-notice'), false);
  assert.equal(renderAutopilotCard(base({ mode: 'step' }, { sources })).includes('data-auto-notice'), false);
  const bad = renderAutopilotCard(base({ stopped: { reason: '<img src=x onerror=1>', hint: '<b>h</b>' } }));
  assert.equal(bad.includes('<img'), false);
  assert.equal(bad.includes('<b>h'), false);
});

test('the setup card has the progress-mode choice with auto selected by default, and the client sends it', async () => {
  const html = renderSetupForm({ id: 'intake:p1:setup', projectId: 'p1', setup: { local: true, folders: [], names: {} } }, {});
  assert.match(html, /<select data-setup-field="mode"[^>]*><option value="auto" selected>자동 진행/);
  assert.match(html, /<option value="step">단계마다 확인/);
  const project = await readFile(new URL('../public/views/intake-setup.js', import.meta.url), 'utf8');
  assert.match(project, /mode: values\.mode, roles: values\.roles/);
});

test('the autopilot route sets the mode, stops, resumes and sets a budget, records who did it, and refuses bad input', async t => {
  const root = await realpath(await mkdtemp(path.join(os.tmpdir(), 'roundtable-autoui-'))), folder = path.join(root, 'w');
  await mkdir(folder);
  const adapters = new CliAdapters();
  adapters.diagnose = async ({ provider }) => ({ provider, canTest: true, checks: ['installed', 'cwd', 'login', 'auth',
    'trust'].map(name => ({ id: name, status: 'ready' })) });
  const store = new Store(), engine = new Engine(store, { adapters });
  engine.dataDir = path.join(root, 'data');
  const web = await startServer({ store, engine, port: 0, defaultCwd: root, onDiagnostic: () => {} });
  t.after(async () => { web.close(); await engine.shutdown(); store.close(); });
  const project = engine.startIntakeSetup({ requirement: '사진 앨범 앱의 업로드 오류를 고쳐 주세요.' });
  await engine.finishIntakeSetup(project.id, { lead, folder, roles: { workMode: 'solo' } }, { defaultCwd: folder });
  const call = payload => new Promise((resolve, reject) => {
    const data = JSON.stringify(payload);
    const req = http.request(`${web.origin}/api/projects/${project.id}/autopilot`, { method: 'POST', headers: { Authorization: `Bearer ${web.adminToken}`,
      'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(data) } }, res => {
      const parts = [];
      res.on('data', c => parts.push(c));
      res.on('end', () => resolve({ status: res.statusCode, json: JSON.parse(Buffer.concat(parts).toString() || 'null') }));
    });
    req.on('error', reject);
    req.end(data);
  });
  assert.equal((await call({ action: 'stop' })).json.autopilot.stopped.reason, '사용자가 멈췄습니다.');
  assert.equal((await call({ action: 'resume' })).json.autopilot.stopped, null);
  assert.equal((await call({ action: 'mode', mode: 'step' })).json.autopilot.mode, 'step');
  assert.equal((await call({ action: 'budget', budget: { goals: 2 } })).json.autopilot.budget.goals, 2);
  assert.equal((await call({ action: 'budget', budget: null })).json.autopilot.budget, null);
  assert.equal((await call({ action: 'budget' })).status, 400, 'a budget request without a value is refused (only an explicit null turns it off)');
  assert.equal((await call({ action: 'budget', budget: 'x' })).status, 400);
  assert.equal((await call({ action: 'stop', by: 'public' })).json.autopilot.stopped.reason.length > 0, true);
  assert.equal(store.get('projects', project.id).autopilot.log.at(-1).by, 'local', 'a body field never sets who did it');
  await call({ action: 'resume' });
  assert.equal((await call({ action: 'mode', mode: 'bogus' })).status, 400);
  assert.equal((await call({ action: 'nope' })).status, 400);
  assert.equal((await call({ action: 'resume' })).status, 409, 'not stopped');
  const log = store.get('projects', project.id).autopilot.log;
  assert.ok(log.filter(e => e.by !== 'auto').length >= 5 && log.every(e => e.by === 'local'), 'every action is recorded as local');
  const source = await readFile(new URL('../src/web/server.js', import.meta.url), 'utf8');
  assert.equal(/PUBLIC_BLOCKED = \[[^\]]*autopilot/s.test(source), false, 'the autopilot route stays open on the public address (stopping must always work)');
});

// ---- 목표 상자 안의 에이전트 칩과 상태(2026-10-20) ----
import { agentChips, agentState, idleSessions, renderAgentChips, renderIdleSessions } from '../public/views/render-status.js';
const sess = (id, extra = {}) => ({ id, name: `labproj-${id}`, provider: 'codex', model: 'gpt-6-luna', effort: 'medium', state: 'idle', ...extra });

test('the agent state mixes the session state with the goal\'s open deliveries: running turn is green, resting is grey, uncertain or unusable is red', () => {
  assert.deepEqual(agentState(sess('a'), []), { tone: 'wait', label: '대기 중' });
  assert.deepEqual(agentState(sess('a', { state: 'working' }), []), { tone: 'run', label: '진행 중' });
  assert.deepEqual(agentState(sess('a'), [{ sessionId: 'a', status: 'running' }]), { tone: 'run', label: '진행 중' });
  assert.deepEqual(agentState(sess('a'), [{ sessionId: 'a', status: 'claimed' }]), { tone: 'run', label: '진행 중' });
  assert.deepEqual(agentState(sess('a'), [{ sessionId: 'a', status: 'uncertain' }]), { tone: 'stop', label: '멈춤' });
  assert.deepEqual(agentState(sess('a'), [{ sessionId: 'a', status: 'not_sent' }]), { tone: 'stop', label: '멈춤' });
  assert.deepEqual(agentState(sess('a', { state: 'unknown' }), []), { tone: 'stop', label: '멈춤' });
  assert.deepEqual(agentState(sess('a', { state: 'approval_required' }), []), { tone: 'stop', label: '멈춤' });
  assert.deepEqual(agentState(undefined, []), { tone: 'stop', label: '멈춤' }, 'a deleted session is a stopped one');
  assert.deepEqual(agentState(sess('a'), [{ sessionId: 'b', status: 'uncertain' }]), { tone: 'wait', label: '대기 중' },
    'another agent\'s delivery does not count');
});

test('a goal box lists its own agents as chips (lead, executor, reviewer) with the state of each; sessions of other goals are not in it; texts are escaped',
  () => {
  const sessions = [sess('w', { name: 'labproj-4' }), sess('r', { name: '<b>review</b>', state: 'working' }), sess('l', { name: 'labproj-1', model: null }),
    sess('x')];
  const run = { id: 'run1', sessionId: 'l', workerId: 'w', reviewerId: 'r' };
  const chips = agentChips(run, { sessions, deliveries: [{ runId: 'run1', sessionId: 'w', status: 'running' },
    { runId: 'other', sessionId: 'l', status: 'uncertain' }] });
  assert.deepEqual(chips.map(c => [c.role, c.name, c.label]), [['총괄', 'labproj-1', '대기 중'], ['실행', 'labproj-4', '진행 중'], ['리뷰', '<b>review</b>', '진행 중']]);
  const html = renderAgentChips(run, { sessions, deliveries: [] });
  assert.match(html, /<span class="agent-chip wait"[^>]*><span class="agent-state">대기 중<\/span> <strong>총괄<\/strong> · labproj-1 · 공급자 기본/);
  assert.match(html, /agent-chip run[^>]*><span class="agent-state">진행 중<\/span> <strong>리뷰<\/strong> · &lt;b&gt;review&lt;\/b&gt;/);
  assert.equal(html.includes('labproj-x'), false, 'an unrelated session is not listed');
  assert.deepEqual(agentChips({ id: 'solo', sessionId: 'w' }, { sessions }).map(c => c.role), ['실행'], 'a solo goal has one executor chip');
  const marked = renderAgentChips({ ...run, rolesAuto: { project: true } }, { sessions, deliveries: [] });
  assert.match(marked, /title="접수에서 정함"[^>]*>[\s\S]*<small class="agent-mark">접수에서 정함<\/small>/, 'how the agent was chosen stays visible on the chip');
  assert.match(renderAgentChips({ ...run, rolesAuto: { provider: false, model: false, reviewerProvider: true, reviewerModel: true, worker: true } },
    { sessions, deliveries: [] }),
    /직접 선택/);
  assert.equal(renderAgentChips(null, {}), '');
});

test('sessions that no open goal holds are folded into one waiting-sessions line; ended goals release theirs', () => {
  const sessions = [sess('a', { createdFor: 'p1' }), sess('b', { createdFor: 'p1' }), sess('c', { createdFor: 'other' }), sess('d')];
  const runs = [{ id: 'r1', projectId: 'p1', status: 'monitoring', sessionId: 'a' }, { id: 'r0', projectId: 'p1', status: 'completed', sessionId: 'd' }];
  assert.deepEqual(idleSessions('p1', runs, sessions).map(s => s.id), ['b', 'd'], 'a is held by the open goal, c belongs to another project');
  assert.match(renderIdleSessions(idleSessions('p1', runs, sessions)), /대기 중 에이전트 2개/);
  assert.equal(renderIdleSessions([]), '');
});
