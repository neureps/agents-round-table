import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, realpath } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { Store } from '../src/core/store.js';
import { Engine } from '../src/engine.js';
import { CATALOGS, render, isMsg, setLocale } from '../public/i18n/index.js';
import { localizeResponse } from '../public/shared/localize.js';
import { IDLE, REASON } from '../src/core/reason-codes.js';
import { DECISION_KINDS, KIND_LABEL, kindMsg } from '../src/goals/quiet-decisions.js';
import { recordMsg, recordText, idleMsg, SEND_BLOCK } from '../src/goals/quiet/labels.js';
import { classifyIdle, WAIT_REASON } from '../src/goals/quiet/deferred.js';
import { quietSendBlock } from '../src/goals/quiet/send-gate.js';
import { lockQuietItems } from '../src/goals/quiet/run-policy.js';
import { quietLoopKey } from '../src/goals/quiet/loop-key.js';
import { quietMissing } from '../src/goals/quiet-v2.js';
import { parseAllowedCommand, normalizeAllowedCommands, pinEntries } from '../src/goals/quiet/allowed-commands.js';
import { normalizeReadExclude } from '../src/goals/quiet/read-exclude.js';
import { needFromDenial } from '../src/goals/quiet/denied-needs.js';
import { SHELL_SCOPES, NEED_LABEL, needText, needTextMsg } from '../src/goals/quiet/needs.js';
import { autopilotStage, nextGoalsMsg, NEXT_GOALS_TEXT } from '../src/goals/autopilot/common.js';
import { quietReady } from './helpers/quiet-v2.js';

const HANGUL = /[가-힣]/;
// 옮긴 문장 한 칸: 한국어 문자열은 옆에 그대로, 키를 한국어로 풀면 같고, 영어에는 한글이 없다(사용자 자료는 ASCII).
const same = (text, msg, korean) => {
  assert.ok(isMsg(msg), `a key beside "${text}"`);
  if (korean !== undefined) assert.equal(text, korean);
  assert.equal(render(msg, 'ko'), text);
  assert.doesNotMatch(render(msg, 'en'), HANGUL, render(msg, 'en'));
};
const field = (row, name, korean) => same(row[name], row[`${name}Msg`], korean);
const stored = value => JSON.parse(JSON.stringify(value));
const fails = (run, korean) => assert.throws(run, error => { same(error.message, error.msg, korean);return true; });

async function world(t) {
  let at = 1_000_000;
  const folder = await realpath(await mkdtemp(path.join(os.tmpdir(), 'rt-i18n-quiet-')));
  const store = new Store(), engine = new Engine(store, { now: () => at });
  t.after(async () => { await engine.shutdown(); store.close(); });
  const project = engine.createProject({ name: 'demo' });
  await quietReady(engine, store, project.id, { folder });
  return { store, engine, id: project.id, folder, get: () => store.get('projects', project.id), put: p => store.put('projects', p) };
}

test('every key built from a code value exists in both catalogs, and the Korean text equals the constants that stay in code', () => {
  for (const kind of DECISION_KINDS) same(KIND_LABEL[kind], kindMsg(kind));
  for (const [kind, label] of Object.entries(NEED_LABEL)) assert.equal(CATALOGS.ko[`srvquiet.needKind.${kind}`], label);
  for (const [scope, text] of Object.entries(SHELL_SCOPES)) {
    assert.equal(CATALOGS.ko[`srvquiet.shell.${scope}`], text);
    same(needText({ kind: 'shell', value: scope }), needTextMsg({ kind: 'shell', value: scope }));
  }
  same(needText({ kind: 'readFolder', value: '/a', note: 'n' }), needTextMsg({ kind: 'readFolder', value: '/a', note: 'n' }), '읽기 폴더: /a (n)');
  for (const reason of Object.values(IDLE)) same(reason, idleMsg(reason));
  assert.equal(CATALOGS.ko['srvquiet.idle.wait'], WAIT_REASON);
  for (const [code, text] of Object.entries(NEXT_GOALS_TEXT)) same(text, nextGoalsMsg(code));
  same('다음 목표 3개를 받음', nextGoalsMsg(3));
  for (const key of Object.keys(CATALOGS.ko).filter(k => k.startsWith('srvquiet.'))) assert.doesNotMatch(String(render({ k: key, a: ['a', 'b', 'c', 'd', 'e'] }, 'en')), HANGUL, key);
  assert.equal(REASON.timeLimit, '시간 상한에 도달했습니다.', 'judgment constants are untouched');
});

