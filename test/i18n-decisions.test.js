// 결정함·결정 카드와 결과 기록 화면: 영어에서 한글이 남지 않고 한국어는 그대로다. 자료는 ASCII다.
// DOM을 쓰는 파일은 작은 가짜 문서를 두고 불러와, 화면에 쓰는 글(innerHTML·textContent·알림)을 모은다.
import test from 'node:test';
import assert from 'node:assert/strict';
import { koreanLeft } from './helpers/i18n-english.js';
import { setLocale } from '../public/i18n/index.js';

// ---- 가짜 문서
const seen = [], handlers = {};
const node = (extra = {}) => {
  const el = { hidden: false, open: false, isConnected: true, dataset: {}, classList: { add() {}, remove() {}, toggle() {} },
    setAttribute(name, value) { if (name === 'aria-label') seen.push(`<i aria-label="${value}"></i>`); }, addEventListener() {}, append() {}, focus() {},
    querySelector: () => null, querySelectorAll: () => [], showModal() { this.open = true; }, close() { this.open = false; }, ...extra };
  for (const name of ['innerHTML', 'textContent']) {
    let value = '';
    Object.defineProperty(el, name, { get: () => value, set(next) { value = String(next); if (!el.muted) seen.push(value); } });
  }
  return el;
};
const elements = new Map(), lists = new Map();
globalThis.localStorage = { getItem: () => null, setItem() {} };
globalThis.window = { addEventListener() {} };
globalThis.document = { hidden: false, activeElement: null, body: node(), addEventListener(name, fn) { (handlers[name] ||= []).push(fn); },
  querySelector: selector => elements.get(selector) ?? null, querySelectorAll: selector => lists.get(selector) ?? [], getElementById: () => null, createElement: () => node() };
const relayBody = node(), relayDialog = node(), consentCard = node(), toastBox = node(), sheetEmpty = node();
for (const [selector, el] of [['#relay-review-body', relayBody], ['#relay-review-dialog', relayDialog], ['#relay-consent-card', consentCard], ['#toast', toastBox],
  ['#sheet-empty', sheetEmpty], ['#decision-sheet', node()]]) elements.set(selector, el);
let route = () => ({});
globalThis.fetch = async (url, options) => { const body = await route(url, options); return { ok: true, status: 200, json: async () => body }; };

const { ui } = await import('../public/ui.js');
const { badge } = await import('../public/shared/format.js');
const { quietStageText } = await import('../public/shared/quiet-labels.js');
const decisions = await import('../public/views/render-decisions.js');
const sheet = await import('../public/views/sheet.js');
const card = await import('../public/views/decision-card.js');
const records = await import('../public/views/delivery-records.js');
const reply = await import('../public/views/reply-summary.js');
const criteria = await import('../public/views/criterion-records.js');
const releases = await import('../public/views/render-releases.js');
const { renderContinuation } = await import('../public/views/render-continuation.js');
const context = await import('../public/views/render-run-context.js');
const { renderRelayDecisions } = await import('../public/views/render-relay-decisions.js');
const relay = await import('../public/views/relay-decisions.js');
const { renderRelayConsent } = await import('../public/views/render-relay-consent.js');
const consent = await import('../public/views/relay-consent.js');
const { approvalsPanel } = await import('../public/views/render-approvals.js');
const { approvalNotice } = await import('../public/views/render-approval.js');

const settle = async () => { for (let i = 0; i < 6; i++) await new Promise(resolve => setImmediate(resolve)); };
const fire = async (name, target) => { for (const fn of handlers[name] || []) fn({ target, preventDefault() {} }); await settle(); };
const clicked = (selector, element) => ({ closest: asked => (asked === selector ? element : null) });
const failing = () => { throw new Error('offline'); };

