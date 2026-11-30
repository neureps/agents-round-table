import test from 'node:test';
import assert from 'node:assert/strict';
import { renderQuietRecord, renderSummaryCard, quietResumeBadge } from '../public/views/render-quiet-record.js';

// 방해금지 v2 Q2-3 화면: 「방해금지 기록」 패널(요약 카드 → 다시 진행할 것 → 확인하면 좋은 가정 → 참고 기록)과 컨트롤러 흐름.
const row = (over = {}) => ({ id: 'a1', generation: 2, at: 1_700_000_000_000, runId: null, goalTitle: '목표 <b>A</b>', kind: 'skipped', kindLabel: '건너뜀', decidedBy: 'system',
  summary: '같은 실패 3회로 건너뜀', rationale: '이유 문장', review: [{ round: 1, verdict: 'fail', alternatives: ['대안 X'] }], evidence: ['d1'], reversible: { checkpoint: 'cp1' }, followUp: 'resume',
  resolvedAt: null, resolution: null, ...over });
const data = (over = {}) => ({ quietOn: false, generation: 2, generations: [{ generation: 2, startedAt: 1_700_000_000_000, endedAt: 1_700_003_600_000, current: false }, { generation: 1, startedAt: 1, endedAt: 2, current: false }],
  summary: { generation: 2, startedAt: 1_700_000_000_000, endedAt: 1_700_003_600_000, counts: { completed: 3, skipped: 1, hardStops: 0, assumptions: 2, resumeOpen: 1, confirmOpen: 1, decisions: 9 },
    resume: [{ id: 'a1', goalTitle: '목표 A', summary: 's' }], confirm: [{ id: 'c1', goalTitle: '목표 C', summary: 's' }], checkpoints: ['cp1', 'cp2'], leadNarrative: null }, counts: { resumeOpen: 1, confirmOpen: 1 }, ...over });
const confirmRow = (over = {}) => row({ id: 'c1', kind: 'assumption', kindLabel: '가정', decidedBy: 'lead', followUp: 'confirm', summary: '추천안 A로 진행', goalTitle: '목표 C', review: [], ...over });
const state = (over = {}) => ({ data: data(over.data), lists: { resume: { items: [row()], next: null, total: 1 }, confirm: { items: [confirmRow()], next: null, total: 1 },
  none: { items: [{ collapsed: true, kind: 'retry', kindLabel: '재시도', ids: ['r1', 'r2', 'r3', 'r4', 'r5'], count: 5, at: 1_700_000_100_000, oldestAt: 1_700_000_000_000, summary: '재시도 5회', followUp: 'none' }, { ...row({ id: 'n1', kind: 'idle', kindLabel: '쉼', followUp: 'none', summary: '일이 없어 쉼' }) }], next: 'x', total: 6 } }, ...over.state });

test('the panel shows the summary card, then what to resume, then the assumptions, then the folded reference log', () => {
  const html = renderQuietRecord(state());
  const order = ['data-qr-summary', '다시 진행할 것', '확인하면 좋은 가정', '참고 기록 6건'].map(x => html.indexOf(x));
  assert.ok(order.every(i => i >= 0) && order.every((v, i) => i === 0 || v > order[i - 1]), `sections in order: ${order}`);
  assert.match(html, /완료 <b>3<\/b>/);assert.match(html, /건너뜀 <b>1<\/b>/);assert.match(html, /<code>cp1<\/code>/);
  assert.match(html, /data-qr-resume="a1"[^>]*>이어서 진행/);assert.doesNotMatch(html.match(/data-qr-resume="a1"[^>]*>/)[0], /disabled/);
  assert.match(html, /data-qr-confirm="c1"[^>]*>맞음/);assert.match(html, /data-qr-revise-open="c1"[^>]*>다르게/);
  assert.match(html, /<details class="qr-refs" data-qr-refs>/);assert.doesNotMatch(html, /<details class="qr-refs"[^>]*open/, 'the reference log is folded by default');
  assert.match(html, /재시도 5회/);assert.match(html, /data-qr-ids="r1,r2,r3,r4,r5"/);assert.match(html, /data-qr-more="none"/, 'more rows can be loaded');
  assert.match(html, /리뷰 1차 대안 제시: 대안 X/);assert.match(html, /되돌리기: <code>cp1<\/code>/);
  assert.match(html, /목표 &lt;b&gt;A&lt;\/b&gt;/);assert.doesNotMatch(html, /목표 <b>A<\/b>/, 'text is escaped');
  assert.match(html, /<select data-qr-generation>[\s\S]*<option value="2" selected>[\s\S]*<option value="1">/, 'an earlier quiet period can be picked');
});

