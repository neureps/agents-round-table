import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, realpath } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { Store } from '../src/core/store.js';
import { Engine } from '../src/engine.js';
import { CliAdapters } from '../src/agents/adapters.js';
import { completionDefinitions, localizeDefaultCriteria } from '../src/goals/tasks.js';
import { seatName, projectText } from '../src/core/reply-language.js';
import { localizeResponse } from '../public/shared/localize.js';
import { setLocale, m, render } from '../public/i18n/index.js';
import { fakeCodexModels } from './fixtures/fake-codex-models.js';
import { stripAppContext } from '../src/goals/app-context.js';
import { specTable } from '../public/views/render-intake.js';
import { modelStatus } from '../public/views/render-model-hint.js';
import { renderRoundtableSeats } from '../public/views/render-ide-shell.js';
import { needText, needTextMsg } from '../src/goals/quiet/needs.js';
import { accessExplanationMsg, plainReasonMsg } from '../src/goals/plain-report.js';
import { isFragment, parseIntakeReply } from '../src/goals/intake/parse.js';
import { quietMissing } from '../src/goals/quiet-v2.js';
import { parseChatReply } from '../src/goals/chat/actions.js';
import { REASON } from '../src/core/reason-codes.js';
import { renderProjectChatFeed } from '../public/views/render-project-chat.js';
import { renderManualBody, coordinatorAdvice, recommendsFix } from '../public/views/render-manual.js';

// 영어 실제 실행에서 찾은 한국어(결함 113~117). 한국어 프로젝트의 저장값은 그대로다.
async function world(t) {
  const adapters = new CliAdapters();
  adapters.codexModels = fakeCodexModels();
  const store = new Store(), engine = new Engine(store, { adapters });
  adapters.deliver = async () => ({ status: 'succeeded', result: 'Conclusion: ok\nStatus: Done' });
  t.after(async () => { await engine.shutdown(); store.close(); });
  const cwd = await realpath(await mkdtemp(path.join(os.tmpdir(), 'rt-en-')));
  return { engine, store, cwd };
}

for (const language of ['en', 'ko']) {
  test(`${language} project: default criteria names, the coordinator name and the live line`, async t => {
    const w = await world(t), en = language === 'en';
    const project = w.engine.createProject({ name: 'p', currentLocale: language });
    assert.equal(`p ${seatName(project, 'lead')}`, en ? 'p Coordinator' : 'p 총괄');
    assert.equal(projectText(project, '후속 수정', 'Follow-up fix'), en ? 'Follow-up fix' : '후속 수정');
    const session = await w.engine.createSession({ provider: 'claude', cwd: w.cwd, mode: 'workspace-write', name: 'worker', role: 'actor' });
    const run = await w.engine.createRun({ projectId: project.id, sessionId: session.id, workMode: 'general', goal: 'Add a CLI', description: 'Add it', completion: 'confirm' });
    const labels = run.criteria.map(c => c.label);
    if (en) assert.deepEqual(labels, ['The responsible agent reports the result of the assigned work with evidence', 'You check the result and mark it complete']);
    else assert.deepEqual(labels, ['담당 에이전트가 지정한 할 일의 수행 결과와 근거를 보고한다', '사용자가 결과를 확인하고 완료로 정한다']);
  });
}

test('only the app default names are translated; a stored Korean default reads in English on an English screen', () => {
  const own = localizeDefaultCriteria([{ id: 'user_confirm', label: '내가 쓴 조건' }, ...completionDefinitions('command', 'node --test')], 'en').map(c => c.label);
  assert.deepEqual(own, ['내가 쓴 조건', 'The responsible agent reports the result of the assigned work with evidence', 'Check command passes: node --test']);
  const response = () => ({ criteria: [{ id: 'user_confirm', label: '사용자가 결과를 확인하고 완료로 정한다' }, { id: 'x', label: '내 조건' }] });
  assert.equal(localizeResponse(response()).criteria[0].label, '사용자가 결과를 확인하고 완료로 정한다');
  setLocale('en');
  try {
    const shown = localizeResponse(response());
    assert.equal(shown.criteria[0].label, 'You check the result and mark it complete');
    assert.equal(shown.criteria[1].label, '내 조건');
    assert.equal(localizeResponse({ detail: REASON.manualApproved }).detail, 'You checked the result and approved it.');
  } finally { setLocale('ko'); }
});