// ---- 순수 조각
function decisionScreens() {
  const option = (id, text = 'none', extra = {}) => ({ id, label: id, text, ...extra });
  const item = (kind, extra = {}) => ({ id: `d-${kind}`, kind, here: true, title: 'title', detail: 'detail', who: 'worker', runId: 'r', options: [option('a')], ...extra });
  const kinds = Object.keys(decisions.KIND_TITLE);
  const plan = { fields: { outcome: 'o', scope_in: 'in', scope_out: 'out', constraints: 'c', limits: 'l', hardware: 'h', decisions: 'd', done: 'x' },
    candidates: [{ index: 0, title: 'a', description: 'b', autonomy: 'auto' }, { index: 1, title: 'c', description: 'd', skip: true, delegateDecision: true }, { index: 2, title: 'e', description: 'f' }],
    access: [{ kind: 'network', value: 'x' }], canDelegate: true, mode: 'auto', folder: '/w/app', roles: { preset: 'pair', lead: { provider: 'codex' } },
    codebaseProfile: { summary: 's', verifyCommands: ['make'] }, needsGap: [{ kind: 'ssh', value: 'box', auto: true, goal: 'g' }, { kind: 'network', value: 'all' }] };
  const planItem = (p, extra = {}) => item('intakeplan', { plan: p, planDigest: 'abcdef0123456789', projectId: 'p', options: [option('approve')], ...extra });
  const long = 'x'.repeat(700);
  const out = [...Object.values(decisions.KIND_TITLE)];
  for (const kind of kinds.filter(k => !['approvalgroup', 'intakeplan', 'intakesetup'].includes(k))) {
    out.push(decisions.renderDecisionCard(item(kind)), decisions.decisionLine(item(kind)), decisions.renderDecisionCard(item(kind, { held: 'held' })));
  }
  out.push(decisions.renderDecisionCard(item('unknown', { title: '' })), decisions.renderDecisionCard(item('unknown', { held: 'h' })), decisions.decisionLine(item('unknown')),
    decisions.renderDecisionCard(item('approvalgroup', { requests: [{ id: '1', command: 'ls', always: true }, { id: '2', command: long, tool: 'Bash' }, { id: '3', command: 'a\nb' }], cwd: '/w', options: [option('accept_all')] })),
    decisions.renderDecisionCard(item('approvalgroup', { here: false, requests: [] })),
    decisions.renderDecisionCard(planItem(plan)), decisions.renderDecisionCard(planItem({ ...plan, access: null, mode: 'step', folder: '', roles: {}, canDelegate: false, codebaseProfile: null, needsGap: [] })),
    decisions.renderDecisionCard(planItem({ ...plan, access: [], roles: { preset: 'solo' } }, { delegateDecisions: true })),
    ...['approve', 'fix'].map(action => decisions.renderDecisionCard(item('coordinatorhistory', { action, history: { summary: 's', reason: 'r', nextAction: 'n', reviewId: 'v', reviewHash: 'h', evidence: [{ criterionId: 'c', status: 'passed', deliveryId: 'd', hash: 'h' }] } }))),
    decisions.renderDecisionCard(item('coordinatorhistory', { history: { reviewed: true } })),
    decisions.renderDecisionCard(item('approval', { here: false, command: long })), decisions.renderDecisionCard(item('approval', { here: false, where: 'box', command: 'a\nb' })),
    decisions.renderDecisionCard(item('intakegoal', { planInput: { a: 1 } })),
    decisions.renderDecisionCard(item('intakegoal', { planInput: { a: 1 } }), { plans: { '{"a":1}': { lines: [{ label: 'L', provider: 'codex' }] } } }),
    decisions.renderDecisionCard(item('chataction', { detail: 'main\n자세히 보기: raw' })),
    decisions.renderDecisionCard(item('decision', { packetSummary: { changes: ['a'], verification: ['b'], unresolved: ['c'] }, replySummary: { conclusion: 'c', next: 'n', state: 'ok' }, nextAction: 'go', recommendation: 'free' })),
    decisions.renderDecisionCard(item('blocked', { question: { summary: 's', reason: 'r', options: [{ label: 'l', impact: 'i' }] }, replySummary: { conclusion: 'c' }, alternatives: [{ label: 'l', impact: 'i' }],
      options: [option('fix', 'required', { suggestionOptions: [{ label: 'l', impact: 'i' }, { label: 'm', impact: 'j' }] }), option('stop')] })),
    decisions.renderDecisionCard(item('blocked', { options: [option('fix', 'required', { suggestion: 's' })] })),
    decisions.renderDecisionCard(item('decision', { recommendation: 'a', openPolicy: 'p', options: [option('a', 'optional'), option('b', 'required')] })),
    decisions.renderDecisionCard(item('accessneed', { needList: [{ index: 0, what: 'w', value: 'v', risky: true }, { index: 1, what: 'w', value: 'v', canWrite: true }] })),
    decisions.renderDecisionCard(item('confirm', { pageOnly: true, page: 'run' })), decisions.renderDecisionCard(item('decision', { pageOnly: true, page: 'run' })),
    decisions.renderDecisionCard(item('intakesetup', { pageOnly: true, projectId: 'p' })), decisions.renderDecisionCard(item('intakeround', { pageOnly: true, projectId: 'p' })),
    decisions.renderDecisionCard(item('intakesetup', { setup: { local: true, folders: [] }, options: [option('cancel')] }), { embedded: true, providers: [] }));
  out.push(decisions.renderDecisionCard(item('decision', { options: [option('a', 'optional')] })));
  for (const lock of [{}, { reviewing: true, since: 1, stage: 'lead' }, { reviewing: true, stage: 'review', round: 2 }]) {
    out.push(decisions.renderDecisionCard(item('decision', { quietLock: lock })).replaceAll(quietStageText(lock.stage, lock.round), 'stage'));
  }
  const stalled = kind => ({ name: kind === 'stall' ? '' : 'app', quietMode: { enabled: true }, quietStall: { kind, reason: 'why' } });
  const projects = ['rest', 'idle', 'waiting', 'stall'].map(stalled);
  out.push(decisions.renderStallNotes(projects), decisions.renderStallNotes([{ ...stalled('rest'), name: '' }]), ...projects.map(decisions.stallLine),
    decisions.autopilotStopLine({ autopilot: { stopped: { reason: 'budget' } } }), decisions.autopilotStopLine({ autopilot: { stopped: {} } }),
    decisions.renderDecisionNotice({ failed: true }), decisions.renderDecisionNotice({ errors: ['x'] }), decisions.bellView(2).label);
  return out;
}
function recordScreens() {
  const out = [];
  for (const summary of [{ conclusion: 'c', next: 'n', state: 'ok' }, { conclusion: 'c', next: 'ssh', auto: true }, { next: 'n' }]) out.push(reply.renderSummaryBlock(summary, { detail: 'd', runId: 'r' }));
  out.push(reply.renderSummaryBlock(null, { detail: 'd' }), ...reply.nextActions('승인 · 수정', { runId: 'r' }).map(a => a.label));
  const entry = (extra = {}) => ({ id: 'e', type: 'agent', mode: 'honor', phase: 'unconfirmed', ...extra });
  const waits = releases.releaseWaits({ hardware: [{ name: 'gpu', entries: [entry(), entry({ status: 'uncertain' }), entry({ phase: 'x', warnings: [{ code: 'overrun' }] })] }] });
  out.push(releases.renderReleaseCards(waits));
  const statuses = ['pending', 'active', 'verified', 'skipped', 'unresolved', 'excluded'];
  const ledger = { items: statuses.map(status => ({ status, title: status, runId: 'r', runVersion: 1, exclusion: status === 'excluded' ? { reason: 'x' } : null })), documentRecords: [1] };
  const run = { id: 'r', projectId: 'p', version: 1, status: 'completed', criteria: [{ id: 'c', type: 'file', status: 'passed', path: 'a.txt', evidence: [{ source: 'file', passed: true, version: 1, hash: 'h' }] }] };
  out.push(renderContinuation({ id: 'p', continuation: ledger, completionProposal: { blockers: ['x'] } }, { runs: [run] }),
    renderContinuation({ id: 'p', continuation: { items: [] }, completion: { status: 'verified' } }, { embedded: true }));
  const notice = { summary: 's', reason: 'r', status: 'pending', options: [{ label: 'l', impact: 'i' }], recommendation: 'x', nextAction: 'y' };
  out.push(context.decisionText({}), context.decisionText({ decisionNotice: notice }),
    context.decisionText({ decisionNotice: { ...notice, userNotification: { status: 'requested' } } }, { notificationPermission: 'granted' }),
    context.reservationTable([]), context.reservationTable(['queued', 'reserved', 'running', 'uncertain', 'completed', 'failed', 'cancelled']
      .map(status => ({ status, sessionId: 's', taskId: 't', resourceId: 'g', purpose: 'p', estimatedEndAt: status === 'running' ? 0 : undefined, evidence: 'e' })), { now: 1 }).replaceAll(/\d\d:\d\d:\d\d|오전|오후/g, ''));
  const receipts = ['queued', 'claimed', 'applied', 'rejected', 'invalidated', 'uncertain', 'odd'].map(status => ({ status }));
  const remote = { sourceNodeId: 'n', sourceName: 'box', projectId: 'p', receivedAt: 1000, items: [{ id: 'i', response: 'review', summary: 's' }], receipts };
  out.push(renderRelayDecisions([{ ...remote, offline: true, stale: true, completeness: 'partial' }, { ...remote, projectName: 'app' }]),
    renderRelayConsent({ loading: true }), renderRelayConsent({}), renderRelayConsent({ setup: { hubName: 'hub', hubNodeId: 'abcdefgh1' },
      grants: [{ id: 'g', hubNodeId: 'abcdefgh1', expiresAt: Date.now() + 60000 }, { id: 'old', revokedAt: 1 }] }));
  const codex = { provider: 'codex', interface: 'app', transport: 'managed', connection: 'app-server' }, claude = { provider: 'claude', transport: 'managed', mode: 'workspace-write' };
  for (const session of [codex, claude]) for (const askApprovals of [true, false]) out.push(approvalsPanel({ id: 'r', askApprovals }, session));
  const waiting = { id: 's', state: 'approval_required' };
  out.push(approvalNotice(waiting), approvalNotice(waiting, [{ sessionId: 's', status: 'running' }]), approvalNotice(waiting, [], [{ quietMode: { enabled: true }, roles: { workerSessionId: 's' } }]));
  const field = { value: '', focus() {} };
  card.addScopeSuggestion({ dataset: { scopeLabel: 'l', scopeImpact: 'i' }, closest: () => ({ querySelector: () => field }) });
  out.push(field.value);
  return out;
}

