import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, realpath } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { Store } from '../src/core/store.js';
import { Engine } from '../src/engine.js';
import { CliAdapters } from '../src/agents/adapters.js';
import { goalsPrompt, intakePrompt, parseIntakeReply, presetOf, sanitizeIntakeGoals, suggestPrompt } from '../src/goals/intake.js';
import { nextPrompt, titleKey } from '../src/goals/autopilot/common.js';
import { specDefaults } from '../src/goals/spec-goal.js';
import { backlog } from '../src/goals/backlog.js';
import { COORDINATOR_INSTRUCTIONS, COORDINATOR_INSTRUCTIONS_EN } from '../src/goals/intake-lead.js';
import { ATTACHED_REQUIREMENT_EN } from '../src/goals/intake-setup.js';
import { attachmentBlocks } from '../src/goals/attachments.js';
import { m, setMsg } from '../public/i18n/index.js';
import { fakeCodexModels } from './fixtures/fake-codex-models.js';

// 영어 프로젝트의 접수·후보·남은 일 확인·백로그·사양 목표 글에는 한글이 없다. 한국어 프로젝트의 글은 한국어다.
const HANGUL = /[가-힣ㄱ-ㅎ]/;
const noKorean = (text, at) => {
  const bad = String(text).split('\n').filter(line => HANGUL.test(line));
  assert.deepEqual(bad.map(line => line.slice(0, 200)), [], at);
};
const EN = { id: 'p-en', name: 'Tiny notes', language: 'en' }, KO = { id: 'p-ko', name: '작은 메모' };
const REQ = 'Fix the upload error in the tiny notes app. Do not touch the server code. I will check the result myself.';
// 기억 참고 블록(src/memory)은 이 영역의 글이 아니다: 빼고 본다.
const own = body => String(body).replace(/\[(?:프로젝트 기억 참고 시작|Project memory[^\]]*start)[\s\S]*?(?:대신하지 않습니다\.|$)/g, '');
const reply = value => '```json\n' + JSON.stringify(value) + '\n```';
// 앱이 저장한 문장: 값은 한국어이고 옆에 키가 있다.
const stored = (field, msg, row = {}) => setMsg(row, field, msg);

const intakeOf = () => ({
  status: 'confirmed', requirement: REQ, folder: '/work/tiny-notes', revision: 1, firstGoals: [], goalChoices: [],
  spec: { outcome: 'Uploads work', scope_in: 'Fix uploads', scope_out: 'Server code', done: '`npm test` passes', constraints: 'No network',
    workMode: '총괄 + 실행 + 리뷰', limits: '60', hardware: 'none', decisions: 'naming' },
  sources: { constraints: { kind: 'quote', lost: true }, done: { kind: 'answer', questionId: 'q1' } },
  questions: [
    { id: 'q1', field: 'workMode', question: 'How to work?', status: 'answered', answer: '실행 + 리뷰', options: [] },
    stored('question', m('srvcards.state.fixQuestion'), { id: 'q2', field: 'decisions', status: 'answered', answer: 'Shorter names', options: [] }),
    { id: 'q3', field: 'limits', question: 'How long?', status: 'later', options: [] }
  ]
});

test('intake round, first goal and suggestion requests read in English in every branch', () => {
  const full = intakeOf(), empty = { requirement: REQ, folder: '/work/tiny-notes', spec: {}, sources: {}, questions: [] };
  const blocks = attachmentBlocks([{ n: 1, name: 'notes.md', text: 'x'.repeat(30000), host: 'example.com' }], { project: EN });
  const texts = [
    intakePrompt(full, { project: EN, attachments: blocks.text }), intakePrompt({ ...full, requirementNote: 'The previous reply had a format error: x' }, { project: EN }),
    intakePrompt(empty, { project: EN }), goalsPrompt(full, EN), goalsPrompt(empty, EN),
    suggestPrompt(full, { field: 'workMode', question: 'How to work?', why: 'review', options: ['혼자', '실행 + 리뷰', '총괄 + 실행 + 리뷰'], recommended: '혼자' }, EN),
    suggestPrompt(empty, stored('question', m('srvcards.state.fixQuestion'), { field: 'decisions', options: [] }), EN)
  ];
  texts.forEach((text, i) => noKorean(text, `prompt ${i}`));
  assert.match(texts[0], /current value: Coordinator \+ Worker \+ Reviewer/);
  assert.match(texts[0], /constraints: .*the previous value is unconfirmed/);
  assert.match(texts[0], /User answer: Worker \+ Reviewer/);
  assert.match(texts[0], /Solo \/ Worker \+ Reviewer \/ Coordinator \+ Worker \+ Reviewer/);
  assert.match(texts[5], /Options: Solo \/ Worker \+ Reviewer/);
  assert.match(texts[5], /Current recommendation: Solo/);
  assert.match(intakePrompt(full, { project: KO }), /당신은 이 프로젝트의 총괄입니다[\s\S]*지금 값: 총괄 \+ 실행 \+ 리뷰/);
  assert.equal(intakePrompt(full, { project: KO }), intakePrompt(full));
  assert.match(goalsPrompt(full, KO), /첫 목표 후보만 제안합니다/);
});

