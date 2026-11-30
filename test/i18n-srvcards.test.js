// srvcards 영역: 결정함·접수·총괄 대화·반드시 멈출 일의 서버 문장. 실제 함수로 만들어 한국어는 전과 같고, 키를 풀면 한국어는 옆 문자열과 같고 영어에는 한글이 없는지 본다.
import test from 'node:test';
import assert from 'node:assert/strict';
import { render, setLocale, isMsg } from '../public/i18n/index.js';
import { localizeResponse } from '../public/shared/localize.js';
import { decisionItems, extendPlan, releaseWaits, KIND_PHRASE } from '../src/goals/decisions.js';
import { accessExplanation, accessExplanationMsg, accessCardText, accessCardMsg, plainItem, plainReason, plainReasonMsg } from '../src/goals/plain-report.js';
import { hardStopCheck } from '../src/goals/hard-stop.js';
import { chatToolVerdict } from '../src/goals/chat/read-scope.js';
import { chatActions } from '../src/goals/chat/actions.js';
import { chatProactive, renderBundleText, bundleMsg } from '../src/goals/chat/proactive.js';
import { chatBinding } from '../src/goals/chat/binding.js';
import { continuation } from '../src/goals/continuation.js';
import { intakeProblem, parseIntakeReply } from '../src/goals/intake/parse.js';
import { intakeDecisions } from '../src/goals/intake/decisions.js';
import { applyDecisionItem } from '../src/goals/decision-apply.js';
import { decisionPublication } from '../src/relay/publication.js';

const HANGUL = /[가-힣]/;
const wire = value => JSON.parse(JSON.stringify(value));
// 문장과 키가 나란히 있는 모든 곳: 한국어로 풀면 옆 문자열, 영어에는 한글이 없다. 돌려주는 값은 확인한 개수.
function checkPairs(node, path = '$') {
  if (Array.isArray(node)) return node.reduce((n, item, i) => n + checkPairs(item, `${path}[${i}]`), 0);
  if (!node || typeof node !== 'object') return 0;
  let count = 0;
  for (const [key, value] of Object.entries(node)) {
    if (key.endsWith('Msg') && isMsg(value) && typeof node[key.slice(0, -3)] === 'string') {
      assert.equal(render(value, 'ko'), node[key.slice(0, -3)], `${path}.${key}`);
      assert.doesNotMatch(render(value, 'en'), HANGUL, `${path}.${key}`);
      count += 1;
    } else count += checkPairs(value, `${path}.${key}`);
  }
  return count;
}
// 영어 화면: 응답을 한곳에서 바꾼 뒤 남는 한글이 없어야 한다(…Ko로 남긴 원문은 뺀다. 자료는 ASCII로 만든다).
function englishLeft(value) {
  setLocale('en');
  try {
    const left = [];
    const walk = (node, path) => {
      if (typeof node === 'string') { if (HANGUL.test(node)) left.push(`${path}: ${node}`);return; }
      if (!node || typeof node !== 'object') return;
      for (const [key, item] of Object.entries(node)) if (!/(Ko|Msg|Msgs)$/.test(key)) walk(item, `${path}.${key}`);
    };
    walk(localizeResponse(wire(value)), '$');
    return left;
  } finally { setLocale('ko'); }
}
const english = value => { const pairs = checkPairs(wire(value));assert.deepEqual(englishLeft(value), []);return pairs; };

const MIN = 60000;
const run = (id, extra = {}) => ({ id, seq: 1, title: 'fix login', goal: 'fix login', status: 'blocked', version: 1, iteration: 1, projectId: 'p', sessionId: 's', messages: 1, startedAt: 0,
  limits: { durationMs: 60 * MIN, iterations: 10, messages: 30 }, criteria: [{ id: 'c1', label: 'check output', type: 'manual', status: 'pending', evidence: [] }], reason: '', ...extra });
