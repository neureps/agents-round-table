// 서버가 보내는 문장(목표·접근 허용·첨부·자율 정책·전달·평가)의 영어화: 한국어는 전과 같고, 키로 영어를 만들 수 있다(docs/I18N-WORKERS-SERVER.md).
// 자료(이름·목표 글·경로)는 ASCII로 만든다.
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, realpath, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { CATALOGS, isMsg, render, setLocale } from '../public/i18n/index.js';
import { localizeResponse } from '../public/shared/localize.js';
import { Store } from '../src/core/store.js';
import { Engine } from '../src/engine.js';
import { REASON } from '../src/core/reason-codes.js';
import { onlyKnownKeys } from '../src/web/public-state.js';
import { id } from '../src/core/util.js';
import { accessCardPlan } from '../src/goals/access-card.js';
import { grantValue, parseGrants } from '../src/goals/access-grants.js';
import { checkText } from '../src/goals/attachments.js';
import { readFolderList, writeFolderList, HARD_STOPS } from '../src/goals/autonomy-policy.js';
import { folderRefusal, folderRefusalMsg } from '../src/goals/folders.js';
import { goalNeedsPerson, goalNeedsPersonMsg } from '../src/goals/goal-origin.js';
import { limitReasonMsg } from '../src/goals/goal/change.js';
import { resendAfterDenial } from '../src/goals/delivery/pipeline.js';
import { artifactBytes } from '../src/goals/artifact-bytes.js';

const HANGUL = /[가-힣]/;
// 저장·응답을 지난 모양(JSON)으로 확인한다: 한국어는 문장과 같고, 영어에는 한글이 없다.
function pair(text, msg, korean) {
  assert.ok(isMsg(msg), `a key is attached to: ${text}`);
  const sent = JSON.parse(JSON.stringify(msg));
  if (korean !== undefined) assert.equal(text, korean);
  assert.equal(render(sent, 'ko'), text);
  assert.doesNotMatch(render(sent, 'en'), HANGUL, render(sent, 'en'));
  assert.ok(sent.k.startsWith('srvgoals.'), sent.k);
}
function fault(work, korean) {
  assert.throws(work, error => { pair(error.message, error.msg, korean); return true; });
}
async function rejected(work, korean) {
  await assert.rejects(work, error => { pair(error.message, error.msg, korean); return true; });
}

test('every srvgoals sentence renders in English without Korean, with ASCII values', () => {
  for (const [key, en] of Object.entries(CATALOGS.en).filter(([key]) => key.startsWith('srvgoals.'))) {
    for (const args of [['a', 'b', 'c'], [0, '', 0]]) assert.doesNotMatch(String(typeof en === 'function' ? en(...args) : en), HANGUL, key);
    assert.ok(key in CATALOGS.ko, key);
  }
});

test('reason constants used for judgments keep their exact text next to the keys', () => {
  pair(REASON.timeLimit, limitReasonMsg(REASON.timeLimit), '시간 상한에 도달했습니다.');
  pair(REASON.noProgress, limitReasonMsg(REASON.noProgress), '연속 검증 진척 없음 상한에 도달했습니다.');
  pair('반복 상한에 도달했습니다.', limitReasonMsg('반복 상한에 도달했습니다.'));
  assert.equal(limitReasonMsg('다른 문장'), null);
});

test('a denied review resend keeps the judged prefix and gets a key', async () => {
  const engine = { recordStream() {}, deliverAgent: async () => ({ status: 'refused', reason: 'denied Bash', denials: ['Bash'] }) };
  const next = await resendAfterDenial(engine, { key: 'k', delivery: { kind: 'review' }, outcome: { status: 'refused', denials: ['Bash'] }, sent: { body: 'x' }, session: {}, readOnly: true, options: {} });
  assert.ok(next.reason.startsWith(REASON.reviewToolDenied));
  pair(next.reason, next.reasonMsg, '리뷰가 도구 거절로 답하지 못했습니다(한 번 다시 보냈습니다): denied Bash');
});

test('check() errors keep the Korean sentence and carry a key', async () => {
  fault(() => grantValue('x', 'y'), '허용 종류를 확인하세요.');
  fault(() => parseGrants({}), 'access-grants.json은 {"version":1,"grants":[…]} 형식이어야 합니다.');
  fault(() => checkText(''), '첨부할 글이 비어 있습니다.');
  await rejected(() => artifactBytes({ cwd: '/tmp' }, { path: '/etc/passwd' }), '이 파일은 받을 수 없습니다.');
  await rejected(() => readFolderList(['relative'], '/tmp/work'), '참고 폴더는 절대 경로로 적으세요.');
  await rejected(() => readFolderList(['/'], '/tmp/work'), '너무 넓은 경로는 참고 폴더로 둘 수 없습니다(홈·루트·시스템 폴더·볼륨 전체 등): /');
  await rejected(() => writeFolderList(['/'], '/tmp/work'), '너무 넓은 경로는 쓰기 폴더로 둘 수 없습니다(홈·루트·시스템 폴더·볼륨 전체 등): /');
});