test('English work mode answers are read as the stored values; unknown ones are not', () => {
  const ask = recommended => parseIntakeReply(reply({ questions: [{ field: 'workMode', question: 'How to work?', recommended }] }), { requirement: REQ, spec: {}, questions: [] }).questions[0];
  assert.equal(ask('Solo').recommended, '혼자');
  assert.equal(ask('worker + reviewer').recommended, '실행 + 리뷰');
  assert.equal(ask('Coordinator+Worker+Reviewer').recommended, '총괄 + 실행 + 리뷰');
  assert.equal(ask('실행 + 리뷰').recommended, '실행 + 리뷰');
  assert.equal(ask('whatever').recommended, null);
  assert.equal(presetOf('Worker + Reviewer').id, 'review');
  assert.equal(presetOf('Coordinator + Worker + Reviewer').id, 'lead');
  assert.equal(presetOf('Coordinator + Worker (2 agents)').id, 'pair');
  assert.equal(presetOf('총괄 + 실행 + 리뷰').id, 'lead');
  assert.equal(titleKey('Upload fix 2nd'), titleKey('Upload fix'));
  assert.equal(titleKey('업로드 수정 2차'), titleKey('업로드 수정'));
});

test('an attachment goal gets its reason in the project language', () => {
  const goals = [{ title: 'Do it', fromAttachment: { n: 1 } }];
  noKorean(sanitizeIntakeGoals(goals, intakeOf(), [], EN)[0].autonomyReason, 'reason');
  assert.match(sanitizeIntakeGoals(goals, intakeOf(), [], KO)[0].autonomyReason, HANGUL);
});

const projectWithWork = base => ({ ...base, intake: { ...intakeOf(), planDeferred: {}, attachments: [{ name: 'notes.md', hash: 'abc' }] },
  quietPlanNarrowed: { deferred: ['Later idea'] }, completion: null,
  autopilot: { stopped: stored('reason', m('srvquiet.auto.userStopped')) },
  continuation: { items: [
    { id: 'i1', title: 'Verified work', status: 'verified', reason: '', verification: [{ criterionId: 'c', source: 'server', version: 1, evidenceId: 'e', hash: 'h' }], runId: 'r1', runVersion: 1 },
    stored('reason', m('srvquiet.auto.askFailed'), { id: 'i2', title: 'Open work', status: 'unresolved' }),
    { id: 'i3', title: 'Dropped work', status: 'excluded', exclusion: stored('reason', m('srvquiet.auto.userStopped')) },
    { id: 'i4', title: 'Skipped work', status: 'skipped', description: 'See /tmp/elsewhere/file' }
  ] } });
const runsOf = count => Array.from({ length: count }, (_, i) => stored('reason', m('srvquiet.auto.userStopped'), { id: `r${i}`, projectId: 'p-en', version: 1, goal: `Goal ${i}`, status: 'completed', createdAt: i, cwd: '/work/tiny-notes',
  criteria: [stored('label', m('srvquiet.auto.askFailed'), { id: 'c', type: 'file', path: 'out.txt', status: 'passed', evidence: [stored('note', m('srvquiet.auto.userStopped'), { id: 'e', passed: true })] })] }));

test('the remaining-work request reads in English, including stored app sentences and older goals', () => {
  const text = nextPrompt(projectWithWork(EN), runsOf(9));
  noKorean(text, 'next');
  assert.match(text, /Older goal: the evidence is in the app/);
  assert.doesNotMatch(text, /reasonMsg|labelMsg|noteMsg/);
  noKorean(nextPrompt({ ...EN, intake: { spec: {}, folder: '/w', questions: [] } }, []), 'empty next');
  assert.match(nextPrompt(projectWithWork(KO), runsOf(9)), /남은 일이 있는지[\s\S]*오래된 목표: 근거는 앱에 있습니다/);
  const huge = runsOf(1);huge[0].goal = 'x'.repeat(260000);
  assert.throws(() => nextPrompt(projectWithWork(EN), huge), error => !HANGUL.test(error.message) && /request limit/.test(error.message));
});

test('the backlog document of an English project reads in English (local and public)', () => {
  const full = projectWithWork(EN), bare = { ...EN, intake: { spec: {}, status: 'review', questions: [] } };
  full.intake.questions.push({ id: 'o', field: 'workMode', question: 'Which mode?', status: 'open', blocking: true, draft: { value: '혼자' } });
  for (const project of [full, bare]) for (const actor of [undefined, { channel: 'public', redact: true }]) {
    const engine = { store: { get: () => project, all: () => (project === full ? runsOf(2) : []) }, syncContinuation: () => project, now: () => 1_800_000_000_000 };
    const out = backlog.exportBacklog.call(engine, project.id, actor ? { actor } : {}).markdown;
    noKorean(out, 'backlog');
    assert.match(out, /Backlog for continuing/);
  }
  const done = { ...full, completion: { status: 'verified' }, continuation: { items: [] } };
  noKorean(backlog.exportBacklog.call({ store: { get: () => done, all: () => [] }, syncContinuation: () => done, now: () => 0 }, done.id).markdown, 'done backlog');
});

