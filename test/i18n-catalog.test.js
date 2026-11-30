import test from 'node:test';
import assert from 'node:assert/strict';
import { readdir, readFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { CATALOGS, setLocale, t } from '../public/i18n/index.js';
import { FORBIDDEN, capitalizedMidSentence } from '../public/i18n/en/glossary.js';
import { koreanLines, BASELINE } from '../scripts/dev/i18n-count.mjs';
import { renderRunCards, renderChecklist, startChecklist, renderRemoteOverview, banner, readyLine, renderRecent, partialDecisionsLine } from '../public/views/render-home-view.js';
import { renderHomeNoAgent } from '../public/views/render-agents.js';
import { homeCards, renderWorkCards, renderWorkRecent, renderWorkSummary, workSummary } from '../public/views/work-summary.js';
import { goalStatus, intakeStatus, renderStatusBadge, renderAgentChips, nowLine } from '../public/views/render-status.js';
import { renderHomeAttach, renderAttachPanel, fileProblem } from '../public/views/render-attachments.js';
import { renderSetupForm, renderLeadSelection } from '../public/views/render-intake-lead.js';
import { renderSetupRoles } from '../public/views/render-setup-roles.js';
import { renderDetect } from '../public/views/render-agents.js';
import { modelHelp, modelPlaceholder, modelStatus, providerCaution } from '../public/views/render-model-hint.js';
import { modelField, modelFieldFooter } from '../public/views/render-model-field.js';
import { AGENT_STATE_NAMES, ACCESS_KIND_NAMES, accessKindName, providerNote, offReasonHint } from '../public/shared/labels.js';
import { renderIntakeCard, INTAKE_STATUS } from '../public/views/render-intake.js';
import { renderIntakePage } from '../public/views/render-intake-page.js';
import { sessionBoxes, renderSessionBoxes, remoteSessionBoxes, renderRemoteSessionBoxes, projectPauseSummary, pauseBanner, checkpointRows, renderCheckpoint, renderResumeResults, pauseMemoText, handoffTemplate } from '../public/views/render-project.js';
import { renderRoundtableSeats, renderIdeExplorer, renderIdeStatusbar } from '../public/views/render-ide-shell.js';

const root = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'public');
const walk = async dir => (await Promise.all((await readdir(dir, { withFileTypes: true })).map(e => e.isDirectory() ? walk(path.join(dir, e.name)) : e.name.endsWith('.js') ? [path.join(dir, e.name)] : []))).flat();
const HANGUL = /[가-힣]/;
const sample = value => (typeof value === 'function' ? value(2, 'b', 'c', 'd') : value);
const slots = value => (typeof value === 'string' ? [...value.matchAll(/\{(\d+)\}/g)].map(m => m[1]).sort().join() : null);

test('Korean and English catalogs have the same keys and slots; English has no Korean and keeps the fixed terms', () => {
  assert.deepEqual(Object.keys(CATALOGS.en).sort(), Object.keys(CATALOGS.ko).sort());
  for (const [key, en] of Object.entries(CATALOGS.en)) {
    const ko = CATALOGS.ko[key];
    if (typeof en === 'string' && typeof ko === 'string') assert.equal(slots(en), slots(ko), key);
    assert.doesNotMatch(String(sample(en)), HANGUL, key);
    for (const [word, instead, except] of FORBIDDEN) if (!except?.includes(key)) assert.doesNotMatch(String(sample(en)), word, `${key}: use ${instead}`);
    assert.deepEqual(capitalizedMidSentence(sample(en)), [], `${key}: common nouns are lower case inside a sentence`);
  }
});

test('common nouns capitalised inside a sentence are caught, sentence starts and fixed names are not', () => {
  for (const bad of ['No Agent is ready', 'Start your first Project', 'check the Work folder', 'Pick a Goal']) assert.ok(capitalizedMidSentence(bad).length, bad);
  for (const fine of ['Projects', 'Work folder', 'Done. Goals follow', 'Devices · Agents ready: 2', 'Agents of the Round Table', 'Choose a Coordinator in Quiet Mode']) assert.deepEqual(capitalizedMidSentence(fine), [], fine);
});

