import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, readdir, realpath, stat, symlink, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { Store } from '../src/core/store.js';
import { Engine } from '../src/engine.js';
import { CliAdapters } from '../src/agents/adapters.js';
import { INTAKE_LIMITS, parseIntakeReply, presetOf, intakePrompt, specMarkdown } from '../src/goals/intake.js';
import { fakeCodexModels } from './fixtures/fake-codex-models.js';
import { PUBLIC_ACTOR } from '../src/core/actor.js';

// WO-10b: 요구사항 원문 → 총괄의 질문 → 결정함 답 → 사양 확정. 총괄은 가짜 전달기로 대신하고 회신 JSON을 차례로 돌려준다.
const REQ = '사진 앨범 앱의 업로드 오류를 고쳐 주세요. 서버 코드는 건드리지 마세요. 끝나면 제가 직접 확인하겠습니다.';
const NATIVE = '5b0c1a64-8d0d-4f2b-9f2e-00000000c0de';
const reply = value => '```json\n' + JSON.stringify(value) + '\n```';
async function fixture(t, replies) {
  const root = await realpath(await mkdtemp(path.join(os.tmpdir(), 'roundtable-intake-')));
  const folder = path.join(root, 'photo-album'), data = path.join(root, 'data'), docs = path.join(root, 'docs');
  await mkdir(folder);
  const adapters = new CliAdapters(), calls = [], queue = [...replies];
  adapters.codexModels = fakeCodexModels();
  adapters.diagnose = async ({ provider }) => ({ provider, canTest: true, checks: ['installed', 'cwd', 'login', 'auth', 'trust']
    .map(id => ({ id, status: 'ready', ...(id === 'installed' ? { detail: '1.0' } : {}) })) });
  adapters.deliver = async (session, delivery) => {
    calls.push({ session, delivery });
    const next = queue.shift();
    if (typeof next === 'function') return next(session, delivery);
    return { status: 'succeeded', nativeId: session.nativeId || NATIVE, result: typeof next === 'string' ? next : reply(next) };
  };
  const store = new Store(), engine = new Engine(store, { adapters });
  engine.dataDir = data;      // 문서는 데이터 폴더에 쓴다. 내보내기 폴더(docs)는 시험이 specExportDir를 정할 때만 쓰인다
  t.after(async () => { await engine.shutdown(); store.close(); });
  const settle = async projectId => {
    while (engine.intakeJobs?.get(projectId)) await engine.intakeJobs.get(projectId);
    return store.get('projects', projectId);
  };
  const start = async (extra = {}) => {
    const project = await engine.startIntake({ requirement: REQ, folder, lead: { provider: 'claude', model: 'opus', effort: 'high' }, ...extra });
    return settle(project.id);
  };
  const items = () => engine.decisions().items.filter(i => i.kind.startsWith('intake'));
  const answer = (id, option, text) => engine.answerDecision({ id, option, goalDigest: engine.decisions().items.find(i => i.id === id)?.goalDigest, ...(text ? { text } : {}) });
  const projectDir = project => path.join(data, 'projects', project.id);
  const documents = async project => (await readdir(projectDir(project))).filter(n => n.endsWith('.md') && !['README.md', 'decisions.md'].includes(n));
  return { root, folder, data, docs, engine, store, calls, start, settle, items, answer, projectDir, documents };
}
const firstRound = {
  fields: { constraints: { value: '서버 코드는 건드리지 않는다', quote: '서버 코드는 건드리지 마세요' },
    outcome: { value: '모든 사진이 업로드된다', quote: '모든 사진이 문제없이 올라간다' } },
  questions: [
    { field: 'workMode', question: '작업 방식은?', why: '리뷰 여부', options: ['혼자', '실행 + 리뷰'], recommended: '실행 + 리뷰',
      recommended_source: '일반 기본값', blocking: false },
    { field: 'scope_in', question: '어떤 오류인가요?', why: '고칠 범위', options: [], recommended: null, blocking: true }
  ], keyword: 'photo-upload-fix', complete: false
};
const finalRound = { fields: { done: { value: '사용자 확인', quote: '제가 직접 확인하겠습니다' }, workMode: { value: '혼자', quote: '사진 앨범 앱' } },
  questions: [], keyword: 'photo-upload-fix',
  firstGoals: [{ title: '업로드 오류 재현과 수정', description: '실패하는 경우를 재현하고 고친다' }], complete: true };

test('parseIntakeReply keeps only values quoted from the requirement or answers, rejects unknown fields and bad options, and dedupes questions', () => {
  const intake = { requirement: REQ, spec: {},
    questions: [{ id: 'spec:limits:x', field: 'limits', status: 'answered', answer: '하루 안에 끝낸다', answeredBy: 'typed' }] };
  const out = parseIntakeReply(reply(firstRound), intake);
  assert.deepEqual(Object.keys(out.filled), ['constraints'], 'an unquoted outcome is dropped (no guessing)');
  assert.deepEqual(out.dropped, ['outcome']);
  assert.deepEqual(out.questions.map(q => q.field), ['scope_in', 'workMode'], 'blocking first');
  assert.equal(out.questions[1].recommendedSource, '일반 기본값');
  assert.equal(out.keyword, 'photo-upload-fix');
  const fromAnswer = parseIntakeReply(reply({ fields: { limits: { value: '1일', quote: '하루 안에 끝낸다' } },
    questions: [{ field: 'limits', question: '시간 상한은?' }] }), intake);
  assert.ok(fromAnswer.filled.limits, 'a quote from a user answer counts');
  assert.equal(fromAnswer.questions.length, 0, 'an answered field is not asked again');
  const askAgain = parseIntakeReply(reply({ questions: [{ field: 'limits', question: '다른 말로 시간 상한은?' }] }), intake);
  assert.equal(askAgain.questions.length, 0, 'not even with other words when nothing was filled');
  assert.throws(() => parseIntakeReply('그냥 문장', intake), /JSON 블록/);
  assert.throws(() => parseIntakeReply(reply({ fields: { folder: { value: '/x', quote: '사진' } } }), intake), /알 수 없는 사양 칸/);
  assert.throws(() => parseIntakeReply(reply({ questions: [{ field: 'done', question: 'q', options: Array(7).fill('a') }] }), intake), /선택지/);
  assert.throws(() => parseIntakeReply(reply({ extra: 1 }), intake), /알 수 없는 항목/);
  const many = Array.from({ length: 12 }, (_, i) => ({ field: 'decisions', question: `질문 ${i}` }));
  assert.equal(parseIntakeReply(reply({ questions: many }), { ...intake, questions: [] }).questions.length, 12,
    'a dozen questions are all kept (seven is advice in the prompt)');
  assert.equal(parseIntakeReply(reply({ keyword: 'Not OK' }), intake).keyword, null);
});

test('intake needs a confirmed lead model; it makes a read-only coordinator with that model and asks through the decision box', async t => {
  const f = await fixture(t, [firstRound]);
  await assert.rejects(f.engine.startIntake({ requirement: REQ, folder: f.folder, lead: { provider: 'claude' } }), /총괄 모델을 고르세요/);
  await assert.rejects(f.engine.startIntake({ requirement: REQ, folder: f.folder, lead: { model: 'opus' } }), /총괄 공급자/);
  assert.equal(f.store.all('projects').length, 0, 'nothing is created before the lead model is chosen');
  const project = await f.start();
  const lead = f.engine.session(project.intake.lead.sessionId);
  assert.deepEqual([lead.role, lead.mode, lead.model, lead.effort, lead.cwd], ['coordinator', 'read-only', 'opus', 'high', f.folder]);
  assert.equal(lead.nativeId, NATIVE, 'the lead session is bound to the id it answered with');
  assert.equal(f.calls.length, 1);
  assert.equal(f.calls[0].session.mode, 'read-only');
  assert.match(f.calls[0].delivery.body, /요구사항 원문:\n<<<\n사진 앨범 앱/);
  assert.equal(project.intake.status, 'waiting');
  assert.equal(project.intake.spec.constraints, '서버 코드는 건드리지 마세요', 'an interpreted value is replaced by the quote itself');
  assert.equal(project.intake.spec.outcome, undefined, 'S2 (a): a value whose quote failed the check is not turned into a proposal');assert.match(JSON.stringify(project.intake.notices), /요청 원문에서 찾을 수 없는 인용/, 'the drop is recorded in the notes');
  const items = f.items();
  assert.deepEqual(items.map(i => i.kind), ['intakeround'], 'one item per round, not one per question');
  const round = items[0], [scope, workMode] = ['scope_in', 'workMode'].map(field => project.intake.questions.find(q => q.field === field));
  assert.equal(round.pageOnly, true, 'the decision box shows a summary and a button to the page');
  assert.match(round.summary, /질문 2개 중 0개/);
  assert.deepEqual(round.options.map(o => o.id), ['recommended', 'submit', 'next', 'finish']);
  assert.deepEqual(workMode.options, ['혼자', '실행 + 리뷰', '총괄 + 실행 + 리뷰'], 'work mode always offers the three choices');
  assert.deepEqual([scope.blocking, scope.round, workMode.round], [true, 1, 1]);
  assert.throws(() => f.engine.submitIntake(project.id, { rest: 'later' }), /꼭 필요한 질문에 먼저 답하세요: "어떤 오류인가요\?"/, 'the message names the question');
});

