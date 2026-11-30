import test from 'node:test';
import assert from 'node:assert/strict';
import { setLocale } from '../public/i18n/index.js';
import { assertEnglish, koreanLeft } from './helpers/i18n-english.js';
import { renderQuickOptions, renderRecent, renderSpecGoal, modelLine, PRESET_LABELS } from '../public/views/render-quick.js';
import { renderRoleLine, renderPlanLine, autoMark } from '../public/views/render-role-line.js';
import { renderRolesForm, renderRoleChangePanel, renderHandoff, summaryAbandonedNotice, STEP_LABELS } from '../public/views/render-roles.js';
import { workStatusStrip } from '../public/views/work-status-strip.js';
import { renderActivityPage, renderLiveCard } from '../public/views/render-activity.js';
import { renderManualBody, manualRequest, manualSuggestion } from '../public/views/render-manual.js';
import { renderRemoteReview } from '../public/views/render-remote-review.js';
import { goalsSummary, agentsSummary, devicesSummary } from '../public/views/render-home.js';
import { agentDisplayName, agentGroups, agentStateText } from '../public/shared/agent-names.js';
import { createManualController } from '../public/controllers/manual.js';
import { openConfirmedManual } from '../public/controllers/confirm-navigation.js';

// 목표 영역(goals)의 화면 조각을 영어로 그려 한글이 남지 않는지 본다. 자료는 ASCII다.
const english = run => { setLocale('en'); try { return run(); } finally { setLocale('ko'); } };
// shared/format.js의 상태·근거 이름과 시각은 이 영역 밖이라(한국어 그대로) 그 말만 가리고 본다.
async function withoutFormatWords(html) {
  const { labels, sources } = await import('../public/shared/format.js');
  const words = [...new Set([...Object.values(labels), ...Object.values(sources)])].filter(w => /[가-힣]/.test(w)).sort((a, b) => b.length - a.length);
  return words.reduce((out, w) => out.split(`>${w}<`).join('><').split(`>${w} · `).join('> · '), html).replace(/오전|오후/g, '');
}

test('quick start options, recent goals and the spec card are English', () => {
  const models = { claude: { models: [{ id: 'opus', label: 'Opus' }], efforts: ['low', 'medium', 'high', 'xhigh', 'max'], defaults: { lead: { model: 'opus', effort: 'high' }, actor: { model: 'opus', effort: 'low' }, reviewer: { model: 'opus', effort: 'max' } } }, codex: { models: [], efforts: [], defaults: {} } };
  const providers = [{ provider: 'claude', label: 'Claude Code', usable: true }, { provider: 'codex', label: 'Codex', usable: true }, { provider: 'antigravity', label: 'Antigravity', usable: true }];
  const options = { folders: ['/w/app'], completions: ['confirm', 'command', 'both'], minutes: [30, 60, 180], presets: ['solo', 'pair', 'review', 'lead'], models, workers: {}, canLead: { '/w/app': { claude: false, codex: true } } };
  const render = () => {
    const out = [];
    for (const preset of options.presets) {
      for (const provider of ['claude', 'codex']) out.push(renderQuickOptions(options, providers, { folder: '/w/app', provider, completion: 'confirm', minutes: 60, preset }));
    }
    out.push(renderQuickOptions({ ...options, folders: [] }, [], { preset: 'review' }),
      renderQuickOptions({ ...options, canLead: { '/w/app': { claude: false, codex: false } }, workers: { '/w/app': [{ id: 'w', name: 'worker' }] } }, providers, { folder: '/w/app', provider: 'claude', preset: 'lead' }),
      renderQuickOptions({ ...options, projectRoles: { preset: 'pair' } }, providers, {}), renderRecent(['fix login', '   ']),
      renderSpecGoal({ title: 'fix', preset: 'lead', minutes: 60, done: true, commandCandidate: 'npm test' }, { fromProject: true }), renderSpecGoal({ title: 'fix', preset: 'solo', minutes: 45 }),
      modelLine({ models: [], model: null }, 'codex'), modelLine({ models: [{ id: 'x' }], model: null, effort: 'medium' }, 'codex'), ...Object.values(PRESET_LABELS));
    return out.join('\n');
  };
  assertEnglish(render, /작업 방식/);
});