test('every key the screen asks for exists, and the fixed texts in index.html equal the Korean catalog', async () => {
  const used = [];
  for (const file of (await walk(root)).filter(f => !/[\\/]i18n[\\/]/.test(f))) for (const m of (await readFile(file, 'utf8')).matchAll(/\bt\('([a-z]+\.[A-Za-z0-9.]+)'/g)) used.push(m[1]);
  const html = await readFile(path.join(root, 'index.html'), 'utf8');
  for (const m of html.matchAll(/data-i18n="([^"]+)"[^>]*>([^<]*)</g)) { used.push(m[1]); assert.equal(m[2], CATALOGS.ko[m[1]], m[1]); }
  for (const m of html.matchAll(/<[a-z0-9]+[^>]*data-i18n-attr="([^"]+)"[^>]*>/g)) {
    for (const pair of m[1].split(';')) {
      const [name, key] = pair.split(':');used.push(key);
      assert.equal(new RegExp(`\\s${name}="([^"]*)"`).exec(m[0])?.[1], CATALOGS.ko[key], `${name} ${key}`);
    }
  }
  assert.ok(used.length > 40);
  assert.deepEqual(used.filter(key => !(key in CATALOGS.ko)), []);
});

test('Korean text left outside the catalog only goes down', async () => {
  const now = await koreanLines(), base = JSON.parse(await readFile(BASELINE, 'utf8'));
  const grown = Object.entries(now).filter(([file, n]) => n > (base[file] ?? 0)).map(([file, n]) => `${file} ${base[file] ?? 0} → ${n}`);
  assert.deepEqual(grown, [], '새 문구는 public/i18n 카탈로그에 넣으세요(옮긴 뒤에는 node scripts/dev/i18n-count.mjs --write)');
});

test('the translated home pieces show no Korean in English, and stay Korean by default', () => {
  const render = () => [
    renderRunCards({ runs: [{ id: 'r', status: 'completed_not', projectId: 'p', sessionId: 's', goal: 'fix login', createdAt: 1, limits: { durationMs: 3600000 } }], projects: [{ id: 'p', name: 'app' }], sessions: [] }),
    renderChecklist(startChecklist({ sessions: [], runs: [], devices: null })),
    renderRemoteOverview([{ name: 'box', lastError: 'x' }]), banner(1), banner(3), readyLine({ sessions: [] }), partialDecisionsLine(['a']),
    renderRecent([{ projectId: 'p', name: 'app', result: 'done' }]),
    renderHomeNoAgent([{ provider: 'codex', label: 'Codex', state: 'not-installed', usable: false }]),
  ].join('\n');
  assert.match(render(), /결정 대기 3건/);
  setLocale('en');
  try {
    assert.equal(t('home.banner', 1), '1 decision waiting · open');
    const html = render();
    assert.deepEqual(html.split(/<[^>]+>/).filter(part => HANGUL.test(part)), []);
  } finally { setLocale('ko'); }
});