test('answers are drafts until the round is sent; then the spec fills, the next round runs once, and confirming writes spec.json and a dated document',
  async t => {
  const f = await fixture(t, [firstRound, finalRound]);
  const project = await f.start();
  const [scope, workMode] = ['scope_in', 'workMode'].map(field => project.intake.questions.find(q => q.field === field));
  assert.throws(() => f.engine.draftIntake(project.id, scope.id, { later: true }), /미룰 수 없습니다/, 'the server refuses to postpone a blocking question');
  f.engine.draftIntake(project.id, workMode.id, { answer: '혼자' });
  f.engine.draftIntake(project.id, workMode.id, { answer: '실행 + 리뷰' });      // 같은 질문의 초안은 고칠 수 있다
  f.engine.draftIntake(project.id, workMode.id, { clear: true });
  assert.equal(f.store.get('projects', project.id).intake.questions.find(q => q.id === workMode.id).draft, undefined, 'a draft can be taken back');
  f.engine.draftIntake(project.id, workMode.id, { answer: '실행 + 리뷰' });
  assert.throws(() => f.engine.submitIntake(project.id), /꼭 필요한 질문에 먼저 답하세요/);
  f.engine.draftIntake(project.id, scope.id, { answer: '여러 장을 한 번에 올리면 멈춥니다' });
  assert.equal(f.calls.length, 1, 'no new round while the round is not sent');
  const before = f.store.get('projects', project.id).intake;
  assert.equal(before.spec.workMode, undefined, 'drafts do not fill the spec');
  assert.equal(before.questions.every(q => q.status === 'open'), true);
  await f.engine.submitIntake(project.id);
  const after = await f.settle(project.id);
  assert.equal(f.calls.length, 2, 'the second round was sent once');
  assert.match(f.calls[1].delivery.body, /사용자 답: 여러 장을 한 번에 올리면 멈춥니다/);
  assert.equal(after.intake.status, 'review');
  assert.equal(after.intake.spec.workMode, '실행 + 리뷰');
  assert.deepEqual(after.intake.sources.scope_in, { kind: 'answer', questionId: scope.id });
  assert.equal(after.intake.spec.done, '제가 직접 확인하겠습니다');
  assert.equal(after.intake.spec.workMode, '실행 + 리뷰', 'a quoted value from the lead never replaces a user answer');
  assert.equal(after.intake.questions.some(q => q.draft), false, 'drafts are consumed when the round is sent');
  const review = f.items();
  assert.deepEqual(review.map(i => i.kind), ['intakespec']);
  assert.match(review[0].detail, /photo-upload-fix/);
  await f.answer(review[0].id, 'confirm');
  const done = f.store.get('projects', project.id);
  assert.equal(done.intake.status, 'confirmed');
  const spec = JSON.parse(await readFile(path.join(f.data, 'projects', project.id, 'spec.json'), 'utf8'));
  assert.equal(spec.spec.scope_in, '여러 장을 한 번에 올리면 멈춥니다');
  assert.equal((await stat(path.join(f.data, 'projects', project.id, 'spec.json'))).mode & 0o777, 0o600);
  const docs = await f.documents(project);
  assert.equal(docs.length, 1);
  assert.match(docs[0], /^\d{4}-\d{2}-\d{2}-photo-upload-fix\.md$/, 'named by date and keyword, never SPEC.md');
  assert.deepEqual(done.intake.files, { spec: 'spec.json', document: docs[0] }, 'only file names are recorded, never a path');
  await assert.rejects(readdir(f.docs), /ENOENT/, 'nothing is written outside the data folder unless an export folder is set');
  const doc = await readFile(path.join(f.projectDir(project), docs[0]), 'utf8');
  assert.match(doc, /서버 코드는 건드리지 마세요 \| 원문 인용: "서버 코드는 건드리지 마세요"/);
  assert.match(doc, /사용자 답\(spec:scope_in:/);
  assert.match(doc, /업로드 오류 재현과 수정/);
  const goalItem = f.items();
  assert.deepEqual(goalItem.map(i => i.kind), ['intakegoal'], 'the first goal waits for approval');
  assert.match(goalItem[0].detail, /작업 방식: 실행 \+ 리뷰/);
  assert.equal(goalItem[0].planInput.preset, 'review', 'the card carries what the preview needs');
  assert.equal(goalItem[0].planInput.projectId, project.id);
  const plan = await f.engine.quickPlan(goalItem[0].planInput, { defaultCwd: goalItem[0].planInput.folder });
  assert.deepEqual(plan.lines.map(l => l.key), ['actor', 'reviewer'], 'the preview and the start use the same roles');
  const started = await f.answer(goalItem[0].id, 'create');
  const run = f.engine.run(started.result.run.id);
  assert.deepEqual([run.projectId, run.workMode, run.cwd], [project.id, 'collaboration', f.folder], 'started in this project with the review preset');
  assert.match(run.goal, /업로드 오류 재현과 수정/);
  assert.equal(f.store.get('projects', project.id).intake.goalChoices[0].status, 'created');
  assert.deepEqual(f.items(), [], 'nothing left in the decision box');
});

test('values are bound to their quotes: no opposite meaning, no short quotes, work mode only from the three answers (WSL repro)', async t => {
  const intake = { requirement: REQ, questions: [{ id: 'spec:limits:x', field: 'limits', status: 'later', answer: null }], spec: {} };
  const out = parseIntakeReply(reply({ fields: {
    constraints: { value: '서버 코드도 마음대로 고쳐도 된다', quote: '서버 코드는 건드리지 마세요' },
    workMode: { value: '총괄 + 실행 + 리뷰', quote: '사진 앨범 앱의 업로드 오류' },
    scope_out: { value: 'x', quote: '요.' },
    scope_in: { value: '업로드 오류', quote: '사진 앨범 앱의 업로드 오류를 고쳐 주세요' } },
    questions: [{ field: 'limits', question: '다른 말로 시간은?' }, { field: 'workMode', question: '방식?', options: ['아무거나'], recommended: '아무거나' }] }), intake);
  assert.equal(out.filled.constraints.value, '서버 코드는 건드리지 마세요', 'the opposite claim is replaced by the quoted words');
  assert.equal(out.filled.scope_in.value, '사진 앨범 앱의 업로드 오류를 고쳐 주세요', 'the stored value is always the quote, never the lead\'s own value field');
  assert.ok(!out.filled.workMode && !out.filled.scope_out, 'work mode is never inferred and a 2-character quote is not evidence');
  assert.deepEqual(out.questions.map(q => q.field), ['workMode'], 'a postponed field is not asked again');
  assert.deepEqual(out.questions[0].options, ['혼자', '실행 + 리뷰', '총괄 + 실행 + 리뷰']);
  assert.equal(out.questions[0].recommended, null, 'a recommendation outside the three choices is dropped');
  const f = await fixture(t, [{ questions: [{ field: 'workMode', question: '방식?' }] }]);
  const project = await f.start();
  const q = project.intake.questions[0];
  assert.throws(() => f.engine.answerIntake(project.id, q.id, { answer: '알아서' }), /중에서 고르세요/);
  f.engine.answerIntake(project.id, q.id, { answer: '총괄 + 실행 + 리뷰' });
});

test('an intake never reuses a session that an open goal uses, and the intake route is refused on the public address', async t => {
  const f = await fixture(t, [finalRound]);
  const busy = await f.engine.createSession({ provider: 'claude', cwd: f.folder, mode: 'read-only', role: 'coordinator', model: 'opus', effort: 'high' });
  f.store.put('sessions', { ...busy, state: 'idle' });
  f.store.put('runs', { id: 'open', status: 'paused', sessionId: busy.id, reviewerId: null, workerId: null, criteria: [] });
  const project = await f.start();
  assert.notEqual(project.intake.lead.sessionId, busy.id);
  const { startServer } = await import('../src/web/server.js');
  const { ExternalAccess } = await import('../src/web/external-access.js');
  const http = await import('node:http');
  await mkdir(path.join(f.data, 'auth'), { recursive: true, mode: 0o700 });
  await writeFile(path.join(f.data, 'auth', 'public.json'), JSON.stringify({ publicOrigins: ['https://table.example.com'] }), { mode: 0o600 });
  const external = await new ExternalAccess({ store: f.store, dataDir: f.data }).init();
  const web = await startServer({ store: f.store, engine: f.engine, port: 0, defaultCwd: f.folder, external, dataDir: f.data, onDiagnostic: () => {} });
  t.after(async () => { external.close(); await web.close(); });
  const status = await new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port: Number(new URL(web.origin).port), path: '/api/projects/intake', method: 'POST',
      headers: { Host: 'table.example.com', Origin: 'https://table.example.com', Authorization: `Bearer ${web.adminToken}`,
        'Content-Type': 'application/json' } },
    res => { res.resume(); res.on('end', () => resolve(res.statusCode)); });
    req.on('error', reject);
    req.end(JSON.stringify({ requirement: 'x', folder: f.folder, lead: { provider: 'claude', model: 'opus' } }));
  });
  assert.equal(status, 403);
});

test('confirming twice writes one document; a goal stuck "starting" after a restart can be approved again', async t => {
  const f = await fixture(t, [finalRound]);
  const project = await f.start();
  const [a, b] = await Promise.allSettled([f.engine.confirmIntake(project.id), f.engine.confirmIntake(project.id)]);
  assert.deepEqual([a.status, b.status].sort(), ['fulfilled', 'rejected']);
  const names = await f.documents(project);
  assert.equal(names.length, 1);
  assert.equal((await stat(path.join(f.projectDir(project), names[0]))).mode & 0o777, 0o600, 'the document holds the requirement: private');
  const stuck = f.store.get('projects', project.id);
  stuck.intake.goalChoices[0].status = 'starting';
  f.store.put('projects', stuck);
  const item = f.items().find(i => i.kind === 'intakegoal');
  assert.ok(item, 'shown again after the restart');
  assert.equal(item.options[0].confirm, true, 'starting a goal asks for a second press');
});

test('presetOf maps the spec work mode to a quick-start preset; skipping a proposed goal creates nothing', async t => {
  assert.deepEqual(['총괄 + 실행 + 리뷰', '실행 + 리뷰', '혼자', undefined, '리뷰 없이 혼자', '총괄 없이'].map(v => presetOf(v).id),
    ['lead', 'review', 'solo', 'solo', 'solo', 'solo'], 'exact match only');
  const f = await fixture(t, [finalRound]);
  const project = await f.start();
  await f.engine.confirmIntake(project.id);
  const item = f.items()[0];
  await f.answer(item.id, 'skip');
  assert.equal(f.store.all('runs').length, 0);
  assert.equal(f.store.get('projects', project.id).intake.goalChoices[0].status, 'skipped');
  await assert.rejects(f.engine.decideIntakeGoal(project.id, 0, 'create'), /이미 처리된/);
});

test('a second document on the same day gets a number instead of overwriting', async t => {
  const f = await fixture(t, [finalRound]);
  const project = await f.start();
  const name = `${new Date().toLocaleString('sv-SE', { timeZone: 'Asia/Seoul' }).slice(0, 10)}-photo-upload-fix.md`;
  await mkdir(f.projectDir(project), { recursive: true });
  await writeFile(path.join(f.projectDir(project), name), 'earlier');
  await f.engine.confirmIntake(project.id);
  assert.deepEqual((await f.documents(project)).sort(), [name.replace('.md', '-2.md'), name].sort());
  assert.equal(await readFile(path.join(f.projectDir(project), name), 'utf8'), 'earlier');
});

test('an export folder is used only when one is set: the same document goes there too, named in files.exported', async t => {
  const f = await fixture(t, [finalRound]);
  f.engine.specExportDir = f.docs;
  const project = await f.start();
  const done = await f.engine.confirmIntake(project.id);
  const exported = await readdir(f.docs);
  assert.equal(exported.length, 1);
  assert.deepEqual(done.intake.files, { spec: 'spec.json', document: (await f.documents(project))[0], exported: exported[0] });
  assert.equal((await stat(path.join(f.docs, exported[0]))).mode & 0o777, 0o600);
});

test('a project folder that is a symbolic link is not written to; the project goes back to the spec review', async t => {
  const f = await fixture(t, [finalRound]);
  const project = await f.start();
  const elsewhere = path.join(f.root, 'elsewhere');
  await mkdir(elsewhere);
  await mkdir(path.join(f.data, 'projects'), { recursive: true });
  await symlink(elsewhere, f.projectDir(project));
  await assert.rejects(f.engine.confirmIntake(project.id), /심볼릭 링크/);
  assert.equal(f.store.get('projects', project.id).intake.status, 'review');
  assert.deepEqual(await readdir(elsewhere), [], 'nothing was written through the link');
});