test('role line, role change form, panel and handoff are English', () => {
  const sessions = [{ id: 'a', name: 'lead', provider: 'claude', model: 'opus' }, { id: 'b', name: 'worker', provider: 'codex' }, { id: 'c', name: 'check' }];
  const autos = [null, { provider: true, model: true, worker: true, reviewerProvider: false, reviewerModel: false }, { provider: true, model: false, worker: false }, { project: true }];
  const catalog = { claude: { models: [{ id: 'opus', label: 'Opus' }], efforts: ['high'], defaults: {} }, codex: { models: [], efforts: [], defaults: {} } };
  const info = { hasReviewer: true, hasWorker: true, workers: [{ id: 'w', name: 'w1' }], intake: false, project: { roles: {} } };
  const render = () => {
    const out = [autoMark({ provider: true })];
    for (const rolesAuto of autos) {
      out.push(renderRoleLine({ sessionId: 'a', workerId: 'b', reviewerId: 'c', coordinatorId: 'a', rolesAuto }, sessions), renderRoleLine({ sessionId: 'a', reviewerId: 'c', rolesAuto }, sessions));
    }
    out.push(renderPlanLine({ lines: [{ key: 'main', label: 'Worker', provider: 'claude', isNew: true, readOnly: true, auto: { provider: true } }, { key: 'worker', label: 'Worker', auto: { who: true } }, { key: 'worker', label: 'Worker', auto: {} }, { key: 'main', label: 'Worker', auto: { project: true } }] }));
    const sel = { lead: { provider: 'codex' }, reviewer: { provider: 'claude' } };
    out.push(renderRolesForm({ catalog, sel: {}, info }), renderRolesForm({ catalog, sel, info }), renderRolesForm({ catalog, sel, info: { ...info, workers: [], intake: true } }),
      renderRolesForm({ catalog, sel: {}, info: { ...info, workers: [] } }),
      renderRolesForm({ catalog, sel, info: { idleConfig: true, project: { roles: { worker: {}, reviewer: {} } } } }),
      renderRolesForm({ catalog, sel: {}, info: { idleConfig: true, project: { roles: { preset: 'pair', worker: {} } } } }));
    const request = { lead: { provider: 'claude' }, reviewer: { provider: 'codex' }, worker: {} };
    for (const status of ['finishing', 'saving', 'rebinding', 'resuming', 'failed', 'cancelled', 'done']) {
      const roleChange = { id: 'x', status, request, finishedAt: 5, results: [{ outcome: 'held' }] };
      out.push(renderRoleChangePanel({ roleChange }, { now: 6 }), renderRoleChangePanel({ roleChange }, { now: 6, runs: [{ handoff: { changeId: 'x', to: {} } }] }));
    }
    out.push(renderHandoff({ handoff: { brief: 'memo', at: 1, from: { provider: 'claude' }, to: { provider: 'codex' }, pendingFor: ['a'] } }),
      summaryAbandonedNotice({ id: 's', state: 'unknown' }, [{ sessionId: 's', kind: 'handoff_summary', status: 'abandoned' }]), ...Object.values(STEP_LABELS));
    return out.join('\n');
  };
  assertEnglish(render, /역할 바꾸/);
});