test('app lines in the live conversation are stored with keys and read in the screen language', async t => {
  const w = await world(t), delivery = { id: 'd1', kind: 'intake', body: 'x', sessionId: 's', projectId: 'p' };
  w.store.put('deliveries', delivery);
  w.engine.recordStream('d1', { type: 'supervisor', subtype: 'intake', summary: m('srvcards.stream.intake'), text: 'body' });
  w.engine.recordStream('d1', { type: 'approval', text: m('srvcards.stream.approvalWaiting', 'Bash') });
  setLocale('en');
  try {
    const lines = localizeResponse(w.engine.streamView('d1')).entries.map(row => row.entry);
    assert.equal(lines[0].summary, 'Asking the Coordinator to analyze the request and write the spec');
    assert.equal(lines[1].text, 'Waiting for your approval: Bash');
  } finally { setLocale('ko'); }
});

test('deleting an English project also removes the coordinator it created', async t => {
  const w = await world(t);
  const project = w.engine.startIntakeSetup({ requirement: 'Build a small tool', currentLocale: 'en' });
  w.engine.detectAgents = async () => [{ provider: 'codex', usable: true }, { provider: 'claude', usable: true }];
  await w.engine.finishIntakeSetup(project.id, { folder: w.cwd, mode: 'step', roles: { workMode: 'pair', worker: { provider: 'claude', model: 'sonnet' } },
    lead: { kind: 'new', provider: 'codex', confirm: true, model: 'gpt-6-sol', effort: 'high' } });
  await w.engine.intakeJobs?.get(project.id);
  const lead = w.store.all('sessions').find(s => s.createdFor === project.id);
  assert.match(lead.name, / Coordinator$/);
  assert.ok(w.engine.projectSessions(project.id).some(s => s.id === lead.id));
});

// 결함 119: 앱이 보낸 「남은 일 확인」의 JSON 답은 대화에서 한 줄로 보이고 원문은 접는다.
for (const language of ['ko', 'en']) {
  test(`${language}: a done/reason JSON answer is shown as one line in the chat`, async t => {
    const w = await world(t), project = w.engine.createProject({ name: 'p' });
    const result = '```json\n{"done":true,"reason":"The goal is verified."}\n```';
    w.store.put('deliveries', { id: 'auto1', kind: 'autopilot_next', projectId: project.id, status: 'succeeded', result, createdAt: 1 });
    w.engine.recordStream('auto1', { type: 'text', text: result });
    w.engine.recordStream('auto1', { type: 'final', text: '```json' });
    setLocale(language);
    try {
      const view = localizeResponse(w.engine.projectChatView(project.id)), row = view.deliveries[0];
      assert.equal(row.decisionCard.conclusion, language === 'en' ? 'Nothing left to do: The goal is verified.' : '남은 일 없음: The goal is verified.');
      assert.equal(row.entries[0].entry.decisionJson, true);
      const html = renderProjectChatFeed(view.deliveries);
      assert.equal(html.includes('<div class="chat-msg-body prewrap">```json'), false);
      assert.match(html, /<details class="chat-msg-body">/);
    } finally { setLocale('ko'); }
  });
}