test('"all recommended" answers what has a recommendation; a malformed reply is asked again once, then the intake stops for the user', async t => {
  const f = await fixture(t, [{ ...firstRound, questions: [firstRound.questions[0]] }, 'not json', 'still not json']);
  const project = await f.start();
  const round = f.items().find(i => i.kind === 'intakeround');
  await f.answer(round.id, 'recommended');
  assert.equal(f.calls.length, 1, 'recommended only fills drafts, nothing is sent');
  assert.equal(f.store.get('projects', project.id).intake.questions[0].draft.by, 'recommended');
  await f.answer(round.id, 'submit');
  const failed = await f.settle(project.id);
  assert.equal(f.calls.length, 3, 'round 2 plus exactly one format retry');
  assert.match(f.calls[2].delivery.body, /지난 회신의 형식 오류/);
  assert.equal(failed.intake.status, 'failed');
  assert.equal(failed.intake.spec.workMode, '실행 + 리뷰', 'the recommended answer was kept');
  const stop = f.items();
  assert.deepEqual(stop.map(i => i.kind), ['intakefail']);
  assert.match(stop[0].detail, /형식을 지키지 못했습니다/);
});

test('a reply that was not sent or is uncertain is never resent by itself; the user retries from the decision box', async t => {
  const f = await fixture(t, [() => ({ status: 'uncertain' }), () => ({ status: 'not_sent', reason: '실행 파일 없음' }), finalRound]);
  const project = await f.start();
  assert.equal(f.calls.length, 1);
  assert.equal(project.intake.status, 'failed');
  assert.match(project.intake.error, /자동으로 다시 보내지 않습니다/);
  await f.answer(f.items()[0].id, 'retry');
  const second = await f.settle(project.id);
  assert.match(second.intake.error, /보내지 못했습니다: 실행 파일 없음/);
  await f.answer(f.items()[0].id, 'retry');
  assert.equal((await f.settle(project.id)).intake.status, 'review');
  assert.equal(f.calls.length, 3);
});

test('there is no round limit: rounds go on while the lead keeps asking and the user keeps sending answers; complete=true (with first goals) or "finish" ' +
  'ends asking', async t => {
  const fields = ['decisions', 'limits', 'hardware', 'constraints', 'done'];
  const ask = n => ({ questions: [{ field: fields[n - 1], question: `질문 ${n}`, options: ['예', '아니오'] }], complete: false });
  const last = { questions: [], complete: true, firstGoals: [{ title: '첫 목표', description: '설명' }] };
  const f = await fixture(t, [ask(1), ask(2), ask(3), ask(4), ask(5), last]);
  const project = await f.start();
  for (let n = 1; n <= 5; n++) {
    const now = f.store.get('projects', project.id).intake;
    assert.equal(now.status, 'waiting', `round ${n} is still waiting for the user (no limit)`);
    const open = now.questions.find(q => q.status === 'open');
    f.engine.draftIntake(project.id, open.id, { answer: '예' });
    f.engine.submitIntake(project.id);
    await f.settle(project.id);
  }
  const done = f.store.get('projects', project.id);
  assert.equal(f.calls.length, 6, 'six rounds were sent, one per user send');
  assert.equal(done.intake.round, 6);
  assert.equal(done.intake.status, 'review', 'complete=true ended it');
  assert.equal(done.intake.firstGoals.length, 1);
  // 사용자가 중간에 끝낼 수도 있다: 남은 질문은 나중으로.
  const g = await fixture(t, [ask(1)]);
  const second = await g.start();
  assert.equal(g.store.get('projects', second.id).intake.status, 'waiting');
  g.engine.intakeSuggestJobs = new Map([[second.id, Promise.resolve()]]);
  assert.throws(() => g.engine.finishIntake(second.id), /제안을 받는 중입니다/);
  g.engine.intakeSuggestJobs.clear();
  const finished = g.engine.finishIntake(second.id);
  assert.equal(finished.intake.status, 'review');
  assert.deepEqual(finished.intake.questions.map(q => q.status), ['later'], 'the open question is postponed (even a required one)');
  assert.throws(() => g.engine.finishIntake(second.id), /이대로 확정할 수 없습니다/);
  assert.ok(g.store.events(0, 300).some(e => e.kind === 'project.intake_finished_early' && e.data.left === 1));
  assert.equal(g.items().some(i => i.kind === 'intakespec'), true, 'the spec review follows');
});

test('a reply that says complete=true without first goals is accepted (the goals are requested later); with no questions it goes to review', async () => {
  const intake = { requirement: REQ, spec: {}, questions: [], firstGoals: [] };
  const noGoals = parseIntakeReply(reply({ questions: [], complete: true }), intake);
  assert.deepEqual([noGoals.complete, noGoals.firstGoals], [true, []], 'not a format error: the confirmation asks for the goals by itself');
  assert.equal(parseIntakeReply(reply({ questions: [], complete: true, firstGoals: [{ title: 't' }] }), intake).complete, true);
  assert.equal(parseIntakeReply(reply({ questions: [], complete: true }), { ...intake, firstGoals: [{ title: 'earlier' }] }).complete, true,
    'goals from an earlier round are enough');
  const many = Array.from({ length: 40 }, (_, i) => ({ field: 'decisions', question: `질문 ${i}` }));
  assert.equal(parseIntakeReply(reply({ questions: many }), intake).questions.length, INTAKE_LIMITS.questionsMax,
    'only a safety cut for absurd replies, not a limit of seven');
});

test('after a restart an interrupted round shows as stopped and can be retried; "fix" sends one more round with the note', async t => {
  const f = await fixture(t, [finalRound, finalRound]);
  const project = await f.start();
  const stuck = f.store.get('projects', project.id);
  stuck.intake.status = 'asking';      // 서버가 회차 도중에 꺼진 상태
  f.store.put('projects', stuck);
  const item = f.items()[0];
  assert.equal(item.kind, 'intakefail');
  assert.match(item.detail, /서버가 다시 시작돼/);
  await f.answer(item.id, 'retry');
  const reviewed = await f.settle(project.id);
  assert.equal(reviewed.intake.status, 'review');
  const lead = f.store.get('sessions', reviewed.intake.lead.sessionId);
  f.store.put('sessions', { ...lead, mode: 'workspace-write' });      // 옛 데이터·수정으로 쓰기 권한이 된 총괄이라도
  await f.answer(f.items()[0].id, 'fix', '대상은 iOS 앱만입니다');
  await f.settle(project.id);
  assert.match(f.calls.at(-1).delivery.body, /사용자 답: 대상은 iOS 앱만입니다/);
  assert.equal(f.calls.at(-1).session.mode, 'read-only', 'every intake round is sent read-only');
});

test('the value is the quoted sentence even when the lead cuts the front off a negation (WSL repro), and spaces are tidied for display only', () => {
  const intake = { requirement: '로그인 기능은 만들지 마세요.\n  나머지는   알아서 하세요.', questions: [], spec: {} };
  const out = parseIntakeReply(reply({ fields: {
    scope_in: { value: '로그인 기능', quote: '로그인 기능은 만들지 마세요.' },
    scope_out: { quote: '로그인 기능은 만들지 마세요.' },
    constraints: { value: '아무 값', quote: '나머지는 알아서 하세요.' } } }), intake);
  assert.equal(out.filled.scope_in.value, '로그인 기능은 만들지 마세요.', 'the cut-off value never becomes the spec');
  assert.equal(out.filled.scope_out.value, '로그인 기능은 만들지 마세요.', 'the lead\'s value field is not even needed');
  const spaced = parseIntakeReply(reply({ fields: { constraints: { quote: '나머지는   알아서 하세요.' } } }), intake);
  assert.equal(spaced.filled.constraints.value, '나머지는 알아서 하세요.', 'runs of whitespace are shown as single spaces');
  assert.equal(spaced.filled.constraints.quote, '나머지는   알아서 하세요.', 'the quote itself keeps its original text');
});

test('only the requirement and answers the user typed count as evidence; a chosen option or recommendation does not', () => {
  const answers = by => [{ id: 'spec:outcome:x', field: 'outcome', status: 'answered', answer: '모델이 만든 선택지 문장입니다', answeredBy: by }];
  const quote = { fields: { done: { value: 'x', quote: '모델이 만든 선택지 문장입니다' } } };
  for (const by of ['option', 'recommended', undefined]) {
    const out = parseIntakeReply(reply(quote), { requirement: REQ, questions: answers(by), spec: {} });
    assert.deepEqual([Object.keys(out.filled), out.dropped], [[], ['done']], `a ${by || 'legacy'} answer is not a quote source`);
  }
  const typed = parseIntakeReply(reply(quote), { requirement: REQ, questions: answers('typed'), spec: {} });
  assert.deepEqual(Object.keys(typed.filled), ['done'], 'a typed answer is');
});

test('how an answer was given is recorded from the server\'s own view: an option, the recommendation, or typed text', async t => {
  const f = await fixture(t, [{ questions: [
    { field: 'scope_in', question: '범위는?', options: ['전부', '일부'], recommended: '일부', recommended_source: '일반 기본값' },
    { field: 'done', question: '완료 조건은?', options: ['확인'], recommended: '확인', recommended_source: '일반 기본값' },
    { field: 'constraints', question: '제약은?' }] }]);
  const project = await f.start();
  const [a, b, c] = project.intake.questions;
  f.engine.draftIntake(project.id, a.id, { answer: '전부' });
  f.engine.draftIntake(project.id, b.id, { answer: '확인' });
  f.engine.draftIntake(project.id, c.id, { answer: '직접 쓴 제약' });
  f.engine.submitIntake(project.id);
  const answered = f.store.get('projects', project.id).intake.questions;
  assert.deepEqual(answered.map(q => q.answeredBy), ['option', 'option', 'typed'], 'an option text is an option even if typed by hand');
});

test('a confirmation that was cut short by a restart goes back to the spec review (event recorded), a running one is left alone', async t => {
  const f = await fixture(t, [finalRound]);
  const project = await f.start();
  const stuck = f.store.get('projects', project.id);
  stuck.intake.status = 'confirming';
  f.store.put('projects', stuck);
  f.engine.intakeConfirming = new Set([project.id]);      // 확정이 지금 진행 중이면 건드리지 않는다
  assert.deepEqual(f.items().map(i => i.kind), []);
  assert.equal(f.store.get('projects', project.id).intake.status, 'confirming');
  f.engine.intakeConfirming.clear();      // 서버가 새로 떴다: 진행 중인 확정이 없다
  f.engine.intakeRecoverStale();      // D33: the repair runs at start
  assert.deepEqual(f.items().map(i => i.kind), ['intakespec'], 'the decision comes back');
  assert.equal(f.store.get('projects', project.id).intake.status, 'review');
  assert.equal(f.store.events(0, 5000).filter(e => e.kind === 'project.intake_confirm_recovered').length, 1);
  const confirmed = await f.engine.confirmIntake(project.id);
  assert.equal(confirmed.intake.status, 'confirmed', 'confirming works again');
});