const stripCases = () => {
  const project = { id: 'p', name: 'app' };
  const run = (over = {}) => ({ id: 'r', projectId: 'p', version: 1, goal: 'fix', status: 'waiting_result', startedAt: 1, createdAt: 1, sessionId: 's', ...over });
  const base = (over = {}) => ({ view: 'goals', selectedProject: 'p', state: { projects: [project], runs: [run()], deliveries: [], sessions: [] }, ...over });
  const withRun = (r, deliveries = [], over = {}) => base({ state: { projects: [project], runs: [r], deliveries, sessions: [] }, ...over });
  const out = [base({ programStopped: true }), base({ programStopped: true, stopConfirmed: false }), base({ programExiting: true }), base({ apiIssue: true }), base({ remoteOnly: true }),
    base({ view: 'home', decisionsFailed: true }), base({ selectedRun: 'none' }), base({ selectedProject: 'gone', decisionsFailed: true }), base({ decisionsPartial: true })];
  for (const status of ['blocked', 'awaiting_user', 'limit_reached', 'paused', 'skipped', 'stopped_hard', 'completed', 'cancelled', 'evaluating', 'ready', 'monitoring']) {
    for (const decisionsFailed of [false, true]) out.push(withRun(run({ status }), [], { decisionsFailed }));
    out.push(withRun(run({ status }), [], { selectedRun: 'r', receivedAt: 1, now: 2, decisions: [{ id: 'x', runId: 'r', options: [{}] }] }), withRun(run({ status }), [], { selectedRun: 'r', receivedAt: 1, now: 2 }));
  }
  out.push(withRun(run({ connectionCheck: 'running' })));
  for (const status of ['queued', 'running']) {
    for (const [kind, sessionId] of [['review', 's'], ['decision', 's'], ['resource_plan', 's'], ['work', 'v'], ['work', 's']]) out.push(withRun(run({ reviewerId: 'v' }), [{ id: 'd', runId: 'r', version: 1, kind, sessionId, status }]));
  }
  out.push(withRun(run({ status: 'awaiting_user', decisionNotice: { status: 'pending', deliveryId: 'd' } }), [{ id: 'd', runId: 'r', version: 1, kind: 'decision', status: 'queued' }]));
  out.push(base({ state: { projects: [{ ...project, completion: { status: 'verified' } }], runs: [] } }), base({ state: { projects: [project], runs: [] }, decisionsFailed: true }),
    base({ view: 'intake', intakeProject: 'p', decisionsFailed: true, state: { projects: [{ ...project, intake: { status: 'waiting' } }], runs: [] } }),
    base({ selectedProject: 'unassigned', state: { projects: [], runs: [run({ projectId: null, goal: '' })] } }));
  return out;
};

test('the current-work strip is English in every state, and the queued role labels read as before in Korean', () => {
  const render = () => stripCases().map(input => workStatusStrip(input)).filter(Boolean).map(r => `<b>${r.label}</b><i>${r.text}</i>`).join('\n');
  const korean = render();
  for (const label of ['독립 리뷰 대기 중', '총괄 판단 대기 중', '공유 하드웨어 계획 확인 대기 중', '리뷰 대기 중', '실행 대기 중', '독립 리뷰 중', '공유 하드웨어 계획 확인 중', '사용자 확인이 필요해 멈춤', '건너뜀']) {
    assert.ok(korean.includes(`<b>${label}</b>`), label);
  }
  assertEnglish(render, /프로그램 종료/);
});