// 결함 120: 승인 창 맨 위에 지금 결과에 대한 총괄의 권장이 보인다.
test('the approval dialog shows the Coordinator recommendation for the current result first', () => {
  const run = { id: 'r', version: 1, iteration: 2, reviewedIteration: 0, lastDeliveryId: 'd', goal: 'g', criteria: [{ id: 'user_confirm', label: '확인', status: 'pending' }],
    decisionRequested: '1:2:0:d', decisionNotice: { status: 'ready', recommendation: 'Request fixes <now>', summary: 'A large file crashes', reason: '', deliveryId: 'x' } };
  const html = renderManualBody({ run, criterion: run.criteria[0] });
  assert.ok(html.indexOf('data-manual-advice') >= 0 && html.indexOf('data-manual-advice') < html.indexOf('manual-result"'));
  assert.match(html, /Request fixes &lt;now&gt;/);
  assert.match(html, /A large file crashes/);
  assert.match(coordinatorAdvice({ ...run, decisionNotice: { status: 'pending', deliveryId: 'x' } }), /검토하고 있습니다/);
  assert.match(html, /data-manual-warn/);
  const judged = recommendation => ({ ...run, decisionNotice: { status: 'ready', recommendation } });
  for (const text of ['Decision needed: Request a fix because it is wrong.', '결정 필요: 수정을 요청하세요.', 'Request fixes and new tests']) assert.equal(recommendsFix(judged(text)), true, text);
  for (const text of ['Approve the current result.', '결정 필요: 지금 결과를 승인하세요.']) assert.equal(recommendsFix(judged(text)), false, text);
  assert.doesNotMatch(coordinatorAdvice(judged('Decision needed: Approve it.')), /Decision needed/);
  assert.equal(coordinatorAdvice({ ...run, iteration: 3 }), '', 'a judgment of an older result is not shown');
});

// 결함 121: 목표 본문에 앱이 붙이는 맥락은 프로젝트 언어다. 한국어는 그대로이고, 두 머리말 모두 떼어 낼 수 있다.
test('the access context attached to a goal follows the project language and can be stripped in both', async t => {
  const w = await world(t);
  const policy = { readFolders: ['/ref'], allowedCommands: ['npm test'], readExclude: ['*.key'], writeFolders: ['/out'], shell: { workFolder: true, network: true, localServer: true } };
  for (const language of ['en', 'ko']) {
    const project = { ...w.engine.createProject({ name: 'p', currentLocale: language }), autonomyPolicy: policy };
    w.store.put('deliveries', { id: `chat-${language}`, kind: 'user_chat', projectId: project.id, userText: 'please fix it', createdAt: 1 });
    const body = w.engine.withAccessContext('Goal text', project);
    if (language === 'en') {
      assert.match(body, /\[Attached by the app — access allowed for this goal and user instructions\]\n/);
      assert.match(body, /Recent instructions and approvals from chat:\n- /);
      assert.doesNotMatch(body, /[가-힣]/);
    } else assert.match(body, /\[앱이 붙인 맥락 — 이 목표에 허용된 접근과 사용자 지시\]\n읽기만 허용된 폴더\(쓰기 금지\): \/ref\n[\s\S]*사용자가 대화로 준 최근 지시·승인:/);
    assert.equal(stripAppContext(body), 'Goal text');
    assert.equal(w.engine.withAccessContext(body, project), body, 'attached once');
  }
});

test('the team setup of a confirmed spec reads in the screen language; the stored value stays', () => {
  const intake = { spec: { workMode: '총괄 + 실행 + 리뷰' }, sources: { workMode: { kind: 'setup' } } };
  assert.match(specTable(intake), /<td>총괄 \+ 실행 \+ 리뷰<\/td>/);
  setLocale('en');
  try { assert.match(specTable(intake), /<td>Coordinator \+ Worker \+ Reviewer<\/td>/); } finally { setLocale('ko'); }
  assert.equal(intake.spec.workMode, '총괄 + 실행 + 리뷰');
});