test('home work cards, status badges, seats and the status bar are English for every goal and intake state', () => {
  const run = (status, extra = {}) => ({ id: status, seq: 1, status, projectId: 'p', sessionId: 's', goal: 'fix login', createdAt: 1, version: 1, criteria: [], ...extra });
  const runs = ['completed', 'cancelled', 'limit_reached', 'blocked', 'awaiting_user', 'skipped', 'stopped_hard', 'pausing', 'paused', 'waiting_result', 'waiting_review', 'evaluating', 'monitoring', 'odd'].map(x => run(x));
  const sessions = [{ id: 's', name: 'worker', provider: 'claude', state: 'idle', transport: 'managed' }];
  const intakes = ['setup', 'asking', 'waiting', 'confirming', 'review', 'failed'].map(status => ({ id: status, name: status, intake: { status } }));
  const confirmed = [{ goalsRequest: {} }, { goalChoices: [{ status: 'starting' }] }, { goalChoices: [{ status: 'proposed' }] }, {}].map((extra, i) => ({ id: 'c' + i, name: 'c', intake: { status: 'confirmed', ...extra } }));
  const render = () => {
    const out = [];
    for (const r of runs) {
      const state = { projects: [{ id: 'p', name: 'app' }], runs: [r], sessions, deliveries: [{ runId: r.id, version: 1, sessionId: 's', status: 'running', kind: 'work', createdAt: 1 }], decisions: [], receivedAt: Date.now() };
      for (const deliveries of [[], state.deliveries, [{ runId: r.id, sessionId: 's', status: 'uncertain' }], [{ runId: r.id, sessionId: 's', status: 'queued', id: 'q' }]]) {
        out.push(renderStatusBadge(goalStatus(r, { deliveries, sessions })), nowLine(r, { sessions, deliveries }).text);
      }
      out.push(renderWorkCards(state), renderWorkSummary(state.projects[0], state), renderWorkRecent(state), renderAgentChips(r, state),
        renderRoundtableSeats(state, 'p'), renderRoundtableSeats({ ...state, runs: [], sessions: [] }, 'p'),
        renderRoundtableSeats({ ...state, capacity: { claude: { available: true, at: Date.now(), windows: [{ type: 'seven_day', label: '7d', used: 0.95, resetsAt: Date.now(), at: Date.now() - 7200000 }] } } }, 'p'),
        renderIdeExplorer(state, { selectedProject: 'p' }), renderIdeStatusbar(state, { selectedProject: 'p' }));
    }
    for (const p of [...intakes, ...confirmed]) out.push(renderStatusBadge(intakeStatus(p)), renderWorkCards({ projects: [p], runs: [], sessions: [], deliveries: [], decisions: [] }));
    out.push(renderIdeExplorer({ projects: [], runs: [run('paused', { projectId: null })], sessions }, {}), renderIdeStatusbar({ runs, deliveries: [] }, { selectedProject: 'unassigned' }),
      renderWorkCards({ projects: [], runs: [], decisionsFailed: true }), nowLine(null).text);
    return out.join('\n');
  };
  assert.match(render(), /지금 할 일이 없습니다/);
  setLocale('en');
  try {
    const html = render();
    const korean = [...new Set([...html.split(/<[^>]*>/), ...[...html.matchAll(/(?:aria-label|title)="([^"]*)"/g)].map(m => m[1])].filter(part => HANGUL.test(part)))];
    assert.deepEqual(korean, []);
    assert.equal(workSummary({ id: 'p' }, { runs: [run('waiting_review')] }).stageId, 'review');
    assert.match(html, /seat-role/, 'the seats were really drawn');
    assert.match(html, /seat-capacity/);
  } finally { setLocale('ko'); }
});

test('the attachment panel is English on home and on the setup page', () => {
  const item = { id: 'a', key: 'a', name: 'notes.md', size: 10, kind: 'upload', preview: 'x' };
  const render = () => [renderHomeAttach([], {}), renderHomeAttach([item, { ...item, kind: 'link', host: 'h' }, { ...item, kind: 'path', size: 0 }], { local: true }),
    renderAttachPanel({ attachments: [item], attachmentUploads: [{ name: 'b.md', status: 'failed' }], status: 'asking' }, { editable: true, local: true, review: true, changes: { a: true } }),
    renderAttachPanel({ attachments: [item], status: 'confirmed' }, { changes: { a: true } }), fileProblem('x.exe', 1), fileProblem('x.md', 2e6)].join('\n');
  setLocale('en');
  try {
    const html = render();
    assert.deepEqual([...new Set([...html.split(/<[^>]*>/), ...[...html.matchAll(/(?:aria-label|title|placeholder)="([^"]*)"/g)].map(m => m[1])].filter(part => HANGUL.test(part)))], []);
  } finally { setLocale('ko'); }
});

test('the setup screen, team setup, model fields and agent list are English', () => {
  const item = { id: 'intake:p:setup', projectId: 'p', setup: { local: true, folders: [], names: {}, uploadsBlocked: true, previousLead: { provider: 'claude' }, managedAvailable: true } };
  const providers = [{ provider: 'claude', label: 'Claude Code', command: 'claude', usable: true, state: 'ready', line: 'ready', action: { kind: 'use' } },
    { provider: 'codex', label: 'Codex', command: 'codex', usable: false, state: 'not-installed', line: 'missing', action: { kind: 'install', command: 'x', url: 'https://example.test' }, alternate: { label: 'A', command: 'a' } },
    { provider: 'antigravity', label: 'Antigravity', command: 'agy', usable: true, state: 'ready', line: 'ready', action: { kind: 'use' } }];
  const models = { models: [{ id: 'claude-opus-5-5' }], efforts: ['high'], origin: 'cli', failed: true, aliasActual: { opus: 'claude-opus-5-5' } };
  const candidate = { id: 'abcdefgh1', name: 'lead', provider: 'codex', mode: 'workspace-write', role: 'actor', state: 'idle', canUse: true, cwd: '/w', changes: { instructions: 'x' } };
  const render = () => {
    const out = [renderSetupForm(item, {}, { providers }), renderSetupForm({ ...item, setup: { local: false, folders: [] } }, {}, { providers: [providers[1]] }), renderLeadSelection('new', [], { claude: models }, { provider: 'claude' }, providers),
      renderLeadSelection('existing', [candidate, { ...candidate, id: 'z', canUse: false, blockers: [] }], {}, { sessionId: candidate.id }, providers), renderLeadSelection('existing', null, {}, { sessionId: 'q' }),
      renderDetect(providers, 'reviewer'), renderDetect(null), modelStatus('claude', models), modelStatus('claude', { status: 'loading' }), modelStatus('gemini'), modelStatus('codex', { status: 'ready', models: [], provisional: true }, 'm'), modelStatus('codex', null),
      providerCaution('codex'), modelHelp('Codex', { configured: 'm' }), modelHelp('Codex', {}, { required: true }), modelPlaceholder({}), modelPlaceholder({ configured: 'm' }), modelPlaceholder({}, { required: true }),
      modelField({ entry: models, value: 'custom-one' }), modelFieldFooter('claude', models), providerNote('antigravity'), offReasonHint(['antigravity']), ...Object.values(AGENT_STATE_NAMES), ...Object.values(ACCESS_KIND_NAMES), accessKindName('?')];
    for (const workMode of [null, 'solo', 'pair', 'review', 'lead']) {
      out.push(renderSetupRoles({ workMode }, { providers, leadProvider: '' }), renderSetupRoles({ workMode, worker: { provider: 'claude' }, reviewer: { provider: 'codex' } }, { providers, leadProvider: 'claude', catalog: { claude: models } }), renderSetupRoles({ workMode }, { providers: null }));
    }
    return out.join('\n');
  };
  assert.match(render(), /새 총괄 만들기/);
  setLocale('en');
  try {
    const html = render();
    assert.deepEqual([...new Set([...html.split(/<[^>]*>/), ...[...html.matchAll(/(?:aria-label|title|placeholder)="([^"]*)"/g)].map(m => m[1])].filter(part => HANGUL.test(part)))], []);
  } finally { setLocale('ko'); }
});

test('the request and spec card is English in every setup state and for every source of a value', () => {
  const sources = { outcome: { kind: 'answer', auto: true }, scope_in: { kind: 'answer' }, scope_out: { kind: 'setup' }, done: { kind: 'proposal' }, constraints: { kind: 'proposal', confirmed: true, confirmedBy: 'bulk', basis: 'b' },
    workMode: { kind: 'proposal', confirmed: true }, limits: { attachment: 'a', host: 'example.test' }, hardware: { lost: true } };
  const spec = Object.fromEntries(Object.keys(sources).map(k => [k, 'x']));
  const render = () => Object.keys(INTAKE_STATUS).map(status => renderIntakeCard({ id: 'p', intake: { status, round: 1, requirement: 'req', spec, sources, lead: { provider: 'claude', model: 'm' }, files: { document: '/a/spec.md' },
    firstGoals: [{ title: 'a', fromAttachment: { name: 'n' } }, { title: 'b' }, { title: 'c' }, { title: 'd' }, { title: 'e' }],
    goalChoices: [{ index: 0, status: 'proposed' }, { index: 1, status: 'proposed' }, { index: 2, status: 'created' }, { index: 3, status: 'skipped' }] } }, { decisionCount: 2 })).join('\n');
  assert.match(render(), /요구사항 · 사양/);
  setLocale('en');
  try {
    const html = render();
    assert.deepEqual([...new Set([...html.split(/<[^>]*>/), ...[...html.matchAll(/(?:aria-label|title|placeholder)="([^"]*)"/g)].map(m => m[1])].filter(part => HANGUL.test(part)))], []);
  } finally { setLocale('ko'); }
});

test('the question and spec review page is English in every state', () => {
  const q = (extra = {}) => ({ id: 'q1', round: 1, status: 'open', question: 'which?', why: 'w', options: ['a'], recommended: 'a', recommendedSource: 's', blocking: true, suggestions: [{ text: 'x' }], ...extra });
  const base = { round: 1, requirement: 'req', spec: {}, sources: {}, lead: { sessionId: 's', provider: 'claude', model: 'm' }, requirementRevisions: [{}], notices: [{ round: 1, text: '첨부가 길이 제한 때문에 잘려 자료당 24,000자, 전체 60,000자' }] };
  const pages = [
    { ...base, status: 'setup' }, { ...base, status: 'asking' }, { ...base, status: 'confirmed' }, { ...base, status: 'review', sources: { outcome: { kind: 'proposal' } }, spec: { outcome: 'o' } },
    { ...base, status: 'waiting', questions: [q(), q({ id: 'q2', blocking: false, draft: { later: true }, suggesting: true }), q({ id: 'q3', draft: { value: 'v' }, suggestError: 'e' }), q({ id: 'q0', round: 0, status: 'answered', answer: 'y' }), q({ id: 'q4', round: 0, status: 'later' })],
      outsideReads: [{ id: 'o1', name: 'a', status: 'moved', movedRel: 'x', applied: false }, { id: 'o2', name: 'b', status: 'moved', applied: true }, { id: 'o3', name: 'c', canMove: false }, { id: 'o4', name: 'd', canMove: true }] },
    ...['work_folder_invalid', 'model_not_found', 'other'].map(code => ({ ...base, status: 'failed', failure: { code, reason: 'r', status: 'not_sent', lead: { provider: 'claude', model: 'm', effort: 'high' }, denials: code === 'other' ? ['Bash'] : [], deniedMore: 2, excerpt: 'e' }, error: 'err' })),
  ];
  const render = () => pages.flatMap(intake => [renderIntakePage({ id: 'p', name: 'app', intake, quietMode: { enabled: true, state: 'idle' } }, { requirementDraft: intake.status === 'failed' ? 'd' : null, titleDraft: intake.status === 'setup' ? 't' : null,
    typed: { q1: 'typed' }, deliveries: [{ projectId: 'p', sessionId: 's', kind: 'intake', status: 'running', createdAt: 1 }], outsideChanged: { o2: true } }), renderIntakePage({ id: 'p', name: 'app', intake, quietMode: { enabled: false } }, {})]).concat(renderIntakePage(null, {})).join('\n');
  assert.match(render(), /요구사항 원문/);
  setLocale('en');
  try {
    const html = render();
    assert.deepEqual([...new Set([...html.split(/<[^>]*>/), ...[...html.matchAll(/(?:aria-label|title|placeholder)="([^"]*)"/g)].map(m => m[1])].filter(part => HANGUL.test(part)))], []);
  } finally { setLocale('ko'); }
});

test('alone, push is caught as a notification word; git push and Web Push are allowed', () => {
  const rule = FORBIDDEN.find(([, why]) => why.startsWith('notification'))[0];
  for (const bad of ['no push or badges', 'Push is off']) assert.match(bad, rule);
  for (const fine of ['git push', 'Web Push settings', '(including git push and delete)']) assert.doesNotMatch(fine, rule);
  assert.match('(including push and delete)', rule);
});

test('internal words, delivery and old terms are caught in user text; commands, file names and listed keys are not', () => {
  const caught = (text, key = 'x') => FORBIDDEN.some(([word, , except]) => !except?.includes(key) && word.test(text));
  for (const bad of ['Check the generation', 'an earlier epoch', 'the same UUID', 'differs from the manifest', 'the hash differs', 'inside a database transaction', 'Delivery failed', 'was not delivered', 'an uncertain request',
    'not in intake', 'the request Coordinator', 'check login', 'not logged in', 'Joined devices: 2', 'the handoff summary', 'Choose how to work', 'a suggested goal', 'Refused tools', 'mark it as stopped', 'press “Redo”',
    'the “Stopped: needs you” card', 'The program is shutting down.', 'Answer connections', 'model and effort', 'the decision list']) assert.ok(caught(bad), bad);
  for (const fine of ['Run codex login in a terminal', 'run claude auth login', 'Check the format of login.json.', 'lines of the server log in this data folder', 'reasoning effort', 'Stopped: needs you', 'failed 3 times in a row']) assert.ok(!caught(fine), fine);
  assert.ok(!caught('stored as hashes', 'settings.login.users'));
  assert.ok(!caught('Check the earlier decision list.', 'srvdevices.relay.checkPrevious'));
});

test('project session boxes, pause summary, checkpoints and the pause memo are English', () => {
  const sessions = [{ id: 's1', nativeId: 'abcdefgh-1', provider: 'claude', name: 'worker', state: 'idle', connection: 'cli' }, { id: 's2', provider: null }];
  const checkpoint = resumeAs => ({ at: 1, resumeAs, goal: { passed: 1, total: 2, iteration: 1, messages: 3, remaining: ['x'], reservations: [{ release: 'pending' }, {}], savedResult: true, reviewPending: true, uncertain: 1 },
    sessions: [{ sessionId: 's1', role: 'worker', provider: 'claude', lastDelivery: { kind: 'work', status: 'succeeded', at: 1 }, lastTurnId: 't', finishedDuringPause: [1] }, { sessionId: 's2', role: 'x' }] });
  const state = { sessions, runs: ['resume', 'monitoring', 'other'].map((a, i) => ({ id: 'r' + i, projectId: 'p', sessionId: 's1', workerId: 's2', coordinatorId: 's1', status: 'paused', projectPause: true, goal: 'g', pauseCheckpoint: checkpoint(a) })), deliveries: [{ sessionId: 's1', status: 'running' }] };
  const render = () => [renderSessionBoxes(sessionBoxes(state, 'p')), renderRemoteSessionBoxes(remoteSessionBoxes({ stale: true, snapshot: { sessions } }, { runs: state.runs })),
    pauseBanner({ targets: 1, pausing: true, since: 0, inflight: 1 }), pauseBanner({ targets: 1, paused: 2, since: 0 }), renderCheckpoint(checkpointRows(state, 'p')), renderResumeResults([{ goal: 'g', outcome: 'resumed' }, { goal: 'h' }]), pauseMemoText(state, 'p'), handoffTemplate()].join('\n');
  assert.match(render(), /에이전트별 진행 지점/);
  setLocale('en');
  try {
    const html = render();
    assert.deepEqual([...new Set([...html.split(/<[^>]*>/), ...[...html.matchAll(/(?:aria-label|title)="([^"]*)"/g)].map(m => m[1])].filter(part => HANGUL.test(part)))], []);
  } finally { setLocale('ko'); }
});