test('activity, result check, remote review, home lines and agent names are English', () => {
  const items = ['request', 'reply', 'problem', 'auto', 'decision', 'event', 'odd'].map((kind, i) => ({ id: String(i), at: 1000 + i, kind, text: 'text', detail: i % 2 ? 'more' : '', deliveryId: i % 2 ? null : 'd' }));
  const run = { id: 'r', version: 1, iteration: 1, lastDeliveryId: 'd', goal: 'fix', changedFiles: ['a.js'], criteria: [{ id: 'c', label: 'ok', type: 'manual', status: 'pending', evidence: [{ detail: 'seen', hash: 'abc' }] }, { id: 'e', label: 'two', status: 'passed' }, { id: 'f', label: 'three' }] };
  const notice = { ...run, decisionRequested: '1:1:0:d', decisionNotice: { status: 'ready', reason: 'why', recommendation: 'do' } };
  const delivery = { id: 'd', runId: 'r', result: 'x '.repeat(30000) };
  const packet = { criteria: [{ label: 'a', status: 'odd', evidence: [{ source: 'manual', passed: true, detail: 'ok', detailIntegrity: { kind: 'default' } }, { source: 'actor', detail: 'no' }, { source: 'reviewer', detail: 'r' }, { source: 'zz', detail: 'z' }] }, { label: 'b', status: 'odd' }], result: 'done', goal: 'g' };
  const state = { projects: [{ id: 'p', name: 'app', intake: { lead: { sessionId: 'l' } } }], sessions: [] };
  state.sessions = [{ id: 'l', createdFor: 'p', role: 'coordinator', provider: 'claude' }, { id: 'h', createdFor: 'p', role: 'coordinator', chatFor: 'p', provider: 'claude' }, { id: 'n', name: 'free' }];
  const render = () => [renderActivityPage({ id: 'p', name: 'app' }, { items }), renderActivityPage({ id: 'p', name: 'app', autopilot: { next: 'later' } }, { failed: true }), renderActivityPage(null),
    renderLiveCard({ id: 'p', autopilot: { next: 'later' } }, { items }),
    renderManualBody({ run, criterion: run.criteria[0], deliveries: [delivery], report: { summary: 's' }, artifacts: [{ id: 'f', name: 'n' }], readError: true }), renderManualBody({ run, criterion: run.criteria[0] }), renderManualBody({}),
    manualSuggestion(notice), manualSuggestion(run), manualSuggestion({ ...run, criteria: [{ type: 'command', label: 'unit', status: 'failed' }] }),
    manualRequest({ approve: true }).error, manualRequest({ approve: true, seenChecked: true }).error, manualRequest({ approve: false }).error,
    renderRemoteReview(packet, { sourceName: 'lab-box', projectName: 'app' }), renderRemoteReview(null),
    ...[goalsSummary([], []), goalsSummary([], [{ id: 'p' }]), goalsSummary([{ status: 'paused' }, { status: 'ready', connectionCheck: 'running' }], [{ id: 'p' }]), goalsSummary([], [], 1),
      agentsSummary([]), agentsSummary([{ state: 'idle' }]), agentsSummary([{ state: 'unknown' }]), devicesSummary(null), devicesSummary({ host: { devices: [1] } }), devicesSummary({ client: { phase: 'joined' } })].flatMap(s => [s.line, s.button]),
    ...state.sessions.map(s => agentDisplayName(s, state)), agentDisplayName({ id: 'm', createdFor: 'q', role: 'actor' }, { projects: [{ id: 'q' }], sessions: [] }),
    ...agentGroups(state.sessions, state).map(g => g.title), agentStateText('odd'), agentStateText('idle')].join('\n');
  assert.match(render(), /에이전트의 마지막 결과/);
  // 회신 요약 블록의 「자동 발췌」 안내는 views/reply-summary.js(다른 영역)라 빼고 본다.
  const excerpt = '에이전트가 요약을 쓰지 않아 앞부분을 발췌했습니다.';
  assert.deepEqual(english(() => koreanLeft(render())).filter(part => part !== excerpt), []);
});

function element(extra = {}) {
  return { dataset: {}, hidden: false, disabled: false, innerHTML: '', textContent: '', value: '', title: '', setAttribute() {}, addEventListener() {}, append() {}, querySelector: () => null, querySelectorAll: () => [], classList: { toggle() {} }, ...extra };
}
function browser(t, nodes = {}) {
  const names = ['document', 'location', 'sessionStorage', 'window'];
  const before = names.map(n => [n, Object.getOwnPropertyDescriptor(globalThis, n)]);
  t.after(() => { for (const [n, d] of before) { if (d) Object.defineProperty(globalThis, n, d); else delete globalThis[n]; } });
  globalThis.document = { activeElement: null, addEventListener() {}, querySelector: s => nodes[s] ?? null, querySelectorAll: () => [], createElement: () => element() };
  globalThis.location = { hash: '', pathname: '/', search: '' };
  globalThis.sessionStorage = { getItem: () => null, setItem() {}, removeItem() {} };
  globalThis.window = { addEventListener() {}, location: globalThis.location };
}