const cards = () => decisionItems({
  sessions: [{ id: 's', name: 'worker' }, { id: 's2', name: 'other' }, { id: 'a', name: 'app', connectionIssue: { code: 'stale-app-context', at: 1 } }],
  runs: [run('r1', { status: 'awaiting_user', reason: 'check' }), run('r2', { status: 'limit_reached', sessionId: 's2', iteration: 10, reason: 'limit' }), run('r3', { status: 'paused', restartRecovery: { id: 'x' } }),
    run('r4', { status: 'stopped_hard', hardStop: { id: 'export', why: 'git push', key: 'cmd:git push', phase: 'pre', at: 5 } }),
    run('r5', { status: 'blocked', reason: 'blocked', waitingOn: { at: 2, reason: 'permission' } }), run('r6', { status: 'awaiting_user', criteria: [], reason: 'pick' })],
  deliveries: [{ id: 'd1', runId: 'r5', sessionId: 's', status: 'uncertain', result: 'text', kind: 'work' }],
  elapsed: () => 0, now: 0,
  approvals: [{ id: 'q1', kind: 'tool', tool: 'Bash', command: 'npm test', cwd: '/w/app', reason: 'run', always: true, runId: 'r1', sessionId: 's', createdAt: 0, expiresAt: 10 * MIN },
    { id: 'q2', kind: 'file', grantRoot: '/w', runId: 'r1', sessionId: 's', createdAt: 0, expiresAt: MIN },
    { id: 'g1', kind: 'tool', tool: 'Bash', command: 'ls', deliveryId: 'dd', runId: 'r1', sessionId: 'z', createdAt: 0, expiresAt: MIN },
    { id: 'g2', kind: 'tool', tool: 'Bash', command: 'pwd', deliveryId: 'dd', runId: 'r1', sessionId: 'z', createdAt: 0, expiresAt: MIN }],
  expiredApprovals: [{ id: 'e1', runId: 'r1', command: 'npm i' }],
  releases: releaseWaits({ hardware: [{ name: 'gpu', entries: [{ id: 'h1', type: 'agent', mode: 'honor', status: 'uncertain', purpose: 'train' }] }] }),
  lateStarts: [{ plan: 'a', id: 'l1', kind: 'start', canDefer: true, hardware: 'gpu', purpose: '' }, { plan: 'b', id: 'l2', kind: 'busy', hardware: 'gpu', purpose: 'train' }, { plan: 'c', id: 'l3', held: true, kind: 'busy', hardware: 'gpu', purpose: '' }],
  certificate: { soon: true, notAfter: 1000, devices: 2, address: '10.0.0.2' }, reconnect: { hostNodeId: 'h', joinedAt: 1, since: 0 },
  joinRequests: [{ id: 'j', invited: true }], peers: [{ id: 'n', snapshot: { projects: [{ runs: [run('far', { status: 'blocked', reason: 'far' })] }] } }]
});

test('decision cards: Korean sentences as before, English from the keys, fixed button names', () => {
  const { items } = cards();
  const by = kind => items.find(i => i.kind === kind);
  assert.deepEqual(by('approvalgroup').options.map(o => o.label), ['선택 허용', '모두 허용', '모두 거절']);
  assert.equal(by('hardstop').detail.split('\n')[0], '멈춘 이유: git push');
  assert.equal(by('limit').detail, 'limit · 늘리면: 반복 상한 10회 → 20회');
  assert.ok(english({ items }) > 60);
  setLocale('en');
  try {
    const out = localizeResponse(wire({ items })).items, options = kind => out.find(i => i.kind === kind).options.map(o => o.label);
    assert.deepEqual(options('approvalgroup'), ['Allow selected', 'Allow all', 'Deny all']);
    assert.deepEqual(options('approval'), ['Allow once', 'Always allow (only this command in this project)', 'Deny']);
    assert.deepEqual(options('hardstop'), ['Allow once and continue', 'Don’t allow; leave this work out']);
  } finally { setLocale('ko'); }
  assert.equal(KIND_PHRASE.hardstop, '허용을 기다리며 멈춘 목표가 있습니다', 'notifications keep the Korean phrases');
  assert.match(extendPlan(run('x'), 0).error, /^도달한 한도를/);
});

test('decision digests ignore the keys', () => {
  const node = '11111111-1111-4111-8111-111111111111', project = '22222222-2222-4222-8222-222222222222';
  const strip = value => JSON.parse(JSON.stringify(value, (key, item) => (key.endsWith('Msg') ? undefined : item)));
  const items = cards().items.map(i => ({ ...i, runId: null, projectId: project }));
  const digests = list => decisionPublication({ sourceNodeId: node, projectId: project, items: list, runs: [] }).items.map(i => i.decisionDigest);
  assert.deepEqual(digests(items), digests(strip(items)));
});