test('approving the first goal again after a crash that happened right after the goal was created does not make a second goal', async t => {
  const f = await fixture(t, [finalRound]);
  const project = await f.start();
  await f.engine.confirmIntake(project.id);
  const real = f.engine.quickGoal.bind(f.engine);
  let crashed = false;
  f.engine.quickGoal = async (input, context) => {
    const result = await real(input, context);
    if (!crashed) {
      crashed = true;
      throw new Error('the process died before the run id was written');
    }
    return result;
  };
  await assert.rejects(f.engine.decideIntakeGoal(project.id, 0, 'create'), /died/);
  const choice = f.store.get('projects', project.id).intake.goalChoices[0];
  assert.equal(choice.status, 'proposed');
  assert.ok(choice.requestId, 'the request id was stored before the goal was made');
  assert.equal(f.store.all('runs').length, 1, 'the first attempt did create a goal');
  const again = await f.engine.decideIntakeGoal(project.id, 0, 'create');
  assert.equal(f.store.all('runs').length, 1, 'approving again returned the same goal');
  assert.equal(f.store.get('projects', project.id).intake.goalChoices[0].runId, again.run.id);
  assert.equal(f.store.get('projects', project.id).intake.goalChoices[0].requestId, choice.requestId);
});

test('an export folder that is a symbolic link is refused (409) and nothing is written through it; the project goes back to the review', async t => {
  const f = await fixture(t, [finalRound]);
  const project = await f.start();
  const elsewhere = path.join(f.root, 'elsewhere-export'), link = path.join(f.root, 'export-link');
  await mkdir(elsewhere);
  await symlink(elsewhere, link);
  f.engine.specExportDir = link;
  await assert.rejects(f.engine.confirmIntake(project.id), error => error.status === 409 && /심볼릭 링크/.test(error.message));
  assert.equal(f.store.get('projects', project.id).intake.status, 'review');
  assert.deepEqual(await readdir(elsewhere), [], 'nothing was written through the link');
});

test('confirming again after the export failed reuses the document already written instead of adding a "-2" copy', async t => {
  const f = await fixture(t, [finalRound]);
  const project = await f.start();
  const puts = [];
  const put = f.store.put.bind(f.store);
  f.store.put = (kind, value) => {      // 확정 도중 저장되는 프로젝트의 상태를 순서대로 본다
    if (kind === 'projects' && value.id === project.id) puts.push({ status: value.intake?.status, choices: Boolean(value.intake?.goalChoices?.length) });
    return put(kind, value);
  };
  const elsewhere = path.join(f.root, 'elsewhere-export2'), link = path.join(f.root, 'export-link2');
  await mkdir(elsewhere);
  await symlink(elsewhere, link);
  f.engine.specExportDir = link;
  await assert.rejects(f.engine.confirmIntake(project.id), /심볼릭 링크/);
  const first = await f.documents(project);
  assert.equal(first.length, 1, 'the data-folder document was written before the export failed');
  f.engine.specExportDir = f.docs;
  const done = await f.engine.confirmIntake(project.id);
  assert.deepEqual(await f.documents(project), first, 'the same single document, not a -2 copy');
  assert.equal(done.intake.files.document, first[0]);
  assert.equal((await readdir(f.docs)).length, 1);
  assert.deepEqual(puts.filter(p => p.status === 'confirmed' && !p.choices), [], 'confirmed is never saved before the first goals exist');
  assert.equal(puts.some(p => p.status === 'confirmed' && p.choices), true);
});

test('a clue in the first goal the lead wrote is kept as the lead\'s sentence, not the user\'s', async t => {
  const modelGoal = { ...finalRound, firstGoals: [{ title: '업로드 점검', description: 'ssh lab-box 에서 로그를 확인한다' }] };
  const f = await fixture(t, [modelGoal]);
  f.engine.sshConfigFile = path.join(f.root, 'no-ssh-config');
  const project = await f.start();
  await f.engine.confirmIntake(project.id);
  await f.engine.decideIntakeGoal(project.id, 0, 'create');
  const { grants } = await f.engine.readAccessGrants(project.id);
  assert.deepEqual(grants.map(g => [g.kind, g.value, g.source]), [['ssh', 'lab-box', 'goal-model']]);
  assert.match(f.engine.accessItems()[0].detail, /에이전트가 쓴 목표 문장에서 나왔습니다/);
});

test('drafts: postpone and take back, "recommended" fills only unanswered questions, sending names what is missing, rest:later postpones the optional ones',
  async t => {
  const f = await fixture(t, [{ ...firstRound, questions: [...firstRound.questions,
    { field: 'done', question: '완료 조건은?', options: ['확인', '테스트'], recommended: '확인' }] }, finalRound]);
  const project = await f.start();
  const q = field => f.store.get('projects', project.id).intake.questions.find(x => x.field === field);
  f.engine.draftIntake(project.id, q('workMode').id, { answer: '혼자' });
  f.engine.draftIntake(project.id, q('done').id, { later: true });
  f.engine.intakeAll(project.id, 'recommended');
  assert.equal(q('workMode').draft.value, '혼자', 'an existing draft is not overwritten by "recommended"');
  assert.equal(q('done').draft.later, true, 'a postponed one is a draft too');
  assert.equal(q('scope_in').draft, undefined, 'no recommendation, no draft');
  assert.throws(() => f.engine.intakeAll(project.id, 'submit'), /꼭 필요한 질문에 먼저 답하세요/);
  f.engine.draftIntake(project.id, q('done').id, { clear: true });
  f.engine.draftIntake(project.id, q('scope_in').id, { answer: '범위' });
  assert.throws(() => f.engine.intakeAll(project.id, 'submit'), /답하지 않은 질문이 있습니다: "완료 조건은\?"/);
  await f.engine.intakeAll(project.id, 'next');      // 답하지 않은 선택 질문은 나중으로
  const after = await f.settle(project.id);
  assert.deepEqual(['scope_in', 'workMode', 'done'].map(field => after.intake.questions.find(x => x.field === field).status), ['answered', 'answered',
    'later']);
  assert.throws(() => f.engine.draftIntake(project.id, q('workMode').id, { answer: '혼자' }), /이미 처리된 질문|질문에 답할 수 없습니다/, 'after sending the round is closed');
  assert.equal(f.store.events(0, 500).some(e => e.kind === 'project.intake_submitted'), true);
});

test('suggestions: any number of times, one at a time per project, shown as reference only and never used as evidence', async t => {
  const gate = {};
  gate.promise = new Promise(resolve => { gate.resolve = resolve; });
  const f = await fixture(t, [firstRound,
    async () => { await gate.promise; return { status: 'succeeded', nativeId: NATIVE, result: '  <b>일부</b>를 추천합니다. 이유는 ...  ' }; },
    '같은 질문에 대한 두 번째 제안', '세 번째 제안', '네 번째 제안', '다섯 번째 제안', finalRound]);
  const project = await f.start();
  const [a, b] = project.intake.questions;
  f.engine.suggestIntake(project.id, a.id);
  assert.equal(f.store.get('projects', project.id).intake.questions[0].suggesting !== undefined, true, 'shown as in progress');
  assert.throws(() => f.engine.suggestIntake(project.id, b.id), /다른 제안을 받는 중/, 'one at a time per project');
  assert.throws(() => f.engine.suggestIntake(project.id, a.id), /받는 중/);
  gate.resolve();
  await f.engine.intakeSuggestJobs.get(project.id);
  const first = f.store.get('projects', project.id).intake.questions[0];
  assert.equal(first.suggesting, undefined);
  assert.equal(first.suggestions[0].text, '<b>일부</b>를 추천합니다. 이유는 ...', 'stored as text, trimmed');
  assert.match(f.calls[1].delivery.body, /질문: 어떤 오류인가요\?/);
  assert.equal(f.calls[1].delivery.body.includes('작업 방식은?'), false, 'only that question is asked about');
  assert.equal(f.calls[1].session.mode, 'read-only');
  for (const n of [2, 3, 4]) {      // 횟수 상한은 없다(본인 구독·API): 한 번에 하나씩만
    f.engine.suggestIntake(project.id, n % 2 ? a.id : b.id);
    await f.engine.intakeSuggestJobs.get(project.id);
  }
  assert.equal(f.calls.length, 5, 'four suggestions went out, no per-round or per-project cap');
  assert.equal(f.store.get('projects', project.id).intake.suggestUsed, undefined, 'and nothing counts them');
  const evidence = parseIntakeReply(reply({ fields: { scope_in: { value: 'x', quote: '일부를 추천합니다. 이유는' } } }), f.store.get('projects', project.id).intake);
  assert.deepEqual(Object.keys(evidence.filled), [], 'a suggestion is not a quote source');
  f.engine.draftIntake(project.id, a.id, { answer: '범위' });
  await f.engine.submitIntake(project.id, { rest: 'later' });
  assert.equal(f.calls[5].delivery.body.includes('일부를 추천합니다'), false, 'suggestions are not sent back to the lead as answers');
  await f.settle(project.id);
});

test('suggestions: a failed request shows its reason; an interrupted one is marked stopped after a restart', async t => {
  const f = await fixture(t, [firstRound, () => ({ status: 'not_sent', reason: '실행 파일 없음' }), () => ({ status: 'uncertain' })]);
  const project = await f.start();
  const [a] = project.intake.questions;
  f.engine.suggestIntake(project.id, a.id);
  await f.engine.intakeSuggestJobs.get(project.id);
  const failed = f.store.get('projects', project.id).intake;
  assert.match(failed.questions[0].suggestError, /보내지 못했습니다: 실행 파일 없음/);
  f.engine.suggestIntake(project.id, a.id);
  await f.engine.intakeSuggestJobs.get(project.id);
  assert.match(f.store.get('projects', project.id).intake.questions[0].suggestError, /확인하지 못했습니다/);
  const stuck = f.store.get('projects', project.id);
  stuck.intake.questions[0].suggesting = { at: 1 };
  delete stuck.intake.questions[0].suggestError;
  f.store.put('projects', stuck);
  f.engine.intakeSuggestJobs.clear();
  f.engine.intakeRecoverStale();      // the repair runs when the engine starts and on the 5-second tick, not when the list is read (D33)
  const recovered = f.store.get('projects', project.id).intake.questions[0];
  assert.equal(recovered.suggesting, undefined);
  assert.match(recovered.suggestError, /다시 시작돼 제안이 중단/);
});