test('the goal screen, remote goal cards, criterion editor, timer and status line are English', async t => {
  const nodes = {};
  browser(t, nodes);
  const { ui } = await import('../public/ui.js');
  const keys = ['state', 'selectedRun', 'selectedProject', 'currentView', 'stateAt', 'remoteOnly', 'programStopped', 'programExiting', 'apiIssue', 'sseIssue', 'decisions', 'decisionsFailed', 'editorSeq'];
  const saved = Object.fromEntries(keys.map(k => [k, ui[k]]));
  t.after(() => Object.assign(ui, saved));
  const { renderRun, addCriterion, updateTaskMode } = await import('../public/views/run.js');
  const { remoteCards } = await import('../public/views/render-remote-cards.js');
  const { syncGoalTimer } = await import('../public/views/goal-timer.js');
  const { currentWorkStatus } = await import('../public/views/sync-work-status.js');

  const goal = over => ({ id: 'r', version: 1, status: 'blocked', projectId: 'p', sessionId: 's', reviewerId: 'v', goal: 'fix', reason: 'why', iteration: 1, messages: 1, noProgress: 0, limits: { iterations: 3, messages: 5, noProgress: 2, durationMs: 3600000 },
    nudge: { enabled: true, intervalMs: 60000, sends: 0, maxSends: 1, lastDecision: 'none' }, criteria: [{ id: 'c', label: 'ok', type: 'manual', status: 'pending', evidence: [] }, { id: 'd', label: 'two', type: 'file', status: 'failed', evidence: [{ source: 'file', detail: 'x', passed: false, version: 1 }, { source: 'file', detail: 'y', passed: true, version: 1 }] }], ...over });
  const sessions = [{ id: 's', name: 'worker', provider: 'gemini', state: 'disconnected', mode: 'read-only', authMode: 'api' }, { id: 'v', name: 'check', provider: 'gemini', state: 'disconnected' }];
  const screen = element();
  nodes['#run-detail'] = screen;
  const draw = (run, shown = sessions) => {
    Object.assign(ui, { state: { runs: [run], sessions: shown, deliveries: [], events: [] }, selectedRun: 'r' });
    delete screen.dataset.html;renderRun();return screen.innerHTML;
  };
  const screens = () => [draw(goal({ connectionCheck: 'failed' })), draw(goal({ connectionCheck: 'running', workMode: 'general', delegateDecisions: true })),
    draw(goal({ status: 'ready', lastDeliveryId: 'x', nudge: { enabled: false, intervalMs: 0, sends: 0, maxSends: 0 } }), [{ ...sessions[0], state: 'terminal', nativeId: 'n' }, { ...sessions[1], nativeId: 'm' }]),
    draw(goal({ status: 'completed' }))].join('\n');
  assert.match(screens(), /완료 조건과 검증 기록/);
  // 다른 영역의 조각(전체 검증 기록 접힘, 터미널 버튼)은 빼고 본다.
  const own = html => html.replace(/<button[^>]*>이전 기록 더 보기<\/button>/g, '').replace(/<details data-k="criterion:[\s\S]*?<\/details>/g, '').replace(/<p><button[^>]*data-terminal[\s\S]*?<\/p>/g, '');
  const goals = await withoutFormatWords(own(english(screens)));
  assert.deepEqual(koreanLeft(goals), []);

  const peer = { id: 'peer0001', name: 'gpu-box', receivedAt: 1, snapshot: { sessions: [], projects: [{ id: 'proj0001', name: 'app', paused: true, runs: [goal({ criteria: [{ label: 'ok', status: 'passed' }] })] }, { id: 'proj0002', name: 'empty', runs: [] }] } };
  const cards = () => [remoteCards(peer), remoteCards({ ...peer, stale: true, receivedAt: null })].join('\n');
  assert.match(cards(), /읽기 전용/);
  assert.deepEqual(koreanLeft(await withoutFormatWords(english(cards))), []);

  const editor = [];
  const fields = Object.fromEntries(['file', 'command', 'numeric', 'manual', 'actor', 'reviewer'].map(type => [type, element()]));
  nodes['#criteria-editor'] = element({ append: el => editor.push(el) });
  nodes['#work-mode'] = element({ value: 'general' });nodes['#goal-form'] = element();nodes['#task-agent-label'] = element();
  const { criterionFields } = await import('../public/views/run.js');
  const form = () => {
    const out = [];
    globalThis.document.createElement = () => element({ querySelector: s => (s === '.editor-detail' ? fields.file : { value: 'file' }) });
    ui.editorSeq = 0;addCriterion();out.push(editor.at(-1).innerHTML);
    for (const [type, detail] of Object.entries(fields)) { criterionFields({ querySelector: s => (s === '.editor-detail' ? detail : { value: type }) });out.push(detail.innerHTML); }
    ui.state = null;
    for (const mode of ['general', 'collab']) { nodes['#work-mode'].value = mode;updateTaskMode();out.push(nodes['#task-agent-label'].textContent); }
    return out.join('\n');
  };
  assertEnglish(form, /확인 방법/);

  const output = element(), button = element(), reason = element();
  nodes['[data-goal-timer]'] = element({ dataset: { goalTimer: 'r' }, querySelector: s => (s === '[data-goal-time-left]' ? output : s === '[data-add-goal-time]' ? button : reason) });
  const timers = () => {
    const out = [], read = () => { syncGoalTimer();out.push(output.textContent, reason.textContent, button.title); };
    output.textContent = reason.textContent = button.title = '';      // 앞선 언어로 쓴 글이 남지 않게
    Object.assign(ui, { state: { runs: [], deliveries: [] }, stateAt: Date.now() });read();
    for (const status of ['completed', 'cancelled', 'limit_reached', 'blocked', 'skipped', 'stopped_hard', 'paused', 'awaiting_user', 'waiting_result', 'odd']) {
      for (const over of [{}, { startedAt: null }]) {
        for (const flags of [{}, { remoteOnly: true }, { programStopped: true }, { stateAt: 1 }]) {
          Object.assign(ui, { state: { runs: [goal({ status, startedAt: 1, ...over })], deliveries: [], runInfo: { r: { elapsedMs: 1000 } } }, stateAt: Date.now(), remoteOnly: false, programStopped: false, programExiting: false, apiIssue: false, sseIssue: false, ...flags });read();
        }
      }
    }
    ui.state.runs = [goal({ limits: { durationMs: 86400000 }, startedAt: 1 })];ui.stateAt = Date.now();read();
    return out.join('\n');
  };
  assert.match(timers(), /30분을 추가/);
  assertEnglish(timers, /일시정지/);

  // 현재 작업 줄의 방해금지 덧씌움(항목 이름과 단계는 shared/quiet-labels.js라 이 영역 밖).
  const quiet = transition => {
    Object.assign(ui, { state: { projects: [{ id: 'p', name: 'app', quietMode: { enabled: true, state: 'running' }, quietTransition: transition, quietLoop: transition ? undefined : { kind: 'unknown', stage: 'odd' } }], runs: [goal({ status: 'waiting_result' })], sessions: [], deliveries: [] },
      currentView: 'goals', selectedProject: 'p', selectedRun: 'r', decisions: { items: [] }, decisionsFailed: false, apiIssue: false, sseIssue: false, stateAt: Date.now(), programStopped: false, programExiting: false, remoteOnly: false });
    return currentWorkStatus();
  };
  assert.equal(quiet({}).label, '방해금지 · 전환 중');
  english(() => {
    assert.deepEqual(koreanLeft(Object.values(quiet({})).filter(v => typeof v === 'string').join('\n')), []);
    assert.match(quiet(undefined).text, /^The Coordinator is reviewing: decision · /);
  });
});

test('the result check window messages and the stale decision notice are English', async () => {
  const messages = async () => {
    const out = [], body = { set textContent(v) { out.push(v); }, innerHTML: '' }, dialog = { open: true, close() {}, showModal() {}, addEventListener() {}, removeEventListener() {} };
    const run = { id: 'r', version: 1, lastDeliveryId: 'd', status: 'awaiting_user', criteria: [{ id: 'c', type: 'manual' }] };
    const open = async (over, reply) => {
      const ui = { state: { runs: [{ ...run, ...over }], deliveries: over.deliveries ?? [] }, selectedRun: 'r', currentView: 'goals' };
      const controller = createManualController({ document: { addEventListener() {}, removeEventListener() {}, querySelectorAll: () => [] }, ui, $: s => (s === '#manual-dialog' ? dialog : s === '#manual-body' ? body : null), api: async () => reply(), toast() {}, refresh() {}, identity: () => 'a', manualRequest, manualSuggestion, renderManualBody });
      await controller.openManual('c');controller.dispose();
    };
    await open({ lastDeliveryId: null }, () => ({}));
    await open({ decisionNotice: { status: 'pending', deliveryId: 'x' }, deliveries: [{ id: 'x', runId: 'r', version: 1, kind: 'decision', status: 'running' }] }, () => ({}));
    await open({}, () => ({ delivery: { id: 'other' } }));
    await open({}, () => { throw Error('down'); });
    await openConfirmedManual({ decisions: { items: [] } }, 'x', { toast: m => out.push(m), refresh: async () => {} });
    return out.join('\n');
  };
  assert.match(await messages(), /결과를 읽지 못했습니다/);
  setLocale('en');
  try { assert.deepEqual(koreanLeft(await messages()), []); } finally { setLocale('ko'); }
});