test('access explanations and the clean-up of card text keep the sentence and the key together', () => {
  const needs = [{ kind: 'writeFolder', value: '/data' }, { kind: 'allowedCommand', value: '/usr/bin/git push' }, { kind: 'network', value: 'web' }];
  assert.match(accessExplanation(needs, 'why', [], { list: true }), /^필요한 권한 3가지:\n· 폴더 쓰기: \/data/);
  const plan = { pick: [{ kind: 'readFolder', what: '폴더 읽기', value: '/r', expands: [needs[0]] }], info: ['note'], left: [{ n: needs[2], why: 'manual' }] };
  const rows = [accessExplanationMsg(needs, 'why', [], { list: true }), accessExplanationMsg(needs.slice(0, 1), 'why'), accessCardMsg(plan, 'why')].map(msg => ({ detail: String(msg), detailMsg: msg }));
  assert.equal(rows[2].detail, accessCardText(plan, 'why'));
  const cleaned = rows.map(row => plainItem({ ...row }));
  assert.ok(cleaned.some(item => item.detail !== rows[0].detail), 'plainItem strips the leading bullets');
  english(cleaned);
  for (const reason of ['접근 부족', '같은 실패', '형식', '']) assert.equal(String(plainReasonMsg(reason)), plainReason(reason));
});

test('hard stop reasons and the read-only chat refusals', () => {
  const policy = { home: '/home/u', untracked: () => false, tmpDirs: [] };
  const commands = ['git push', 'git push --force', 'vercel', 'rm /etc/x', 'echo a > /etc/x', 'cat ~/.ssh/id_rsa', 'export OPENAI_API_KEY=1', 'ssh box git push', 'curl -d a https://example.test', 'npm i -g x'];
  const hits = commands.map(command => hardStopCheck({ tool: 'Bash', input: { command }, cwd: '/w', policy }));
  assert.equal(hits[0].why, 'git push');
  assert.equal(hits[2].why, 'vercel 배포');
  assert.equal(hits[4].why, '출력 리다이렉션: 작업 폴더 밖 경로(/etc/x)');
  assert.ok(english(hits.filter(h => h.whyMsg)) >= 8);
  const refusals = [chatToolVerdict({ tool: 'Bash', input: {}, cwd: '/w' }), chatToolVerdict({ tool: 'Read', input: { file_path: '/w/.env' }, cwd: '/w' }), chatToolVerdict({ tool: 'Read', input: { file_path: '/etc/hosts' }, cwd: '/w', home: '/home/u' })];
  assert.equal(english(refusals), 3);
});

test('chat: stored action rows, errors, the bundle and its enriched text', async () => {
  const project = { id: 'p', name: 'app' };
  const check = (type, args, items = []) => chatActions.checkChatAction.call({ store: { get: () => null, where: () => [] } }, project, { type }, args, items);
  const item = { id: 'i', kind: 'decision', title: 'login', options: [{ id: 'go', label: '승인', labelMsg: { k: 'srvcards.option.approve', a: [] }, text: 'none' }] };
  const verdicts = [check('nope', {}), check('pause_project', {}), check('start_goal', {}), check('start_goal', { title: 'add' }), check('fix_goal', {}), check('decision', { itemId: 'x' }), check('decision', { itemId: 'i', option: 'go' }, [item]), check('request_access', { needs: [{ kind: 'bad', value: 'x' }] })];
  assert.equal(verdicts[6].summary, '「login」에서 「a) 승인」 선택');
  english(verdicts);
  await assert.rejects(chatActions.answerChatAction.call({ store: { get: () => null } }, 'p', 'x', 'apply'), error => error.msg?.k === 'srvcards.action.notFound' && error.message === '지시를 찾을 수 없습니다.');
  assert.throws(() => chatBinding.resolveProjectChatTarget.call({ store: { get: () => null } }, 'p'), error => error.msg.k === 'srvcards.chat.noProject');

  const items = [{ id: 'one', kind: 'decision', title: 'login', detail: 'pick', recommendation: 'go', options: item.options },
    { id: 'two', kind: 'hardstop', title: 'push', detail: '', options: [{ id: 'no', label: '거절', labelMsg: { k: 'srvcards.option.reject', a: [] }, text: 'required' }] }];
  for (const target of [project, { ...project, paused: true }, { ...project, autopilot: { stopped: { reason: 'budget' } }, quietPlanNarrowed: { deferred: ['later'] } }]) {
    const bundle = chatProactive.buildBundle(target, items, 'pile');
    assert.equal(render(wire(bundle.textMsg), 'ko'), bundle.text);
    assert.doesNotMatch(render(wire(bundle.textMsg), 'en'), HANGUL);
    const enriched = { summary: 'sum', items: [{ n: 1, background: 'bg', evidence: ['a.md'], why: 'because' }, { n: 2, background: '', evidence: [], why: 'also' }] };
    const msg = bundleMsg(bundle.parts, bundle.rows, enriched, wire(bundle.said));
    assert.equal(render(wire(msg), 'ko'), renderBundleText(bundle.parts, bundle.rows, enriched));
    assert.doesNotMatch(render(wire(msg), 'en'), HANGUL);
  }
});