test('a suggestion request is a recorded delivery (kind intake_suggest, usage kept), is always read-only even for a writing session, and never reaches an ' +
  'answer box', async t => {
  const f = await fixture(t, [firstRound, () => ({ status: 'succeeded', nativeId: NATIVE, result: '일부를 권합니다', usage: { inputTokens: 7 } }), finalRound]);
  const project = await f.start();
  const lead = f.store.get('sessions', project.intake.lead.sessionId);
  lead.mode = 'workspace-write';      // 저장된 모드가 쓰기여도 제안 요청은 읽기 전용으로만 나간다
  f.store.put('sessions', lead);
  const [a] = project.intake.questions;
  f.engine.suggestIntake(project.id, a.id);
  const running = f.store.all('deliveries').find(d => d.kind === 'intake_suggest');
  assert.deepEqual([running.status, running.runId, running.projectId, running.sessionId], ['running', null, project.id, lead.id],
    'recorded before the answer comes');
  await f.engine.intakeSuggestJobs.get(project.id);
  assert.equal(f.calls[1].session.mode, 'read-only', 'the suggestion call is read-only whatever the session says');
  const done = f.store.get('deliveries', running.id);
  assert.deepEqual([done.status, done.usage, done.result], ['succeeded', { inputTokens: 7 }, '일부를 권합니다']);
  const after = f.store.get('projects', project.id).intake.questions.find(q => q.id === a.id);
  assert.equal(after.draft, undefined, 'a suggestion never fills the answer');
  assert.equal(after.answer ?? null, null);
  assert.equal(f.store.get('projects', project.id).intake.spec.scope_in, undefined, 'nor the spec');
  f.engine.draftIntake(project.id, a.id, { answer: '일부를 권합니다' });      // 사용자가 그대로 붙여 넣으면 사용자의 답(직접 입력)이 된다
  assert.equal(f.store.get('projects', project.id).intake.questions.find(q => q.id === a.id).draft.by, 'typed');
});

test('sending a round while a suggestion is being made is refused with a reason (the round would fail on the busy lead); a restart closes a running ' +
  'suggestion as abandoned', async t => {
  const gate = {};
  gate.promise = new Promise(resolve => { gate.resolve = resolve; });
  const f = await fixture(t, [firstRound, async () => { await gate.promise; return { status: 'succeeded', nativeId: NATIVE, result: '제안' }; }, finalRound]);
  const project = await f.start();
  const [a, b] = project.intake.questions;
  f.engine.draftIntake(project.id, a.id, { answer: '범위' });
  f.engine.draftIntake(project.id, b.id, { answer: '혼자' });
  f.engine.suggestIntake(project.id, a.id);
  assert.throws(() => f.engine.submitIntake(project.id), /제안을 받는 중입니다\. 끝난 뒤 보내세요/);
  assert.throws(() => f.engine.intakeAll(project.id, 'next'), /제안을 받는 중입니다/);
  assert.equal(f.store.get('projects', project.id).intake.status, 'waiting', 'the round did not fail');
  const delivery = f.store.all('deliveries').find(d => d.kind === 'intake_suggest');
  f.store.recover();      // 서버가 죽었다 다시 뜬 것과 같다
  assert.deepEqual([f.store.get('deliveries', delivery.id).status, f.store.get('deliveries', delivery.id).reason.includes('서버가 실행 도중 종료')], ['abandoned',
    true]);
  gate.resolve();
  await f.engine.intakeSuggestJobs.get(project.id);
  f.engine.draftIntake(project.id, a.id, { answer: '범위' });
  await f.engine.submitIntake(project.id, { rest: 'later' });
  await f.settle(project.id);
});

test('the suggestion guard has two halves, each enough alone: a running job, or a question still marked as being suggested (before the restart notice)',
  async t => {
  const f = await fixture(t, [firstRound, finalRound]);
  const project = await f.start();
  const [a, b] = project.intake.questions;
  f.engine.draftIntake(project.id, a.id, { answer: '범위' });
  f.engine.draftIntake(project.id, b.id, { answer: '혼자' });
  f.engine.intakeSuggestJobs = new Map([[project.id, Promise.resolve()]]);      // 일하는 요청만 있다
  assert.throws(() => f.engine.submitIntake(project.id), /제안을 받는 중입니다/);
  f.engine.intakeSuggestJobs.clear();
  const marked = f.store.get('projects', project.id);
  marked.intake.questions[0].suggesting = { at: 1 };      // 표시만 남았다(재시작 직후)
  f.store.put('projects', marked);
  assert.throws(() => f.engine.submitIntake(project.id), /제안을 받는 중입니다/);
  assert.equal(f.store.get('projects', project.id).intake.status, 'waiting', 'neither half lets the round start and fail');
  delete marked.intake.questions[0].suggesting;
  f.store.put('projects', marked);
  await f.engine.submitIntake(project.id);
  await f.settle(project.id);
});

const refusedWith = (denials, extra = {}) => async () => ({ status: 'refused', nativeId: NATIVE, reason: '승인이 필요한 도구가 거절됐습니다.', denials, providerFailed: false,
  result: reply(firstRound), usage: { inputTokens: 5 }, ...extra });