// 접수에서 제목이 정해지면 앱이 만든 총괄 이름도 따라간다. 사용자가 고친 이름은 그대로다.
for (const own of [false, true]) {
  test(`the coordinator created by the app follows the intake title${own ? ' unless the user renamed it' : ''}`, async t => {
    const w = await world(t);
    const project = w.engine.startIntakeSetup({ requirement: 'Build a small tool that counts words', currentLocale: 'en' });
    w.engine.detectAgents = async () => [{ provider: 'codex', usable: true }, { provider: 'claude', usable: true }];
    w.engine.adapters.deliver = async () => {
      if (own) for (const s of w.store.all('sessions')) if (s.createdFor === project.id) w.store.put('sessions', { ...s, name: 'My lead' });
      return { status: 'succeeded', result: JSON.stringify({ title: 'Word counter', fields: {}, questions: [{ field: 'done', question: 'Done when?', blocking: true }], complete: false }) };
    };
    await w.engine.finishIntakeSetup(project.id, { folder: w.cwd, mode: 'step', roles: { workMode: 'pair', worker: { provider: 'claude', model: 'sonnet' } },
      lead: { kind: 'new', provider: 'codex', confirm: true, model: 'gpt-6-sol', effort: 'high' } });
    await w.engine.intakeJobs?.get(project.id);
    assert.equal(w.engine.intakeOf(project.id).name, 'Word counter');
    assert.equal(w.store.all('sessions').find(s => s.createdFor === project.id).name, own ? 'My lead' : 'Word counter Coordinator');
  });
}

test('the model list time is shown as a local time, not a raw timestamp', () => {
  const html = modelStatus('codex', { status: 'ready', models: [], checkedAt: '2026-11-27T05:47:28.955Z' });
  assert.doesNotMatch(html, /T05:47:28|955Z/);
  assert.match(html, /2026/);
});

// 방해금지의 접근 요청 문장(대화 카드)이 영어 화면에서 한국어였다. 한국어 문장은 전과 같다.
test('access requests in the chat read in the screen language and stay the same in Korean', () => {
  const needs = [{ kind: 'shell', value: 'workFolder' }, { kind: 'readFolder', value: '/tmp/x', note: 'why' }];
  const msg = m('srvcards.action.accessSummary', needs.length, m('srvcards.clip', m('srvcards.dot', ...needs.map(needTextMsg))), '', '');
  assert.equal(String(msg), String(m('srvcards.action.accessSummary', needs.length, needs.map(needText).join(' · ').slice(0, 160), '', '')));
  assert.doesNotMatch(render(msg, 'en'), /[가-힣]/);
});

test('a finished goal shows one result line instead of a time box, and an empty seat reads as released', () => {
  const state = { projects: [{ id: 'p' }], sessions: [], deliveries: [], runs: [{ id: 'r', projectId: 'p', status: 'completed', goal: 'g', version: 1, limits: { durationMs: 3600000 } }], runInfo: { r: { elapsedMs: 1 } } };
  setLocale('en');
  try {
    const done = renderRoundtableSeats(state, 'p', { selectedRun: 'r' });
    assert.doesNotMatch(done, /data-add-goal-time|data-goal-timer|Not assigned|Created when a goal starts/);
    assert.match(done, /<div class="seat-timer"><strong>Done<\/strong><\/div>/);
    assert.match(done, /Released after the goal finished/);
    assert.match(renderRoundtableSeats(state, 'p'), /Released after the goal finished/);
    const open = renderRoundtableSeats({ ...state, runs: [{ ...state.runs[0], status: 'ready' }] }, 'p');
    assert.match(open, /Not assigned/);
    assert.match(open, /data-add-goal-time/);
  } finally { setLocale('ko'); }
});