test('the goal text made from a confirmed specification is in the project language', () => {
  const intake = { ...intakeOf(), sources: {} };
  noKorean(specDefaults({ ...EN, intake }).text, 'spec goal');
  assert.match(specDefaults({ ...EN, intake }).text, /Result when finished: [\s\S]*Not to do: [\s\S]*Completion conditions \(specification\): /);
  assert.match(specDefaults({ ...KO, intake }).text, /끝났을 때 결과: [\s\S]*하지 않을 것: [\s\S]*완료 조건\(사양\): /);
});

test('an English intake sends English requests through the engine, and the Coordinator gets English instructions', async t => {
  const root = await realpath(await mkdtemp(path.join(os.tmpdir(), 'rt-en-intake-'))), folder = path.join(root, 'tiny-notes');
  await mkdir(folder);
  const adapters = new CliAdapters(), calls = [];
  adapters.codexModels = fakeCodexModels();
  adapters.diagnose = async ({ provider }) => ({ provider, canTest: true, checks: ['installed', 'cwd', 'login', 'auth', 'trust']
    .map(id => ({ id, status: 'ready', ...(id === 'installed' ? { detail: '1.0' } : {}) })) });
  const queue = [
    'not json',      // 형식 재요청
    reply({ questions: [{ field: 'scope_in', question: 'Which upload?', blocking: true }] }),
    'Pick the single photo upload first.',      // 제안
    reply({ complete: true, keyword: 'tiny-notes' }),
    reply({ firstGoals: [{ title: 'Fix upload', description: 'Reproduce and fix it.' }] })
  ];
  adapters.deliver = async (session, delivery) => { calls.push(delivery);return { status: 'succeeded', nativeId: session.nativeId || '5b0c1a64-8d0d-4f2b-9f2e-00000000c0de', result: queue.shift() ?? reply({}) }; };
  const store = new Store(), engine = new Engine(store, { adapters });
  engine.dataDir = path.join(root, 'data');
  t.after(async () => { await engine.shutdown();store.close(); });
  const settle = async id => {
    while (engine.intakeJobs.get(id) || engine.intakeSuggestJobs.get(id) || engine.intakeCandidateJobs.get(id))
      await (engine.intakeJobs.get(id) || engine.intakeSuggestJobs.get(id) || engine.intakeCandidateJobs.get(id));
    return store.get('projects', id);
  };
  const created = engine.startIntakeSetup({ requirement: REQ, currentLocale: 'en' });
  await engine.finishIntakeSetup(created.id, { folder, lead: { provider: 'claude', model: 'opus', effort: 'high' } });
  let project = await settle(created.id);
  assert.equal(project.intake.status, 'waiting');
  const q = project.intake.questions[0];
  engine.suggestIntake(project.id, q.id);await settle(project.id);
  engine.draftIntake(project.id, q.id, { answer: 'The photo upload' });
  engine.submitIntake(project.id);project = await settle(project.id);
  assert.equal(project.intake.status, 'review');
  await engine.confirmIntake(project.id);await settle(project.id);
  assert.equal(calls.length, 5);
  calls.forEach((delivery, i) => noKorean(own(delivery.body), `sent ${i} ${delivery.kind}`));
  assert.match(calls[1].body, /Note: The previous reply had a format error: The reply was not a single JSON block\. Follow the format/);
  for (const row of store.all('deliveries')) noKorean(own(row.body), `stored ${row.kind}`);
  const only = engine.startIntakeSetup({ currentLocale: 'en', uploads: [{ id: 'upload-notes-0001', name: 'notes.md' }] });
  assert.equal(only.intake.requirement, ATTACHED_REQUIREMENT_EN);
  // 총괄 역할 설명: 새로 묶는 기존 에이전트는 영어 기본 설명, 사용자가 쓴 설명은 그대로, 한국어 프로젝트는 한국어.
  const spare = await engine.createSession({ provider: 'claude', cwd: folder, mode: 'read-only', name: 'spare', role: 'actor' });
  const offer = (id, session) => engine.intakeAllocation.candidate(session, { projectId: id, folder }).changes.instructions;
  assert.equal(offer(only.id, spare), COORDINATOR_INSTRUCTIONS_EN);
  assert.equal(offer(only.id, { ...spare, role: 'coordinator', instructions: COORDINATOR_INSTRUCTIONS }), COORDINATOR_INSTRUCTIONS_EN);
  assert.equal(offer(only.id, { ...spare, role: 'coordinator', instructions: 'My own words' }), 'My own words');
  const korean = engine.startIntakeSetup({ requirement: '업로드를 고쳐 주세요.' });
  assert.equal(offer(korean.id, spare), COORDINATOR_INSTRUCTIONS);
});