test('while quiet is on every action is locked with a reason and the current period shows no summary card; resolved rows show what was done', () => {
  const html = renderQuietRecord(state({ data: { quietOn: true, generations: [{ generation: 2, startedAt: 1, endedAt: null, current: true }] } }));
  assert.match(html, /방해금지 중에는 총괄이 처리합니다/);
  for (const attr of ['data-qr-resume', 'data-qr-confirm', 'data-qr-revise-open']) assert.match(html.match(new RegExp(`${attr}="[^"]*"[^>]*>`))[0], /disabled/, attr);
  assert.doesNotMatch(html, /data-qr-summary/);
  const done = renderQuietRecord(state({ state: { lists: { resume: { items: [row({ resolvedAt: 5, resolution: { action: 'resume', result: 'left_paused' } })] }, confirm: { items: [confirmRow({ resolvedAt: 6, resolution: { action: 'confirm' } })] }, none: { items: [] } } } }));
  assert.match(done, /일시정지로 되돌렸습니다/);assert.match(done, /맞음으로 닫았습니다/);assert.doesNotMatch(done, /data-qr-resume=|data-qr-confirm=/, 'no buttons on a resolved row');
});

test('the revise input appears for the chosen assumption and its send button needs text', () => {
  const closed = renderQuietRecord(state());assert.doesNotMatch(closed, /data-qr-note/);
  const empty = renderQuietRecord(state({ state: { reviseFor: 'c1', note: '' } }));
  assert.match(empty, /<textarea[^>]*data-qr-note="c1"/);assert.match(empty.match(/data-qr-revise-send="c1"[^>]*>/)[0], /disabled/);
  const typed = renderQuietRecord(state({ state: { reviseFor: 'c1', note: '범위를 넓혀 <i>다시</i>' } }));
  assert.doesNotMatch(typed.match(/data-qr-revise-send="c1"[^>]*>/)[0], /disabled/);assert.match(typed, /범위를 넓혀 &lt;i&gt;다시&lt;\/i&gt;/);
});

test('loading, failure and empty lists render their own state; the badge counts only unresolved resume items and never while quiet is on', () => {
  assert.match(renderQuietRecord(null), /불러오는 중/);
  const failed = renderQuietRecord({ error: '서버 <x>' });assert.match(failed, /role="alert">서버 &lt;x&gt;/);assert.match(failed, /data-qr-reload/);
  const empty = renderQuietRecord({ data: data({ generations: [] }), lists: { resume: { items: [] }, confirm: { items: [] }, none: { items: [], total: 0 } } });
  assert.equal((empty.match(/없습니다\./g) || []).length, 3);assert.match(empty, /참고 기록 0건/);
  assert.equal(renderSummaryCard(null), '');
  assert.equal(quietResumeBadge({ quietRecord: { resumeOpen: 3 }, quietMode: { enabled: false } }), 3);
  assert.equal(quietResumeBadge({ quietRecord: { resumeOpen: 3 }, quietMode: { enabled: true } }), 0, 'no badge while quiet is on');
  assert.equal(quietResumeBadge({}), 0);
});

// ---- 컨트롤러: 가짜 document·fetch ----
async function controller(t, { quietOn = false } = {}) {
  const listeners = {}, requests = [];
  const prior = { document: globalThis.document, fetch: globalThis.fetch, CSS: globalThis.CSS };
  const slot = { dataset: {}, innerHTML: '', querySelector: () => null };
  const stubToast = { setAttribute() {} };
  globalThis.document = { addEventListener: (type, fn) => { (listeners[type] ||= []).push(fn); }, removeEventListener() {}, dispatchEvent: e => { for (const fn of listeners[e.type] || []) fn(e);return true; },
    querySelector: s => s === '#toast' ? stubToast : null, body: { append() {} }, createElement: () => ({ dataset: {}, querySelector: () => slot, addEventListener() {}, showModal() {}, close() {}, remove() {} }) };
  globalThis.CSS = { escape: v => v };
  const server = { resolved: new Set(), quietOn, failResolve: null };
  const page = (group, generation) => ({ items: group === 'resume' ? [row()] : group === 'confirm' ? [confirmRow()] : [], next: null, total: 1, generation: generation ?? 2, group,
    generations: [{ generation: 2, startedAt: 1, endedAt: 2, current: false }], summary: null, counts: { resumeOpen: 1, confirmOpen: 1 }, quietOn: server.quietOn });
  globalThis.fetch = async (endpoint, init = {}) => {
    const body = init.body ? JSON.parse(init.body) : null;requests.push({ endpoint, method: init.method || 'GET', body });
    const reply = (status, json) => ({ ok: status < 400, status, json: async () => json });
    if ((init.method || 'GET') === 'POST') return server.failResolve ? reply(409, { error: server.failResolve }) : reply(200, { decision: { id: endpoint.split('/').at(-2), resolvedAt: 9 } });
    const q = new URL(endpoint, 'http://x').searchParams;return reply(200, page(q.get('group'), q.get('generation') ? Number(q.get('generation')) : undefined));
  };
  t.after(() => { Object.assign(globalThis, prior); });
  const { ui } = await import('../public/ui.js');ui.quietRecord = {};ui.csrf = 't';
  const mod = await import(`../public/views/quiet-record.js?case=${Math.random()}`);
  const click = dataset => { const root = { dataset: { quietRecordRoot: 'p1' } };const b = { dataset, hasAttribute: n => n in Object.fromEntries(Object.keys(dataset).map(k => ['data-' + k.replace(/[A-Z]/g, m => '-' + m.toLowerCase()), 1])) };
    for (const fn of listeners.click || []) fn({ target: { closest: s => s === '[data-quiet-record-root]' ? root : s === 'button' ? b : null } }); };
  const type = value => { const root = { dataset: { quietRecordRoot: 'p1' }, querySelector: () => null };
    for (const fn of listeners.input || []) fn({ target: { value, dataset: { qrNote: 'c1' }, closest: s => s === '[data-quiet-record-root]' ? root : s === '[data-qr-note]' ? { value, dataset: { qrNote: 'c1' } } : null } }); };
  return { mod, server, requests, ui, click, type };
}
const tick = () => new Promise(r => setTimeout(r, 15));