test('folder refusals and goal origins have keys while their strings stay as before', () => {
  assert.equal(folderRefusal('/'), '루트');
  pair('루트', folderRefusalMsg(folderRefusal('/')));
  pair('시스템 폴더', folderRefusalMsg(folderRefusal('/usr/bin')));
  const goal = { fromAttachment: { host: 'example.test' } };
  assert.equal(goalNeedsPerson({}, goal), '외부 링크에서 나온 목표');
  pair(goalNeedsPerson({}, goal), goalNeedsPersonMsg({}, goal));
  assert.equal(goalNeedsPerson({}, {}), null);
});

test('the access card plan sends keys beside each of its own sentences', () => {
  const plan = accessCardPlan({ projectUsesCodex: () => false }, { autonomyPolicy: {} }, [{ kind: 'network', value: 'download' }, { kind: 'allowedCommand', value: '/usr/bin/git push origin main' }, { kind: 'allowedCommand', value: '/opt/homebrew/bin/node <read>' }]);
  const shell = plan.pick.find(p => p.expands[0].value === 'workFolder'), net = plan.pick.find(p => p.expands[0].value === 'network');
  pair(shell.what, shell.whatMsg, '작업 폴더 셸');
  pair(shell.value, shell.valueMsg);
  assert.match(shell.value, / · 명령 실행에도 필요합니다$/);
  pair(net.value, net.valueMsg, '인터넷 전체가 열립니다(주소를 고를 수 없습니다) — 요청한 곳: download');
  assert.equal(plan.info.length, plan.infoMsgs.length);
  assert.ok(plan.left.length);
  for (const row of plan.left) pair(row.why, row.whyMsg);
});

async function world(t) {
  const folder = await realpath(await mkdtemp(path.join(os.tmpdir(), 'rt-i18n-srvgoals-'))), data = await realpath(await mkdtemp(path.join(os.tmpdir(), 'rt-i18n-data-')));
  await mkdir(path.join(folder, 'sub'));
  await writeFile(path.join(folder, 'proof.txt'), 'x');
  const store = new Store(), engine = new Engine(store, { now: () => 1_000_000 });
  engine.dataDir = data;
  t.after(async () => { await engine.shutdown(); store.close(); });
  const project = engine.createProject({ name: 'app' });
  const session = await engine.createSession({ provider: 'codex', cwd: folder, mode: 'workspace-write', name: 'worker' });
  const create = (extra = {}) => engine.createRun({ projectId: project.id, sessionId: session.id, decisionFlow: false, goal: 'fix login', criteria: [{ label: 'proof', type: 'manual' }], ...extra });
  return { folder, store, engine, session, project: () => store.get('projects', project.id), id: project.id, create };
}

test('stored goal rows keep the Korean reason and add its key (create, pause, stop, busy start)', async t => {
  const w = await world(t), run = await w.create();
  const stored = () => w.store.get('runs', run.id);
  pair(stored().reason, stored().reasonMsg, '검토 후 시작하세요.');
  pair(stored().nudge.lastDecision, stored().nudge.lastDecisionMsg, '비활성 또는 실행 대기');
  w.engine.change(run.id, 'pause');
  pair(stored().reason, stored().reasonMsg, '사용자가 일시정지했습니다. 실행 중 작업의 결과는 저장됩니다.');
  assert.equal(w.engine.startBusyReason({ projectId: w.id }), null, 'a goal nobody has started holds no slot');
  w.store.put('runs', { ...stored(), startedAt: 1 });
  const busy = w.engine.startBusyReason({ projectId: w.id });
  assert.equal(busy, '이 프로젝트에서 다른 목표가 실행 중이거나 시작하는 중입니다(fix login). 그 목표가 끝나거나 중지된 뒤 시작하세요.');
  fault(() => w.engine.claimStart({ projectId: w.id }), busy);
  w.engine.change(run.id, 'stop');
  pair(stored().reason, stored().reasonMsg, '사용자가 종료했습니다.');
  fault(() => w.engine.change(run.id, 'stop'), '이미 종료된 목표입니다.');
  await rejected(() => w.engine.createRun({ sessionId: w.session.id, projectId: 'missing', goal: 'g', criteria: [{ label: 'p', type: 'manual' }] }), '프로젝트를 찾을 수 없습니다.');
});