test('the access explanation and the unfinished-work reason read in English; Korean is unchanged', () => {
  const needs = [{ kind: 'shell', value: 'workFolder' }, { kind: 'shell', value: 'network' }];
  const explained = accessExplanationMsg(needs, '', [], { list: true });
  assert.match(String(explained), /작업 폴더 셸 허용: 작업 폴더 안에서/);
  assert.doesNotMatch(render(explained, 'en'), /[가-힣]/);
  const reason = plainReasonMsg('방해금지 중 반드시 멈출 일: git push');
  assert.equal(String(reason), '방해금지 중 반드시 멈출 일');
  assert.equal(render(reason, 'en'), 'it stopped at a hard stop in Quiet Mode');
});

test('a fragment quote becomes a proposal with the whole sentence; a full or doubtful quote stays a quote', () => {
  assert.deepEqual([isFragment('with node:test tests.'), isFragment('and a test'), isFragment('Add tests for it.'), isFragment('for every file in the folder the tool reads it'), isFragment('및 시험'), isFragment('시험이 모두 통과해야 한다')],
    [true, true, false, false, true, false]);
  const intake = { requirement: 'Add a slug tool with node:test tests.', questions: [] };
  const reply = value => JSON.stringify({ fields: { done: { quote: 'with node:test tests.', ...(value ? { value } : {}) } }, questions: [], complete: false });
  const proposed = parseIntakeReply(reply('The node:test tests for the slug tool pass.'), intake);
  assert.equal(proposed.filled.done, undefined);
  assert.deepEqual(proposed.proposals.done, { value: 'The node:test tests for the slug tool pass.', basis: 'with node:test tests.', required: true });
  assert.equal(parseIntakeReply(reply(null), intake).filled.done.value, 'with node:test tests.', 'without a whole sentence the quote is kept');
});

test('after a goal released the worker, turning Quiet Mode on does not call it disconnected', async t => {
  const w = await world(t);
  const lead = await w.engine.createSession({ provider: 'claude', cwd: w.cwd, mode: 'read-only', role: 'coordinator', name: 'lead' });
  const project = { ...w.engine.createProject({ name: 'p' }), roles: { preset: 'pair', leadSessionId: lead.id, workerSessionId: 'released-worker', worker: { provider: 'claude' } } };
  const fields = () => quietMissing(w.engine, project).map(x => x.field);
  assert.ok(fields().includes('roles.worker'), 'a missing worker with no cleanup record is still reported');
  w.store.put('meta', { id: 'goal-cleanup:x', kind: 'goal-cleanup', results: { 'released-worker': { status: 'removed' } } });
  assert.equal(fields().includes('roles.worker'), false);
  assert.ok(fields().includes('roles.reviewer'), 'what is really needed stays');
});

test('a chat reply with a short lead-in sentence still carries its instructions; quoted JSON does not', () => {
  const json = JSON.stringify({ reply: 'I will add the goal.', actions: [{ type: 'start_goal', args: { text: 'Commit and push' } }] });
  const read = parseChatReply(`I checked the project records; now writing the reply.${json}`);
  assert.equal(read.reply, 'I will add the goal.');
  assert.equal(read.actions.length, 1);
  for (const text of [`The file says:\n\`\`\`\n${json}`, `{"note":1} ${json}`, `${'x'.repeat(401)}${json}`, `${json.slice(0, -1)}`, `Intro ${json} and more words`]) assert.equal(parseChatReply(text).actions.length, 0, text.slice(0, 40));
});

test('the final chat line of a request without a reply reads its reason in the screen language', async t => {
  const w = await world(t), msg = m('srvagents.deliver.toolDenied');
  const delivery = { id: 'f1', kind: 'quiet_lead', sessionId: 's', projectId: 'p', result: null, reason: String(msg), reasonMsg: msg };
  w.store.put('deliveries', delivery);
  w.engine.finishStream('f1', delivery);
  assert.equal(localizeResponse(w.engine.streamView('f1')).entries.at(-1).entry.text, String(msg));
  setLocale('en');
  try { assert.equal(localizeResponse(w.engine.streamView('f1')).entries.at(-1).entry.text, render(msg, 'en')); } finally { setLocale('ko'); }
});