test('unfinished work cards', () => {
  const rows = [{ id: 'a', title: 'login', status: 'skipped', reason: 'same failure' }, { id: 'b', title: 'report', status: 'unresolved', runId: 'r', reason: 'other' }];
  const self = { store: { peek: () => ({ status: 'stopped_hard' }), get: () => null } };
  const items = continuation.continuationItems.call(self, { id: 'p', continuation: { items: rows, contract: {} }, quietMode: { enabled: true } });
  assert.match(items[0].detail, /^작업: login\n상황: /);
  assert.ok(english({ items }) >= 10);
});

test('intake cards, failure reasons and reply format errors', () => {
  const project = (id, intake) => ({ id, name: 'app', intake: { round: 1, questions: [], spec: {}, sources: {}, firstGoals: [], goalChoices: [], ...intake } });
  const projects = [project('a', { status: 'waiting', questions: [{ status: 'open' }] }), project('b', { status: 'review', keyword: 'k', spec: { outcome: 'o', done: 'd' }, sources: { outcome: { kind: 'answer' }, done: { kind: 'proposal' } } }),
    project('c', { status: 'failed', error: 'boom', failure: { hint: 'again' } }), project('d', { status: 'confirmed', spec: { workMode: '혼자' }, goalsError: 'boom' }),
    project('e', { status: 'confirmed', spec: { workMode: '혼자' }, firstGoals: [{ title: 'first' }], goalChoices: [{ index: 0, status: 'proposed' }] })];
  const self = { store: { peekAll: () => projects, all: () => [] }, now: () => 0, intakeSetupItems: () => [], syncContinuation: () => null, autopilotItems: () => [], continuationItems: () => [], quietNeedItems: () => [], accessRecheckItems: () => [], intakePlanItems: () => [], intakeGoalDigest: () => 'g', intakeGoalBusy: () => null, planGoalAuthorization: () => null };
  const items = intakeDecisions.intakeItems.call(self);
  assert.deepEqual(items.map(i => i.kind).sort(), ['intakefail', 'intakegoal', 'intakenogoals', 'intakeround', 'intakespec']);
  assert.equal(items.find(i => i.kind === 'intakespec').options[1].labelMsg.k, 'intake.spec.fix');
  assert.ok(english({ items }) >= 15);
  const problems = [{ status: 'not_sent' }, { status: 'refused', code: 'model_not_found' }, { status: 'refused', denials: [{ tool: 'Read', target: 'x' }], deniedMore: 2 }, { status: 'refused', result: 'no' }, { status: 'uncertain', reason: 'timeout' }, null].map(r => intakeProblem(r));
  assert.equal(english(problems), problems.length * 2);
  assert.throws(() => parseIntakeReply('{"zz":1}', { questions: [] }), error => error.message === '알 수 없는 항목: zz' && render(error.msg, 'en') === 'Unknown items: zz');
});

test('a decision that cannot be answered here', () => {
  assert.throws(() => applyDecisionItem({}, { kind: 'zz' }), error => error.msg.k === 'srvcards.apply.notHere' && error.message === '이 결정은 여기서 답할 수 없습니다.');
});