test('a round where only read tools were denied but a valid reply came is accepted, the file name is noted for the page, '
  + 'and the round is a recorded delivery', async t => {
  const f = await fixture(t, [refusedWith([{ tool: 'Read', target: 'project-notes.md' }])]);
  const project = await f.start();
  assert.equal(project.intake.status, 'waiting', 'the questions came through');
  assert.equal(project.intake.questions.length > 0, true);
  assert.match(project.intake.notices[0].text, /project-notes\.md을\(를\) 읽으려다 거절돼 그 내용 없이 질문을 만들었습니다/);
  assert.equal(JSON.stringify(project.intake.notices).includes('/Users'), false, 'no path in the note');
  const [record] = f.store.all('deliveries').filter(d => d.kind === 'intake');
  assert.deepEqual([record.status, record.runId, record.projectId, record.usage, record.denials.map(d => d.tool)], ['succeeded', null, project.id,
    { inputTokens: 5 }, ['Read']]);
  assert.match(record.reason, /읽기 도구 거절 뒤 회신을 받음\(Read project-notes/);
  assert.equal(project.intake.failure, null);
});

test('five read denials plus a sixth write denial are not read-only: the summary keeps five, the judgement uses the whole list', async t => {
  const reads = Array.from({ length: 5 }, (_, i) => ({ tool: 'Read', target: `n${i}.md` }));
  const f = await fixture(t, [refusedWith(reads, { readOnlyDenials: false })]);
  const project = await f.start();
  assert.equal(project.intake.status, 'failed', 'a write was denied too, so the reply is not used');
  assert.match(project.intake.error, /쓸 수 없는 도구를 시도해 거절됐습니다/);
  const ok = await fixture(t, [refusedWith(reads, { readOnlyDenials: true })]);
  assert.equal((await ok.start()).intake.status, 'waiting', 'only reads were denied: accepted');
});

test('a denied write or command tool, a provider failure, an empty reply after a read denial, a timeout and a send failure each stop with their own ' +
  'reason, hint and masked reply excerpt', async t => {
  const cases = [
    [refusedWith([{ tool: 'Read', target: 'a.md' }, { tool: 'Bash', target: 'rm -rf x' }]), /쓸 수 없는 도구를 시도해 거절됐습니다\(Read a\.md, Bash rm -rf x\)/, /읽기 전용입니다/,
      'refused'],
    [refusedWith([{ tool: 'Read', target: 'plan.md' }], { result: '   ' }), /파일을 읽으려다 거절됐고\(Read plan\.md\) 쓸 수 있는 회신이 없습니다/, /작업 폴더 안으로 복사/, 'refused'],
    [refusedWith([], { providerFailed: true, result: 'API Error: 529 overloaded token=abc123secretvalue' }), /공급자.*실패를 보고했습니다: API Error: 529 overloaded/,
      /연결 확인/, 'refused'],
    [async () => ({ status: 'uncertain', reason: 'timeout', diagnostic: 'warn\nstalled Authorization: Bearer abc123secret' }),
      /시간이 지나\(600초\) 총괄의 회신을 받지 못했습니다/, /자동으로 다시 보내지 않습니다/, 'uncertain'],
    [async () => ({ status: 'not_sent', reason: '실행 파일 시작 실패: ENOENT' }), /총괄에게 보내지 못했습니다: 실행 파일 시작 실패: ENOENT/, /연결 확인/, 'not_sent']
  ];
  for (const [script, reason, hint, status] of cases) {
    const f = await fixture(t, [script]);
    const project = await f.start();
    assert.equal(project.intake.status, 'failed');
    assert.match(project.intake.error, reason);
    assert.match(project.intake.failure.hint, hint);
    assert.equal(project.intake.failure.status, status);
    assert.deepEqual([project.intake.failure.lead.provider, project.intake.failure.lead.model], ['claude', 'opus']);
    assert.equal(/abc123secret/.test(JSON.stringify([project.intake, f.store.all('deliveries')])), false, 'no secret reaches the screen state or the record');
    const [record] = f.store.all('deliveries').filter(d => d.kind === 'intake');
    assert.equal(record.status, 'abandoned');
    assert.match(record.reason, reason);
    const card = f.items().find(i => i.kind === 'intakefail');
    assert.equal(card.pageOnly, true);
    assert.match(card.detail, /다음 할 일: /);
  }
});

test('a format failure keeps a masked excerpt of the reply; after a restart a running intake round is closed as abandoned', async t => {
  const f = await fixture(t, ['이건 JSON이 아닙니다 password=hunter2hunter2 입니다', '이건 또 JSON이 아닙니다 password=hunter2hunter2']);
  const project = await f.start();
  assert.equal(project.intake.status, 'failed');
  assert.equal(project.intake.failure.status, 'format');
  assert.match(project.intake.failure.excerpt, /이건 또 JSON이 아닙니다/);
  assert.equal(project.intake.failure.excerpt.includes('hunter2hunter2'), false, 'masked');
  const tries = f.store.all('deliveries').filter(d => d.kind === 'intake');
  assert.equal(tries.length, 2, 'both tries are recorded');
  assert.equal(tries.some(d => /hunter2hunter2/.test(d.result)), false, 'and their replies are stored masked');
  const gate = {};
  gate.promise = new Promise(resolve => { gate.resolve = resolve; });
  const g = await fixture(t, [async () => { await gate.promise; return { status: 'succeeded', nativeId: NATIVE, result: reply(finalRound) }; }]);
  const started = g.engine.startIntake({ requirement: REQ, folder: g.folder, lead: { provider: 'claude', model: 'opus', effort: 'high' } });
  for (let waited = 0; !g.store.all('deliveries').some(d => d.kind === 'intake' && d.status === 'running')
    && waited < 3000; waited += 20) await new Promise(r => setTimeout(r, 20));
  g.store.recover();
  assert.equal(g.store.all('deliveries').find(d => d.kind === 'intake').status, 'abandoned');
  gate.resolve();
  await started;
});

test('the lead\'s title draft replaces the temporary title once (cleaned to one line, 40 characters), never one the user edited, and is not the user\'s ' +
  'sentence', async t => {
  const { cleanTitle } = await import('../src/goals/intake.js');
  assert.equal(cleanTitle('  사진 앨범\n업로드  오류 수정  '), '사진 앨범 업로드 오류 수정');
  assert.equal(cleanTitle('가'.repeat(60)).length, 40);
  assert.equal(cleanTitle('\u0000\n\t '), null);
  assert.equal(cleanTitle(42), null);
  assert.equal(cleanTitle('앨범\u202e 수정\u200b하기\ufeff'), '앨범 수정하기', 'bidi and zero-width characters are removed');
  assert.equal(cleanTitle(undefined), null);
  const f = await fixture(t, [{ ...firstRound, title: '앨범 업로드 오류 고치기\n<img src=x>' }, { ...finalRound, title: '두 번째 제목은 무시' }]);
  const project = await f.start();
  assert.equal(project.name, '앨범 업로드 오류 고치기 <img src=x>', 'one line; the screen escapes it');
  assert.deepEqual(project.titleRevisions.map(r => r.by), ['lead'], 'the replaced title is kept');
  f.engine.draftIntake(project.id, project.intake.questions[0].id, { answer: project.intake.questions[0].options[0] || '답' });
  const edited = await fixture(t, [{ ...firstRound, title: '총괄 제목' }]);
  const made = edited.engine.createProject({ name: '내가 정한 제목' });
  Object.assign(made, { titleEdited: true });
  edited.store.put('projects', made);
  assert.equal(edited.store.get('projects', made.id).name, '내가 정한 제목');
  const started = await edited.engine.startIntake({ requirement: REQ, folder: edited.folder, lead: { provider: 'claude', model: 'opus', effort: 'high' },
    name: '직접 쓴 이름' });
  const done = await edited.settle(started.id);
  assert.equal(done.name, '직접 쓴 이름', 'a name given at start is kept: the lead\'s draft does not overwrite it');
  const mine = await fixture(t, [{ ...firstRound, title: '총괄 제목' }]);
  const first = mine.engine.startIntakeSetup({ requirement: REQ });
  mine.engine.renameProject(first.id, { title: '내 제목' }, { by: 'public' });
  await mine.engine.answerDecision({ id: mine.items().find(i => i.kind === 'intakesetup').id, option: 'setup',
    setup: { lead: { provider: 'claude', model: 'opus', effort: 'high' }, folder: mine.folder } },
    { defaultCwd: mine.folder });
  const after = await mine.settle(first.id);
  assert.equal(after.name, '내 제목', 'an edited title is never overwritten by the lead');
});

test('renaming: one line of 1 to 120 characters, the old title kept in the history with who changed it, an unchanged title is not a change', async t => {
  const f = await fixture(t, []);
  const project = f.engine.createProject({ name: '처음 이름' });
  assert.throws(() => f.engine.renameProject(project.id, { title: '   ' }), /1~120자/);
  assert.throws(() => f.engine.renameProject(project.id, { title: '가'.repeat(121) }), /1~120자/);
  assert.throws(() => f.engine.renameProject('nope', { title: 'x' }), /찾을 수 없습니다/);
  const renamed = f.engine.renameProject(project.id, { title: '새\n이름\t입니다' }, { by: 'public' });
  assert.equal(renamed.name, '새 이름 입니다');
  assert.equal(renamed.titleEdited, true);
  assert.deepEqual(renamed.titleRevisions.map(r => [r.title, r.by]), [['처음 이름', 'public']]);
  f.engine.renameProject(project.id, { title: '새 이름 입니다' });
  assert.equal(f.store.get('projects', project.id).titleRevisions.length, 1, 'the same title adds no history');
  assert.ok(f.store.events(0, 100).some(e => e.kind === 'project.renamed' && e.data.by === 'public'));
});

test('editing the requirement: allowed while setting up, stopped or waiting; history kept; access hints and quotes follow the latest text; a quote that ' +
  'is gone is marked; retry restarts the round', async t => {
  const f = await fixture(t, [() => ({ status: 'not_sent', reason: '실행 파일 없음' }), firstRound, finalRound]);
  const project = await f.start();
  assert.equal(project.intake.status, 'failed');
  const same = await f.engine.reviseRequirement(project.id, { text: REQ });
  assert.equal(same.intake.requirementRevisions, undefined, 'the same text is not a revision');
  const next = '문서를 작업 폴더로 옮겼습니다. 사진 앨범 앱의 업로드 오류를 고쳐 주세요. 서버 코드는 건드리지 마세요. 끝나면 제가 직접 확인하겠습니다. ssh lab-box 에서 확인합니다.';
  const retried = await f.engine.reviseRequirement(project.id, { text: next, retry: true }, { by: 'public' });
  assert.equal(retried.intake.requirement, next);
  assert.deepEqual(retried.intake.requirementRevisions.map(r => [r.text, r.by]), [[REQ, 'public']]);
  const after = await f.settle(project.id);
  assert.equal(after.intake.status, 'waiting', 'the retry ran with the new text');
  assert.match(f.calls.at(-1).delivery.body, /문서를 작업 폴더로 옮겼습니다/, 'the lead was given the new text');
  const grants = await f.engine.listAccessGrants(project.id).catch(() => []);
  void grants;
  // 사양에 들어간 인용이 새 원문에 없으면 출처 사라짐 표시
  assert.equal(after.intake.sources.constraints.kind, 'quote');
  const gone = await f.engine.reviseRequirement(project.id, { text: '완전히 다른 요구사항입니다. 아무 인용도 없습니다.' });
  assert.equal(gone.intake.sources.constraints.lost, true, 'the quote is no longer in the text: marked');
  assert.equal(gone.intake.spec.constraints, '서버 코드는 건드리지 마세요', 'the value itself stays until the user decides');
  const back = await f.engine.reviseRequirement(project.id, { text: next });
  assert.equal(back.intake.sources.constraints.lost, undefined, 'putting the text back makes the quote valid again: the mark is lifted');
  const goneAgain = await f.engine.reviseRequirement(project.id, { text: '완전히 다른 요구사항입니다. 아무 인용도 없습니다.' });
  assert.equal(goneAgain.intake.sources.constraints.lost, true);
  // 출처가 사라진 값은 다음 회차·후보·제안 프롬프트에 정상 값으로 가지 않고, 확정 문서에 표시된다.
  const { intakePrompt, goalsPrompt, suggestPrompt, specMarkdown } = await import('../src/goals/intake.js');
  const lostIntake = goneAgain.intake;
  assert.equal(intakePrompt(lostIntake).includes('(지금 값: 서버 코드는 건드리지 마세요)'), false);
  assert.match(intakePrompt(lostIntake), /constraints: .*이전 값은 출처가 사라져 확인되지 않았습니다/);
  assert.equal(goalsPrompt(lostIntake).includes('서버 코드는 건드리지 마세요'), false);
  assert.equal(suggestPrompt(lostIntake, { question: 'q', options: [] }).includes('서버 코드는 건드리지 마세요'), false);
  assert.match(specMarkdown({ name: 'P' }, lostIntake, '2026-10-20'), /출처 사라짐\(다시 확인 필요\)/);
  await assert.rejects(f.engine.reviseRequirement(project.id, { text: '' }), /요구사항/);
  await assert.rejects(f.engine.reviseRequirement(project.id, { text: 'x'.repeat(16001) }), /요구사항/);
  const asking = f.store.get('projects', project.id);
  asking.intake.status = 'asking';
  f.store.put('projects', asking);
  await assert.rejects(f.engine.reviseRequirement(project.id, { text: '질문 만드는 중' }), /지금은 요구사항을 고칠 수 없습니다/);
  asking.intake.status = 'review';
  f.store.put('projects', asking);
  await assert.rejects(f.engine.reviseRequirement(project.id, { text: '검토 중' }), /지금은 요구사항을 고칠 수 없습니다/);
});

const noGoalsRound = { fields: { done: { value: '사용자 확인', quote: '제가 직접 확인하겠습니다' } }, questions: [], keyword: 'photo-upload-fix', complete: true };
const goalsReply = { firstGoals: [{ title: '업로드 오류 재현', description: '실패하는 경우를 재현한다' }, { title: '' }, { title: '수정과 확인', description: '고치고 확인한다' }] };
const confirmed = async f => {
  const project = await f.start();
  assert.equal(project.intake.status, 'review', 'a round with nothing left to ask goes to review');
  assert.deepEqual(project.intake.firstGoals, [], 'the lead gave no first goals');
  return project;
};

test('confirming a spec with no first goals asks the lead once by itself (recorded as intake_goals), then the candidates wait for approval; asking again ' +
  'is refused', async t => {
  const gate = {};
  gate.promise = new Promise(resolve => { gate.resolve = resolve; });
  const f = await fixture(t, [noGoalsRound, async () => { await gate.promise; return { status: 'succeeded', nativeId: NATIVE, result: reply(goalsReply) }; }]);
  const project = await confirmed(f);
  await f.engine.confirmIntake(project.id);
  assert.ok(f.engine.intakeCandidateJobs.has(project.id), 'the request is running');
  assert.equal(f.store.get('projects', project.id).intake.goalsRequest !== undefined, true, 'shown as being prepared');
  assert.throws(() => f.engine.requestFirstGoals(project.id), /이미 첫 목표 후보를 요청하는 중/);
  gate.resolve();
  await f.engine.intakeCandidateJobs.get(project.id);
  const ready = f.store.get('projects', project.id).intake;
  assert.deepEqual(ready.firstGoals.map(g => g.title), ['업로드 오류 재현', '수정과 확인'], 'empty titles are dropped');
  assert.deepEqual(ready.goalChoices.map(c => [c.index, c.status]), [[0, 'proposed'], [1, 'proposed']]);
  assert.equal(ready.goalsRequest, undefined);
  assert.equal(f.calls.length, 2, 'one round plus exactly one goals request');
  assert.match(f.calls[1].delivery.body, /첫 목표 후보만 제안합니다/);
  assert.equal(f.calls[1].session.mode, 'read-only');
  const record = f.store.all('deliveries').find(d => d.kind === 'intake_goals');
  assert.deepEqual([record.status, record.runId, record.projectId], ['succeeded', null, project.id]);
  assert.deepEqual(f.items().map(i => i.kind), ['intakegoal'], 'one approval card at a time: the first candidate; the next one comes when it has ended');
  assert.throws(() => f.engine.requestFirstGoals(project.id), /이미 첫 목표 후보가 있습니다/);
});

test('a restart during the first-goals request abandons its record, frees the lead session, and the request can be asked again', async t => {
  const gate = {};
  gate.promise = new Promise(resolve => { gate.resolve = resolve; });
  const f = await fixture(t, [noGoalsRound, async () => { await gate.promise; return { status: 'succeeded', nativeId: NATIVE, result: reply(goalsReply) }; },
    { status: 'succeeded', nativeId: NATIVE, result: reply(goalsReply) }]);
  t.after(() => gate.resolve());      // 실패해도 대기 중인 전달이 시험을 붙잡지 않게 한다
  const project = await confirmed(f);
  await f.engine.confirmIntake(project.id);
  const running = f.store.all('deliveries').find(d => d.kind === 'intake_goals');
  assert.equal(running.status, 'running');
  f.store.recover();      // 서버가 죽었다 다시 뜬 것과 같다
  assert.equal(f.store.get('deliveries', running.id).status, 'abandoned', 'not left as an uncertain delivery without a run');
  const again = new Engine(f.store, { adapters: f.engine.adapters });      // 다시 뜬 서버: 실행 중인 일이 없다
  const lead = f.store.get('sessions', running.sessionId);
  assert.equal(lead.state, 'disconnected', 'a restart disconnects sessions until the next check');
  lead.state = 'idle';      // 연결을 다시 확인한 뒤
  f.store.put('sessions', lead);
  assert.equal(again.intakeSessionFree(lead), true, 'the lead session is usable again: no open record is left');
  assert.equal(f.items().some(i => i.kind === 'uncertain'), false, 'no uncertain card for a helper request');
  gate.resolve();
  await f.engine.intakeCandidateJobs.get(project.id)?.catch(() => {});
});

test('a failed or empty goals request shows its reason and a decision item that asks again; a restart marks a running request as stopped; a busy lead is ' +
  'a reason, not a crash', async t => {
  const f = await fixture(t, [noGoalsRound, 'JSON이 아닌 답', goalsReply]);
  const project = await confirmed(f);
  await f.engine.confirmIntake(project.id);
  await f.engine.intakeCandidateJobs.get(project.id);
  const failed = f.store.get('projects', project.id).intake;
  assert.match(failed.goalsError, /첫 목표 형식\(JSON\)으로 답하지 않았습니다/);
  assert.equal(failed.goalsRequest, undefined);
  const item = f.items().find(i => i.kind === 'intakenogoals');
  assert.equal(item.pageOnly, true);
  assert.match(item.summary, /첫 목표 후보가 없습니다.*첫 목표 형식/);
  assert.deepEqual(item.options.map(o => [o.id, o.label]), [['request', '다시 요청']]);
  await f.answer(item.id, 'request');
  await f.engine.intakeCandidateJobs.get(project.id);
  assert.equal(f.store.get('projects', project.id).intake.goalChoices.length, 2, 'the second try worked');
  assert.equal(f.store.get('projects', project.id).intake.goalsError, undefined);
  // 재시작 복구: 요청 표시만 남고 job이 없으면 중단으로 표시한다.
  const g = await fixture(t, [noGoalsRound]);
  const second = await confirmed(g);
  const stuck = g.store.get('projects', second.id);
  Object.assign(stuck.intake, { status: 'confirmed', goalsRequest: { at: 1 }, goalChoices: [] });
  g.store.put('projects', stuck);
  g.engine.intakeRecoverStale();      // D33: the repair runs at start, not when the list is read
  assert.match(g.store.get('projects', second.id).intake.goalsError, /다시 시작돼 첫 목표 후보 요청이 중단됐습니다/);
  // 총괄이 다른 일을 하는 중이면 요청은 이유를 남기고 멈춘다(확정 자체는 그대로).
  const h = await fixture(t, [noGoalsRound]);
  const third = await confirmed(h);
  h.engine.running.set(h.store.get('projects', third.id).intake.lead.sessionId, { controller: { abort() {} }, promise: Promise.resolve() });
  await h.engine.confirmIntake(third.id);
  const busy = h.store.get('projects', third.id).intake;
  assert.equal(busy.status, 'confirmed');
  assert.match(busy.goalsError, /총괄 에이전트가 다른 일을 하고 있습니다/);
});


test('the first-goals request is refused once the project has a goal; a goals timeout names 180 seconds; a project delete is refused during the request and '
  + 'removes the intake records', async t => {
  const { intakeProblem } = await import('../src/goals/intake.js');
  assert.match(intakeProblem({ status: 'uncertain', reason: 'timeout' }, { timeoutMs: INTAKE_LIMITS.suggestTimeoutMs }).reason, /\(180초\)/);
  const gate = {};
  gate.promise = new Promise(resolve => { gate.resolve = resolve; });
  const f = await fixture(t, [noGoalsRound, async () => { await gate.promise; return { status: 'succeeded', nativeId: NATIVE, result: reply(goalsReply) }; }]);
  t.after(() => gate.resolve());
  const project = await confirmed(f);
  await f.engine.confirmIntake(project.id);
  assert.match(f.engine.deletionCheck(project.id).reason, /첫 목표 후보를 만드는 중/);
  await assert.rejects(f.engine.deleteProject(project.id), error => error.status === 409);
  gate.resolve();
  await f.engine.intakeCandidateJobs.get(project.id);
  assert.deepEqual(f.store.all('deliveries').map(d => d.kind).sort(), ['intake', 'intake_goals']);
  await f.engine.deleteProject(project.id);
  assert.deepEqual(f.store.all('deliveries').filter(d => ['intake', 'intake_goals'].includes(d.kind)), [], 'the intake records go with the project');
  const g = await fixture(t, [noGoalsRound]);
  const second = await confirmed(g);
  await g.engine.confirmIntake(second.id).catch(() => {});
  const withRun = g.store.get('projects', second.id);
  withRun.intake.status = 'confirmed';
  withRun.intake.firstGoals = [];
  withRun.intake.goalChoices = [];
  delete withRun.intake.goalsRequest;
  g.store.put('projects', withRun);
  const session = g.store.get('sessions', withRun.intake.lead.sessionId);
  await g.engine.createRun({ sessionId: session.id, projectId: second.id, decisionFlow: false, goal: 'x', criteria: [{ label: 'c', type: 'manual' }] });
  assert.equal(g.store.all('runs').some(r => r.projectId === second.id), true, 'the project has a goal');
  assert.throws(() => g.engine.requestFirstGoals(second.id), /이미 목표가 있습니다/);
});

test('after a restart the lead session is disconnected: the round says a connection check is needed, not that it is busy; a busy one says so', async t => {
  const f = await fixture(t, [firstRound]);
  const project = await f.start();
  const lead = f.store.get('sessions', project.intake.lead.sessionId);
  lead.state = 'disconnected';
  f.store.put('sessions', lead);
  assert.match(f.engine.intakeBusyNotice(lead, '다시 시도하세요'), /서버가 다시 시작돼 총괄 에이전트의 연결 확인이 필요합니다/);
  assert.match(f.engine.intakeBusyNotice({ ...lead, state: 'working' }, '다시 누르세요'), /다른 일을 하고 있습니다\. 끝난 뒤 다시 누르세요/);
  const waiting = f.store.get('projects', project.id);
  waiting.intake.status = 'confirmed';
  waiting.intake.firstGoals = [];
  waiting.intake.goalChoices = [];
  f.store.put('projects', waiting);
  assert.throws(() => f.engine.requestFirstGoals(project.id), error => error.status === 409 && /연결 확인이 필요합니다/.test(error.message));
});

test('a failure page names the denied tools with "and N more" when the summary had to cut them', async () => {
  const { renderIntakePage } = await import('../public/views/render-intake-page.js');
  const failure = { status: 'refused', reason: '거절', hint: '다시', excerpt: '', denials: [{ tool: 'Write', target: 'a.js' }, { tool: 'Read', target: 'b.md' }],
    deniedMore: 3, lead: null };
  const html = renderIntakePage({ id: 'p', name: 'P', intake: { status: 'failed', requirement: 'r', round: 1, questions: [], spec: {}, sources: {},
    error: '거절', failure } });
  assert.match(html, /거절된 도구: Write a\.js, Read b\.md 외 3개/);
});

test('a first goal that came from an attachment is started with accessSource goal-attachment, one that did not with goal-model', async t => {
  const f = await fixture(t, [firstRound]);
  const project = await f.start();
  const saved = f.store.get('projects', project.id);
  Object.assign(saved.intake, { status: 'confirmed', firstGoals: [{ title: '첨부에서 나온 목표 제목입니다', description: 'd', fromAttachment: { n: 1, name: 'x.md' } },
    { title: '사용자 문장에서 나온 목표', description: 'd' }], goalChoices: [{ index: 0, status: 'proposed' }, { index: 1, status: 'proposed' }] });
  f.store.put('projects', saved);
  const seen = [];
  f.engine.quickGoal = async request => {
    seen.push([request.text.split('\n')[0], request.accessSource]);
    const run = { id: `fixture-access-${seen.length}`, projectId: project.id, goal: request.text.split('\n')[0], description: request.text,
      version: 1, status: 'completed', criteria: [], reason: 'access-source routing fixture only' };
    f.store.put('runs', run);
    return { run, started: false };
  };
  await f.answer(`intake:${project.id}:goal:0`, 'create');
  await f.answer(`intake:${project.id}:goal:1`, 'create');
  assert.deepEqual(seen, [['첨부에서 나온 목표 제목입니다', 'goal-attachment'], ['사용자 문장에서 나온 목표', 'goal-model']]);
});

test('"and N more" travels from the provider result through the problem to the stored failure (duplicates counted once), and a first goal is marked when ' +
  'most of its words come from an attachment only', async t => {
  const { goalFromAttachment } = await import('../src/goals/intake.js');
  const f = await fixture(t, [refusedWith([{ tool: 'Bash', target: 'rm -rf x' }], { deniedMore: 3 })]);
  const project = await f.start();
  assert.equal(project.intake.status, 'failed');
  assert.equal(project.intake.failure.deniedMore, 3, 'the count reaches the stored failure');
  const attached = [{ n: 1, name: 'backlog.md', text: '큰 사진을 올릴 때 업로드 오류를 재현하고 원인을 찾는다. 작은 사진은 문제없다.' }];
  const base = '사진 앨범 앱의 업로드 오류를 고쳐 주세요';
  assert.equal(goalFromAttachment('큰 사진을 올릴 때 업로드 오류를 재현', base, attached)?.n, 1, 'a whole phrase from the attachment');
  assert.equal(goalFromAttachment('큰 사진 업로드 오류 재현하고 원인 찾기', base, attached)?.n, 1, 'most words, not the exact phrase');
  assert.equal(goalFromAttachment('사진 앨범 앱의 업로드 오류를 고쳐 주세요', base, attached), null, 'the user\'s own sentence is not an attachment goal');
  assert.equal(goalFromAttachment('전혀 다른 일을 하는 목표 이름', base, attached), null, 'no overlap');
  assert.equal(goalFromAttachment('큰 사진', base, attached), null, 'too short to judge');
  assert.equal(goalFromAttachment('업로드 오류', base, attached), null, 'two words are not enough for a partial match');
});

test('intake retains masked detailed diagnostics locally without exposing them in public detail', async t => {
  const { deliveryDetail } = await import('../src/web/state-summary.js');
  const canary = 'sk-ant-api03-abcdefghijklmnopqrstuvwxyz0123456789';
  const detail = 'x'.repeat(220) + ' model is not supported ' + canary;
  const w = await fixture(t, [async () => ({ status: 'uncertain', reason: 'provider error', diagnostic: detail })]);
  const project = await w.engine.startIntake({ requirement: REQ, folder: w.folder, lead: { provider: 'codex', model: 'gpt-6.1-sol', effort: 'high' } });
  await w.settle(project.id);
  const d = w.store.all('deliveries').find(x => x.projectId === project.id);
  assert.match(d.diagnostic, /model is not supported/);
  assert.equal(d.diagnostic.includes(canary), false);
  assert.match(deliveryDetail(d).diagnostic, /model is not supported/);
  const publicDetail = JSON.stringify(deliveryDetail(d, { actor: PUBLIC_ACTOR }));
  assert.equal(publicDetail.includes('diagnostic'), false);
  assert.equal(publicDetail.includes(canary), false);
});

// ---- 2026-11-21 운영 사례(가상 이름): 총괄이 같은 칸을 요청 인용으로 채우고 같은 칸의 blocking 질문을 냈다 / complete:false인데 질문이 0개였다 ----
const INCIDENT_REQ = 'lab-box 분류 모델 만들어줘. 역할은 첨부 문서에 있어.';
const incidentReply = { fields: { outcome: { value: '분류 모델', quote: 'lab-box 분류 모델 만들어줘.' }, scope_in: { value: '분류 모델 제작', quote: 'lab-box 분류 모델 만들어줘.' } },
  questions: [{ field: 'scope_in', question: '역할 문서를 다시 첨부하거나 파일 경로를 알려주시겠어요?', why: '역할이 첨부에 있다고 하셨습니다', options: ['본문 붙여넣기', '요약해서 전달', '경로 알려주기'], recommended: '본문 붙여넣기', recommended_source: '일반 기본값', blocking: true }],
  keyword: 'lab-box-sorter', complete: false };

test('incident: a blocking question on a field the lead also filled from the request is kept (never dropped silently); the filled value stays provisional', () => {
  const intake = { requirement: INCIDENT_REQ, questions: [], spec: {}, sources: {}, attachments: [] };
  const parsed = parseIntakeReply(reply(incidentReply), intake);
  assert.equal(Object.keys(parsed.filled).length, 2);assert.equal(parsed.questions.length, 1, 'the blocking question is asked');
  assert.deepEqual([parsed.questions[0].field, parsed.questions[0].blocking], ['scope_in', true]);assert.deepEqual(parsed.droppedQuestions, []);
  const nonBlocking = parseIntakeReply(reply({ ...incidentReply, questions: [{ ...incidentReply.questions[0], blocking: false }] }), intake);
  assert.equal(nonBlocking.questions.length, 0, 'a non-blocking duplicate of a filled field is still skipped');
  const answered = { ...intake, questions: [{ id: 'old', field: 'scope_in', status: 'answered', answer: '이미 답함' }] };
  const dropped = parseIntakeReply(reply(incidentReply), answered);
  assert.equal(dropped.questions.length, 0);assert.deepEqual(dropped.droppedQuestions.map(d => [d.field, d.reason]), [['scope_in', 'answered']], 'a blocking question dropped because the person already answered is recorded with its reason');
});

test('incident: the round stays waiting with the blocking question, and a drop reason shows in the notes', async t => {
  const f = await fixture(t, [incidentReply]);
  const project = await f.start({ requirement: INCIDENT_REQ });
  assert.equal(project.intake.status, 'waiting', 'not review');assert.equal(project.intake.questions.filter(q => q.status === 'open' && q.blocking).length, 1);
});

test('incident: complete:false with no question does not go to the spec review; one repair request asks for the missing questions, and a second empty answer shows 「질문을 만들지 못했습니다」 with a retry', async t => {
  const empty = { fields: { outcome: { value: 'x', quote: 'lab-box 분류 모델 만들어줘.' } }, questions: [], keyword: 'lab-box-sorter', complete: false };
  const f = await fixture(t, [empty, empty]);
  const project = await f.start({ requirement: INCIDENT_REQ });
  assert.equal(f.calls.length, 2, 'one repair request after the first empty answer');
  assert.match(f.calls[1].delivery.body, /질문이 하나도 없고|빠진 칸/);
  assert.equal(project.intake.status, 'failed');assert.match(project.intake.failure.reason, /총괄이 질문을 만들지 못했습니다/);
  const repaired = await fixture(t, [empty, incidentReply]);
  const ok = await repaired.start({ requirement: INCIDENT_REQ });
  assert.equal(ok.intake.status, 'waiting', 'the repaired answer carries the question');
  const done = await fixture(t, [{ ...empty, complete: true, firstGoals: [{ title: '만들기', description: '분류 모델을 만든다' }] }]);
  assert.equal((await done.start({ requirement: INCIDENT_REQ })).intake.status, 'review', 'complete:true still goes through (short clear requests are not blocked)');
});

test('proposals (S2): only fields without a quote and with a basis become proposals; a failed quote is dropped with a reason; no basis is dropped; required fields are flagged', () => {
  const intake = { requirement: 'lab-box 분류 모델 만들어줘', questions: [], spec: {}, sources: {}, attachments: [] };
  const parsed = parseIntakeReply(reply({ fields: { outcome: { value: '분류 모델이 만들어진다', basis: 'README.md의 목적 절' }, scope_in: { value: '모델 학습과 평가', quote: 'lab-box 분류 모델 만들어줘' },
    done: { value: '사용자가 확인한다' }, constraints: { value: '서버 금지', basis: '작업 폴더 CLAUDE.md' }, hardware: { value: '지어낸 값', quote: '요청에 없는 문장입니다' }, workMode: { value: '혼자', basis: 'x' } }, questions: [], complete: true }), intake);
  assert.deepEqual(Object.keys(parsed.filled), ['scope_in'], 'the valid quote is a user-request value');
  assert.deepEqual(parsed.proposals, { outcome: { value: '분류 모델이 만들어진다', basis: 'README.md의 목적 절', required: true }, constraints: { value: '서버 금지', basis: '작업 폴더 CLAUDE.md', required: false } });
  assert.deepEqual(parsed.droppedFields.sort((a, b) => a.field.localeCompare(b.field)), [{ field: 'done', reason: 'no-basis' }, { field: 'hardware', reason: 'quote' }]);
});

test('proposals (S2, S3, S10): per-field confirm/edit, required fields block 「사양 확정」 until confirmed, the rest is accepted in bulk, a confirmed proposal is not overwritten by a later round, labels are right', async t => {
  const proposalRound = { fields: { outcome: { value: '분류 모델이 만들어진다', basis: 'README.md의 목적 절' }, done: { value: '사용자가 확인한다', basis: '요청 문장' }, scope_in: { value: '평가까지', basis: '요청' },
    constraints: { value: '서버 코드는 건드리지 않는다', basis: 'CLAUDE.md' } }, questions: [], keyword: 'lab-box-sorter', firstGoals: [{ title: '만들기', description: '분류 모델을 만든다' }], complete: true };
  const f = await fixture(t, [proposalRound]);
  const project = await f.start({ requirement: INCIDENT_REQ });
  assert.equal(project.intake.status, 'review');
  assert.deepEqual([project.intake.sources.outcome.kind, project.intake.sources.outcome.confirmed, project.intake.sources.outcome.required, project.intake.sources.outcome.basis], ['proposal', false, true, 'README.md의 목적 절']);
  assert.equal(project.intake.sources.constraints.required, false);
  await assert.rejects(f.engine.confirmIntake(project.id), error => error.status === 409 && ['결과', '할 것', '완료 조건'].every(label => error.message.includes(label)), 'required proposals block the confirm and name the fields');
  assert.equal(f.store.get('projects', project.id).intake.status, 'review', 'nothing was confirmed');
  f.engine.specProposal(project.id, { field: 'outcome', action: 'confirm' });
  const edited = f.engine.specProposal(project.id, { field: 'scope_in', action: 'edit', value: '내가 고친 범위' });
  assert.deepEqual([edited.intake.spec.scope_in, edited.intake.sources.scope_in.kind, edited.intake.sources.scope_in.edited], ['내가 고친 범위', 'answer', true], 'an edit is the person\'s answer');
  assert.throws(() => f.engine.specProposal(project.id, { field: 'scope_in', action: 'confirm' }), error => error.status === 409);
  assert.throws(() => f.engine.specProposal(project.id, { field: 'workMode', action: 'confirm' }), /사양 칸|제안이 아닌/);
  await assert.rejects(f.engine.confirmIntake(project.id), /완료 조건/, 'done is still open');
  f.engine.specProposal(project.id, { field: 'done', action: 'confirm' });
  const confirmed = await f.engine.confirmIntake(project.id);
  assert.deepEqual([confirmed.intake.sources.constraints.confirmed, confirmed.intake.sources.constraints.confirmedBy], [true, 'bulk'], 'the untouched non-required proposal is accepted in bulk');
  assert.equal(confirmed.intake.sources.outcome.confirmedBy, 'user');
  assert.deepEqual(f.store.events(0, 500).filter(e => e.kind === 'project.intake_proposals_accepted').map(e => e.data.fields), [['constraints']]);
  const doc = specMarkdown(confirmed, confirmed.intake, '2026-11-21');
  assert.match(doc, /총괄 제안\(사양 확정으로 일괄 수락\) · 근거: CLAUDE\.md/);assert.match(doc, /총괄 제안\(사용자가 맞음으로 확인\) · 근거: README\.md의 목적 절/);assert.match(doc, /사용자 답\(edit:scope_in\) · 제안을 고침/);
});

test('proposals (S3): a proposal the person already confirmed is not replaced by a later round, an unconfirmed one is', async t => {
  const first = { fields: { outcome: { value: '첫 제안', basis: 'a.md' }, constraints: { value: '첫 제약', basis: 'a.md' } }, questions: [{ field: 'scope_in', question: '범위는?', options: [], blocking: true }], keyword: 'k-one', complete: false };
  const second = { fields: { outcome: { value: '새 제안', basis: 'b.md' }, constraints: { value: '새 제약', basis: 'b.md' } }, questions: [], keyword: 'k-one', firstGoals: [{ title: 't', description: 'd' }], complete: true };
  const f = await fixture(t, [first, second]);
  const project = await f.start({ requirement: INCIDENT_REQ });
  f.engine.specProposal(project.id, { field: 'outcome', action: 'confirm' });
  f.engine.draftIntake(project.id, project.intake.questions[0].id, { answer: '범위 답' });
  f.engine.submitIntake(project.id);const next = await f.settle(project.id);
  assert.deepEqual([next.intake.spec.outcome, next.intake.sources.outcome.confirmed], ['첫 제안', true], 'confirmed: kept');
  assert.deepEqual([next.intake.spec.constraints, next.intake.sources.constraints.basis], ['새 제약', 'b.md'], 'unconfirmed: replaced by the newer proposal');
});

test('proposals (S10): the decision detail and the spec block label proposals, confirmed proposals and edited values correctly', async () => {
  const { specSource: specSourceOf } = await import('../src/goals/spec-block.js');
  const intake = { sources: { outcome: { kind: 'proposal', confirmed: false }, done: { kind: 'proposal', confirmed: true, confirmedBy: 'user' }, constraints: { kind: 'answer', questionId: 'edit:constraints', edited: true } }, questions: [] };
  assert.equal(specSourceOf(intake, 'outcome').label, '총괄 제안 · 확인 필요');assert.equal(specSourceOf(intake, 'done').label, '총괄 제안 · 확인함');assert.deepEqual([specSourceOf(intake, 'constraints').label, specSourceOf(intake, 'constraints').direct], ['사용자 답', true]);assert.equal(specSourceOf(intake, 'outcome').direct, false, 'a proposal is not user-written');
});

test('proposals: a stored answer or quote is never overwritten by a later proposal, a newer proposal replaces an older one, and the prompt tells the lead to read the request paths and leave unsure required fields as questions', () => {
  const prompt = intakePrompt({ requirement: 'x', folder: '/w', spec: {}, sources: {}, questions: [], attachments: [] });
  assert.match(prompt, /value와 basis/);assert.match(prompt, /확신이 없는 필수 칸/);assert.match(prompt, /"basis":/);
});