test('record sentences: the Korean string and the key agree, and English has no Korean', () => {
  const args = {
    idleRest: [idleMsg(IDLE.noProgress)], askFormatFailed: [2], duplicatesRejected: [['A', 'B']], doneReviewMissing: [1], doneAgreed: ['ok'], doneDisputed: ['no'],
    formatRepaired: ['work', 0], formatGaveUp: ['decision'], blockedRetry: ['why', 2], hardwareSkipped: null, approvalCleared: ['lead'], healLimit: ['worker', 'x'], retest: ['reviewer', 0],
    replaceFailed: ['lead', 'boom'], replaced: ['worker'], loopErrorSkipped: [4, 'boom'], applyGivenBack: [10, 'busy'], morningConfirmWait: ['goal'], provisionalDone: ['goal', 'check'],
    manualCheckNeeded: ['check'], releaseCheckNeeded: ['GPU'], reservationUseCheckNeeded: ['GPU'], loopFormatFailed: ['총괄', true], loopDeliveryRetry: ['리뷰', 1, 3],
    loopDecisionFailed: ['총괄', 'denied'], loopDeliveryFailed: ['리뷰', true], accessNeeded: ['read'], hardStopPointed: ['리뷰', { source: 'fixed', id: 'x' }], applyFailed: ['boom'],
    hardStop: ['x', 'why', 'post'], toolDeniedByPolicy: ['Bash', 'ls', null], toolDenied: [true, 'Read', 'p'], offApplying: ['item', 'stage'], offInterrupted: ['item', 'stage'],
    disagreementApplied: [false, 'done'], chosen: ['go'] };
  assert.deepEqual(Object.keys(args).sort(), Object.keys(recordMsg).sort(), 'every sentence is covered');
  for (const [name, values] of Object.entries(args)) {
    if (values === null) same(recordText[name], recordMsg[name]);
    else same(recordText[name](...values), recordMsg[name](...values));
  }
  assert.equal(recordText.loopFormatFailed('총괄', true), '총괄 응답 형식을 3번 시도했지만 고치지 못해 이 목표를 건너뜀');
  assert.match(render(recordMsg.loopFormatFailed('총괄', true), 'en'), /Coordinator/);
  assert.equal(recordText.hardStopPointed('총괄', { source: 'mustAsk', id: 'm1' }), '총괄이 반드시 멈출 일이라고 지적해 적용하지 않음(사용자 지정 항목 m1)');
});

test('command, excluded-path and denied-tool refusals carry the key beside the same Korean sentence', () => {
  for (const [value, korean] of [['', '명령은 한 줄(공백 하나 간격)이어야 합니다.'], ['ls', '실행 파일은 절대 경로로 적으세요.'], ['/bin/rm x', 'rm은(는) 방해금지 허용 명령으로 올릴 수 없습니다.']]) {
    const out = parseAllowedCommand(value);
    same(out.error, out.errorMsg, korean);
  }
  for (const out of [normalizeAllowedCommands('x'), normalizeAllowedCommands(['ls']), pinEntries(['/no/such/tool -a'], { work: null }), normalizeReadExclude('x'), normalizeReadExclude(['a/../b'])]) same(out.error, out.errorMsg);
  const found = needFromDenial('Bash', { command: 'a | b' });
  same(found.problem, found.problemMsg);
});

test('autopilot: errors, the stored stop sentence, the stage and the budget cards', async t => {
  const w = await world(t);
  fails(() => w.engine.setAutopilotMode(w.id, 'odd'), '모드는 자동 진행 또는 단계마다 확인입니다.');
  fails(() => w.engine.resumeAutopilot(w.id), '멈춘 상태가 아닙니다.');
  let project = w.get();
  project.autopilot = { mode: 'auto', steps: 0, failures: 0, log: [], stopped: null, budget: { rounds: 1, goals: null, minutes: null }, autoRounds: 1 };
  w.put(project);
  assert.equal(w.engine.autoBudgetReached(project.autopilot, project), '예산(자동 질문 회차 1회)에 도달했습니다.');
  const { budgetReached } = await import('../src/goals/autopilot/loop.js');
  w.engine.autoStopNow(project, budgetReached(w.engine, project.autopilot, project), 'stopped-by-budget', undefined, { budget: true });
  project = w.get();
  field(project.autopilot.stopped, 'reason', '예산(자동 질문 회차 1회)에 도달했습니다.');
  field(project.autopilot.stopped, 'hint', '이유를 확인한 뒤 「이어서 자동 진행」을 누르세요.');
  const [card] = w.engine.autopilotItems(project);
  field(card, 'who', '자동 진행');
  field(card, 'summary', '"demo"의 자동 진행이 예산에서 멈췄습니다: 예산(자동 질문 회차 1회)에 도달했습니다.');
  field(card, 'detail');
  for (const option of card.options) field(option, 'label');
  const view = autopilotStage({ ...project, intake: { ...project.intake, questions: [] } });
  field(view, 'stage', '멈춤');field(view, 'next');
  setLocale('en');
  try {
    const shown = localizeResponse(stored({ items: [card] })).items[0];
    assert.doesNotMatch(JSON.stringify([shown.who, shown.summary, shown.detail, shown.options.map(o => o.label)]), HANGUL);
  } finally { setLocale('ko'); }
  w.engine.stopAutopilot(w.id, { replace: true });
  field(w.get().autopilot.stopped, 'reason', '사용자가 멈췄습니다.');
});