test('controller: the three groups are loaded for the latest period; more rows are appended by cursor', async t => {
  const c = await controller(t);
  await c.mod.loadQuietRecord('p1');
  assert.deepEqual(c.requests.map(r => new URL(r.endpoint, 'http://x').searchParams.get('group')).sort(), ['confirm', 'none', 'resume']);
  const state = c.mod.quietRecordStateOf('p1');assert.equal(state.generation, 2);assert.equal(state.lists.resume.items.length, 1);assert.equal(state.busy, false);
  assert.match(c.mod.quietRecordHtml('p1'), /data-qr-resume="a1"/);
  state.lists.none = { items: [{ id: 'x', followUp: 'none', kind: 'retry', kindLabel: '재시도', summary: 's', at: 1 }], next: 'cursor-1', total: 5 };
  c.click({ qrMore: 'none' });await tick();
  const more = c.requests.at(-1);assert.match(more.endpoint, /group=none/);assert.match(more.endpoint, /cursor=cursor-1/);assert.match(more.endpoint, /generation=2/);
});

test('controller: resume, confirm and revise post to the record and reload; revise needs text; a refusal keeps the panel and shows the reason', async t => {
  const c = await controller(t);await c.mod.loadQuietRecord('p1');
  c.requests.length = 0;
  c.click({ qrConfirm: 'c1' });await tick();
  const post = c.requests.find(r => r.method === 'POST');assert.equal(post.endpoint, '/api/projects/p1/quiet-decisions/c1/resolve');assert.deepEqual(post.body, { action: 'confirm' });
  assert.ok(c.requests.filter(r => r.method === 'GET').length >= 3, 'the lists are reloaded after the action');
  c.requests.length = 0;c.click({ qrResume: 'a1' });await tick();assert.deepEqual(c.requests.find(r => r.method === 'POST').body, { action: 'resume' });
  c.requests.length = 0;c.click({ qrReviseOpen: 'c1' });assert.equal(c.mod.quietRecordStateOf('p1').reviseFor, 'c1');
  c.click({ qrReviseSend: 'c1' });await tick();assert.equal(c.requests.some(r => r.method === 'POST'), false, 'no text, no request');
  c.type('  범위를 넓힌다 ');c.click({ qrReviseSend: 'c1' });await tick();
  const revise = c.requests.find(r => r.method === 'POST');assert.deepEqual(revise.body, { action: 'revise', note: '범위를 넓힌다' });
  c.server.failResolve = '방해금지 중에는 총괄이 처리합니다.';c.requests.length = 0;c.click({ qrConfirm: 'c1' });await tick();
  const failed = c.mod.quietRecordStateOf('p1');assert.match(failed.error, /방해금지 중/);assert.equal(failed.busy, false);assert.ok(failed.data, 'the panel keeps its data');
  assert.match(c.mod.quietRecordHtml('p1'), /role="alert">방해금지 중에는 총괄이 처리합니다/);
});

test('controller: choosing another period reloads that generation; a failed read shows a retry button and does not loop', async t => {
  const c = await controller(t);await c.mod.loadQuietRecord('p1');
  const state = c.mod.quietRecordStateOf('p1');
  c.requests.length = 0;await c.mod.loadQuietRecord('p1', { generation: 1 });
  assert.ok(c.requests.every(r => new URL(r.endpoint, 'http://x').searchParams.get('generation') === '1'));
  const prior = globalThis.fetch;globalThis.fetch = async () => ({ ok: false, status: 500, json: async () => ({ error: '읽지 못했습니다' }) });
  c.ui.quietRecord = {};await c.mod.loadQuietRecord('p1');
  assert.match(c.mod.quietRecordStateOf('p1').error, /읽지 못했습니다/);assert.match(c.mod.quietRecordHtml('p1'), /data-qr-reload/);
  globalThis.fetch = prior;c.click({ qrReload: '' });await tick();assert.ok(c.mod.quietRecordStateOf('p1').data);void state;
});