// ---- 문서를 쓰는 조각
let pass = 0;
async function liveScreens() {
  seen.length = 0;
  const out = [];
  pass += 1;
  ui.authGeneration = pass; ui.csrf = 'c'; ui.currentView = 'run';

  // 결정함 시트
  ui.decisions = { counts: { here: 0 }, items: [] };
  sheet.closeWhenDone(); sheet.cancelAutoClose();

  // 전달 기록
  const runId = `run${pass}`; ui.selectedRun = runId;
  ui.state = { sessions: [{ id: 's', provider: 'codex', interface: 'app', transport: 'managed' }] };
  const kinds = ['resource_plan', 'decision', 'review', 'nudge', 'work'];
  const rows = kinds.map((kind, i) => ({ id: `${runId}-${kind}`, runId, kind, status: i ? 'odd' : 'uncertain', sessionId: 's', version: 1, reason: 'why' }));
  const draw = recent => records.deliveryHistory({ id: runId }, recent, () => {}).replaceAll(badge('uncertain'), '');
  route = failing; out.push(draw(rows)); await Promise.resolve(); out.push(draw(rows)); await settle(); out.push(draw(rows));
  route = () => ({ deliveries: [], next: 3 }); await fire('click', { closest: s => (s === '[data-history-more]' ? { dataset: { historyMore: runId } } : null) }); out.push(draw(rows));
  const emptyRun = `empty${pass}`; ui.selectedRun = emptyRun; route = () => ({ deliveries: [] });
  records.deliveryHistory({ id: emptyRun }, [], () => {}); await settle(); out.push(records.deliveryHistory({ id: emptyRun }, [], () => {}));
  ui.selectedRun = runId;
  const full = { requestedModel: { provider: 'codex', controlled: true }, memoryContext: { builderVersion: 2, profile: 'work' },
    resultPacket: { claim: { decisions: ['a'], changes: ['b'], verification: ['c'], unresolved: ['d'], references: ['e'] } },
    observedEvidence: [{ criterionId: 'c', source: 's', passed: true, version: 1 }, { criterionId: 'c', source: 's', passed: false, version: 1 }],
    telemetry: { requestBytes: { total: 10 } }, resultSource: { truncated: true }, hardwareExecution: { state: 'x', executionId: 'y' }, hardwareVerification: { evidence: 'e' },
    sentBody: 'body', result: 'result', summary: { conclusion: 'c' }, usage: { a: 1 }, diagnostic: 'diag' };
  const open = (row, version) => {
    const slot = node();
    return { open: true, isConnected: true, dataset: { recordRun: runId, deliveryRecord: row.id, recordVersion: version }, querySelector: () => slot };
  };
  const version = row => `${row.id}:${row.status}`;
  route = url => ({ delivery: { ...full, id: decodeURIComponent(url.split('/').at(-1)), runId } });
  records.loadOpenDeliveryRecords({ querySelectorAll: () => [open(rows[1], version(rows[1]))] }); await settle();
  route = url => ({ delivery: { id: decodeURIComponent(url.split('/').at(-1)), runId, requestedModel: { controlled: false } } });
  records.loadOpenDeliveryRecords({ querySelectorAll: () => [open(rows[2], version(rows[2]))] }); await settle();
  route = failing; records.loadOpenDeliveryRecords({ querySelectorAll: () => [open(rows[3], version(rows[3]))] }); await settle();
  out.push(records.modelEvidence({}), ...['review', 'decision', 'other'].map(profile => records.memorySelection({ builderVersion: 2, profile })));
  // 창은 누를 때마다 새 가짜 노드로 만든다(getElementById가 null).
  const realCreate = document.createElement;
  const dialogBody = node(), dialog = node({ querySelector: selector => (selector === '[data-record-close]' ? node() : dialogBody) });
  document.createElement = () => dialog;
  route = () => ({ delivery: { ...full, id: 'x', result: '' } }); await fire('click', clicked('[data-record-detail]', { dataset: { recordDetail: 'x' } }));
  route = () => ({ delivery: { ...full, id: 'x' } });
  await fire('click', clicked('[data-record-detail]', { dataset: { recordDetail: 'x' } }));
  route = failing; await fire('click', clicked('[data-record-detail]', { dataset: { recordDetail: 'x' } }));
  document.createElement = realCreate;

  // 검증 기록
  const criterion = { id: 'c', detailVersion: 'v', evidence: [{ source: 'odd', version: 1, detail: 'd' }] };
  out.push(criteria.criterionRecord({ id: runId, version: 1 }, criterion));
  for (const [id, answer] of [['ok', () => ({ runId, version: 1, detailVersion: 'v', criterion })], ['no', failing]]) {
    const slot = node(), element = { open: true, dataset: { criterionRun: runId, criterionVersion: '1', criterionRecord: id, criterionRevision: 'v' }, querySelector: () => slot };
    lists.set('[data-criterion-record][open]', [element]); route = answer;
    criteria.loadOpenCriterionRecords({ querySelectorAll: () => [element] }); await settle();
  }

  // 다른 기기 결과 검토
  const project = { sourceNodeId: 'n', sourceName: 'box', projectId: 'p', grantId: 'g', grantRevision: 1, receivedAt: 1,
    items: [{ id: 'i', response: 'review', summary: 's', decisionDigest: 'd', decisionVersion: 1 }] };
  route = () => ({ projects: [project] }); relay.refreshRelayDecisions(() => {}); await settle(); out.push(relay.relayDecisionHtml('all'));
  const review = async (post, get) => {
    route = url => (url === '/api/relay/review' ? post() : url.endsWith('/close') ? {} : get(url));
    await fire('click', clicked('[data-relay-review]', { dataset: { relayReview: 'i', relaySource: 'n', relayProject: 'p', relayGrant: 'g', relayRevision: '1' } }));
  };
  const asked = () => ({ requestId: 'q' }), packet = extra => ({ sourceNodeId: 'n', projectId: 'p', grantId: 'g', grantRevision: 1, decisionVersion: 1, expiresAt: Date.now() + 60000, packetHash: 'h', ...extra });
  await review(failing, failing);
  await review(() => ({}), failing);
  await review(asked, failing);
  await review(asked, () => ({ status: 'source-only' }));
  for (const status of ['queued', 'claimed', 'applied', 'rejected', 'invalidated', 'uncertain', 'odd']) await review(asked, () => ({ status: 'submitted', receipt: { status } }));
  await review(asked, () => ({ status: 'ready', packet: packet({ projectId: 'other' }) }));
  await review(asked, () => ({ status: 'ready', packet: packet({ expiresAt: 1 }) }));
  relayDialog.open = false;
  for (const answer of [failing, () => ({})]) {
    // 전체 결과 화면(render-remote-review.js)은 이 영역이 아니라 모으지 않는다.
    relayBody.muted = true;
    await review(asked, url => (url.endsWith('/answer') ? answer() : { status: 'ready', packet: packet() }));
    relayBody.muted = false;
    relayBody.querySelector = selector => (selector === '[data-remote-reviewed]' ? { checked: true } : null);
    await fire('click', clicked('[data-remote-action]', { dataset: { remoteAction: 'approve' } }));
    relayBody.querySelector = () => null;
  }
  relay.invalidateRelayReview();

  // 결과 확인 동의
  const projectId = `project${pass}`; ui.selectedProject = projectId;
  const grant = { id: 'g', hubNodeId: 'abcdefgh1', expiresAt: Date.now() + 60000 };
  let connectFails = false, notified = true;
  route = url => {
    if (url.startsWith('/api/relay/setup')) return { hubName: 'hub', hubNodeId: 'abcdefgh1' };
    if (url.endsWith('/connect')) return connectFails ? failing() : {};
    if (url.endsWith('/revoke')) return { remoteNotified: notified };
    return url === '/api/relay/grants' ? { grant } : { grants: [grant] };
  };
  consent.refreshRelayConsent(projectId); await settle();
  const form = { id: 'relay-consent-form', elements: { review: { checked: true }, confirm: { checked: true }, duration: { value: '86400000' } }, querySelector: () => ({}) };
  await fire('submit', form); connectFails = true; await fire('submit', form); connectFails = false;
  await fire('click', clicked('[data-relay-connect]', { dataset: { relayConnect: 'g' } }));
  await fire('click', clicked('[data-relay-revoke]', { dataset: { relayRevoke: 'g' } }));
  notified = false; await fire('click', clicked('[data-relay-revoke]', { dataset: { relayRevoke: 'g' } }));
  const otherId = `other${pass}`; ui.selectedProject = otherId; route = url => (url.startsWith('/api/relay/setup') ? {} : { grants: null });
  consent.refreshRelayConsent(otherId); await settle();
  consent.refreshRelayConsent(null);
  clearTimeout(ui.toastTimer);
  return [...out, ...seen];
}

const screens = async () => [...decisionScreens(), ...recordScreens(), ...await liveScreens()].join('\n');

test('decision cards, the decision sheet and the record screens are English, and Korean by default', async () => {
  const korean = await screens();
  for (const expected of [/불확실한 전달 확인 필요/, /이번에 할 일 확인/, /모두 처리했습니다/, /서버 검증 근거 참조 2건/, /전달 기록/, /전체 기록을 읽지 못했습니다/,
    /결과를 요청하지 못했습니다/, /응답을 보내지 못했습니다/, /동의를 철회하고/, /동의 목록을 확인하지 못했습니다/, /총괄 선택지: l/]) assert.match(korean, expected);
  setLocale('en');
  try {
    const english = await screens();
    assert.deepEqual(koreanLeft(english), []);
    for (const expected of [/Check a request with an unknown result/, /All handled\./, /Request record/, /Could not request the result/, /Consent withdrawn and/, /Coordinator option: l/]) assert.match(english, expected);
  } finally { setLocale('ko'); }
});