test('quiet mode: missing items, decision rows, the rest sentences, the folded row and the send block', async t => {
  const w = await world(t);
  for (const missing of quietMissing(w.engine, { id: 'x' })) field(missing, 'reason');
  w.engine.setProjectQuietMode(w.id, true);
  const row = w.engine.recordQuietDecision(w.id, { kind: 'retry', decidedBy: 'system', summary: recordMsg.hardwareSkipped, goalTitle: kindMsg('idle') });
  field(row, 'summary', '공유 하드웨어가 없어 예약 단계를 건너뛰고 시작함');field(row, 'goalTitle', '쉼');field(row, 'kindLabel', '재시도');
  w.engine.recordQuietDecision(w.id, { kind: 'retry', decidedBy: 'system', summary: recordMsg.hardwareSkipped });
  const [folded] = w.engine.quietDecisionList(w.id, { group: 'none' }).items;
  field(folded, 'summary', '재시도 2회');field(folded, 'kindLabel', '재시도');
  fails(() => w.engine.quietDecisionList(w.id, { group: 'zzz' }), '묶음 종류를 확인하세요.');
  assert.equal(quietSendBlock(w.engine, w.get(), { generation: 99 }), String(SEND_BLOCK.state));
  w.engine.quietIdle(w.id, IDLE.noProgress);
  field(w.get().quietMode, 'idleReason', IDLE.noProgress);
  assert.deepEqual(classifyIdle(w.get().quietMode.idleReason), { kind: 'stall', text: '진척 없는 목표가 이어져 쉬고 있습니다' });
  w.engine.quietStallCheck(w.get());
  field(w.get().quietStall, 'reason', '진척 없는 목표가 이어져 쉬고 있습니다');
  const idle = w.store.where('meta', 'kind', 'quiet-decision').find(r => r.decisionKind === 'idle');
  same(idle.summary, idle.summaryMsg, '더 진행하지 않고 쉽니다: 연속 무진척');
  assert.match(render(idle.summaryMsg, 'en'), /no progress/);
  w.engine.quietWake(w.id, 'test');
  assert.equal('idleReasonMsg' in w.get().quietMode, false);
});

test('quiet mode cards: access cards and the failed-delegation line on a card', async t => {
  const w = await world(t);
  w.engine.setProjectQuietMode(w.id, true);
  w.engine.recordQuietDecision(w.id, { kind: 'access_denied', decidedBy: 'lead', followUp: 'resume', summary: 'blocked', needs: [{ kind: 'readFolder', value: w.folder + '-other' }] });
  let [card] = w.engine.quietNeedItems(w.get());
  field(card, 'who', '총괄');field(card, 'title');field(card, 'summary');
  for (const option of card.options) field(option, 'label');
  for (const r of w.store.where('meta', 'kind', 'quiet-decision')) w.store.put('meta', { ...r, resolvedAt: 1 });
  w.engine.recordQuietDecision(w.id, { kind: 'access_denied', decidedBy: 'lead', followUp: 'resume', summary: 'blocked', needs: [{ kind: 'allowedCommand', value: '/bin/rm -rf x' }] });
  [card] = w.engine.quietNeedItems(w.get());
  field(card, 'title');field(card, 'summary');field(card, 'detail');
  assert.match(card.detail, /^필요한 것: 명령 실행\n상황: /);
  for (const option of card.options) field(option, 'label');
  const items = [{ id: 'i', kind: 'confirm', projectId: w.id, detail: 'plain detail', options: [] }];
  w.engine.markQuietLoopFailed(w.id, quietLoopKey(items[0]), w.get().quietMode.generation, recordMsg.loopDeliveryFailed('총괄', false));
  lockQuietItems(w.engine, items);
  field(items[0], 'quietFailure');field(items[0], 'detail', '⚠ 총괄 전달 결과가 보내지지 않아 이 항목을 사용자에게 남김\nplain detail');
});

test('a key read back from storage keeps working: values are rendered, not turned into "[object Object]"', async t => {
  const { failureKey } = await import('../src/goals/quiet/guards/limits.js');
  assert.equal(failureKey('r', 'format', stored(recordMsg.hardwareSkipped)), failureKey('r', 'format', recordText.hardwareSkipped));
  const w = await world(t);
  w.engine.setProjectQuietMode(w.id, true);
  const run = { id: 'r1', projectId: w.id, goal: 'g', status: 'blocked', version: 1, criteria: [], limits: {}, createdAt: 1, ...stored({ reason: recordText.hardwareSkipped, reasonMsg: recordMsg.hardwareSkipped }) };
  w.store.put('runs', run);
  w.engine.quietLoopMarkRun = (id, status, reason) => { w.marked = reason; };
  w.engine.quietSkipRun(w.get(), run, recordMsg.blockedRetry(stored(recordMsg.hardwareSkipped), 1));
  const row = w.store.where('meta', 'kind', 'quiet-decision').at(-1);
  field(row, 'summary', `막힌 목표(${recordText.hardwareSkipped})를 다시 이어 봄(1회째)`);
});

test('a stored sentence that was rewritten afterwards is not replaced on the English screen', () => {
  const row = stored({ reason: 'changed', reasonMsg: recordMsg.hardwareSkipped });
  setLocale('en');
  try { assert.equal(localizeResponse(row).reason, 'changed'); } finally { setLocale('ko'); }
});