test('a send that could not be made stores the key on the delivery and the goal', async t => {
  const w = await world(t), run = await w.create();
  w.engine.change(run.id, 'resume');
  const delivery = w.store.transaction(() => w.engine.enqueue(w.engine.run(run.id), w.session.id, 'work'));
  const row = w.store.get('runs', run.id);row.status = 'waiting_result';w.store.put('runs', row);
  w.engine.finish(delivery.id, { status: 'uncertain', reason: 'unknown' });
  assert.equal(w.store.get('deliveries', delivery.id).reasonMsg, undefined, 'a plain sentence gets no key');
  const second = { ...w.store.get('deliveries', delivery.id), id: id(), status: 'queued' };
  w.store.put('deliveries', second);
  const again = w.store.get('runs', run.id);again.status = 'waiting_result';w.store.put('runs', again);
  w.engine.finish(second.id, { status: 'succeeded', result: '' });
  const saved = w.store.get('runs', run.id);
  pair(saved.reason, saved.reasonMsg, '실행 결과를 외부 검증합니다.');
});

test('the access card of a proposed grant, the activity list and the policy view are English by key', async t => {
  const w = await world(t);
  await w.engine.proposeAccess(w.id, 'please ssh gpu-box and check', 'goal-model');
  const item = w.engine.accessItems()[0];
  pair(item.title, item.titleMsg, 'app · ssh gpu-box');
  for (const field of ['who', 'detail', 'summary']) pair(item[field], item[`${field}Msg`]);
  assert.match(item.detail, /요청에서: ".*gpu-box.*" 리뷰와 읽기 전용 에이전트에는 적용되지 않습니다\. 이 단서는/);
  for (const option of item.options) pair(option.label, option.labelMsg);
  await w.create();
  const list = w.engine.projectActivity(w.id).items;
  assert.ok(list.some(row => row.text === '목표 시작 · fix login'));
  for (const row of list) pair(row.text, row.textMsg);
  w.store.event('project.auto_step', { projectId: w.id, step: 'start-goal:1', by: 'auto' }, 1_000_001);
  assert.ok(w.engine.projectActivity(w.id).items.some(row => row.text === '자동 진행 · 첫 목표 후보 2번을 시작함'));
  const view = await w.engine.autonomyPolicyView(w.id);
  view.hardStops.forEach((stop, n) => {
    pair(stop.title, stop.titleMsg, HARD_STOPS[n].title);
    pair(stop.text, stop.textMsg, HARD_STOPS[n].text);
  });
  assert.deepEqual(onlyKnownKeys({ hardStops: view.hardStops }).hardStops, view.hardStops);
  setLocale('en');
  try {
    const shown = localizeResponse(JSON.parse(JSON.stringify({ items: [item], activity: list, hardStops: view.hardStops })));
    assert.doesNotMatch(JSON.stringify(shown, (key, value) => (key.endsWith('Ko') || key.endsWith('Msg') || key === 'quote' ? undefined : value)), HANGUL);
  } finally { setLocale('ko'); }
});

test('the blocked-again card and the cleanup card carry keys for every sentence', async t => {
  const w = await world(t), run = await w.create();
  const stored = w.store.get('runs', run.id);stored.status = 'blocked';w.store.put('runs', stored);
  const row = w.engine.recordAccessGap(w.id, stored, 'k1', [], { recheck: true });
  pair(row.summary, row.summaryMsg, '허용한 뒤에도 같은 이유로 다시 막혔습니다');
  const card = w.engine.accessRecheckItems(w.project())[0];
  for (const field of ['who', 'title', 'summary', 'detail']) pair(card[field], card[`${field}Msg`]);
  assert.equal(card.summary, '「fix login」이(가) 허용한 뒤에도 같은 이유로 막혔습니다');
  for (const option of card.options) pair(option.label, option.labelMsg);
  w.store.put('meta', { id: `card-cleanup:${w.id}`, kind: 'card-cleanup', projectId: w.id, status: 'open', items: [{ cardId: 'c1', kind: 'chatfail', title: 'old card', reason: 'done already' }] });
  const cleanup = w.engine.cardCleanupItems([{ id: 'c1', kind: 'chatfail', projectId: w.id, options: [{ id: 'drop' }] }])[0];
  for (const field of ['who', 'title', 'summary', 'detail']) pair(cleanup[field], cleanup[`${field}Msg`]);
  assert.equal(cleanup.detail, '총괄이 최근 결정 기록과 대화를 보고, 아래 카드는 더 할 일이 없다고 판단했습니다.\n· [실행하지 못한 지시] old card — done already');
  for (const option of cleanup.options) pair(option.label, option.labelMsg);
});

test('attachment failures are stored with keys', async t => {
  const w = await world(t), project = w.project();
  project.intake = { status: 'setup', questions: [] };w.store.put('projects', project);
  await rejected(() => w.engine.addAttachment(w.id, { url: 'https://example.test' }), '링크 첨부는 지원하지 않습니다. 파일을 첨부하세요.');
  const error = w.project().intake.attachmentErrors[0];
  pair(error.name, error.nameMsg, '링크');
  pair(error.reason, error.reasonMsg);
  await rejected(() => w.engine.addAttachment(w.id, { name: 'a.exe', text: 'x' }));
});
