import test from 'node:test';
import assert from 'node:assert/strict';
import { assertEnglish, koreanLeft } from './helpers/i18n-english.js';
import { setLocale, t } from '../public/i18n/index.js';
import en from '../public/i18n/en/quiet.js';
import { renderQuietRecord, renderSummaryCard, resumeRow } from '../public/views/render-quiet-record.js';
import { renderQuietTopbar, quietMissingGuide, QUIET_ON_NOTE } from '../public/views/quiet-topbar.js';
import { renderGrantsCard, CODEX_NOTE } from '../public/views/render-grants.js';
import { renderAutonomyCard, autonomyDraftOf } from '../public/views/render-autonomy-policy.js';
import { renderAutopilotCard } from '../public/views/render-autopilot.js';
import { renderAccess } from '../public/views/render-access.js';
import { accessLogin } from '../public/views/access-login.js';
import { QUIET_ITEM_LABEL, QUIET_STAGE_LABEL, quietStageText } from '../public/shared/quiet-labels.js';
import { ui } from '../public/ui.js';

// 방해금지·접근·자동 진행·Access 화면의 영어 렌더. 서버가 보내는 글은 ASCII 자료로 넣는다.
const kinds = ['readFolder', 'writeFolder', 'safeCommand', 'allowedCommand', 'shell', 'network', 'modelCopy', 'ssh', 'command', 'odd'];

test('the Quiet Mode record is English in every state', () => {
  const row = (over = {}) => ({ id: 'a1', at: 1_700_000_000_000, goalTitle: 'goal', kindLabel: 'skipped', decidedBy: 'system', summary: 's', rationale: 'why',
    review: [{ round: 1, verdict: 'pass' }, { round: 2, verdict: 'fail', alternatives: ['alt'] }], evidence: ['d1'], reversible: { checkpoint: 'cp1' }, resolvedAt: null, resolution: null, ...over });
  const resolutions = [...['completed', 'reopened', 'reopen_waiting', 'confirm', 'dropped', 'allowed_once', 'goal_replaced', 'goal_completed', 'revise'].map(action => ({ action })),
    { action: 'resume', result: 'resumed' }, { action: 'resume', result: 'left_paused' }, { action: 'resume' }];
  const needs = [...kinds.map(kind => ({ kind, value: 'v', auto: true })), { kind: 'network', value: 'v' }, { kind: 'allowedCommand', value: 'v', covered: true }];
  const summary = { startedAt: 1, endedAt: null, counts: { completed: 1, provisionalOpen: 2 }, resume: [{ summary: 's' }], confirm: [{ goalTitle: 'g' }], checkpoints: ['c'], leadNarrative: 'n' };
  const rows = [row({ decidedBy: 'lead', needs }), row({ decidedBy: 'reviewer', at: null }), row({ decidedBy: 'user' }), row({ decidedBy: 'other' }),
    ...resolutions.map(resolution => row({ resolvedAt: 5, resolution }))];
  const confirm = [row({ id: 'c1' }), row({ id: 'p1', kind: 'provisional_done' }), row({ id: 'c2', resolvedAt: 5, resolution: { action: 'confirm' } })];
  const lists = { resume: { items: rows, next: 'x' }, confirm: { items: confirm }, none: { items: [{ collapsed: true, ids: ['r'], summary: 's', at: 1, oldestAt: 1 }, row()], total: 2 } };
  const data = { quietOn: true, generation: 2, generations: [{ generation: 2, current: true }, { generation: 1, startedAt: 1, endedAt: 2 }], summary };
  const render = () => [renderQuietRecord(null), renderQuietRecord({ error: 'x' }), renderSummaryCard(summary), ...rows.map(item => resumeRow(item, false)),
    ...['c1', 'p1'].map(reviseFor => renderQuietRecord({ data, lists, reviseFor, note: 'n', error: 'e' })),
    renderQuietRecord({ data: { ...data, quietOn: false }, lists }), renderQuietRecord({ data: { generations: [] }, lists: {} })].join('\n');
  assertEnglish(render, /다시 진행할 것/);
});

test('the topbar switch, its history button and the turn-on guide are English', t0 => {
  const prior = { document: globalThis.document, ui: { ...ui } };
  t0.after(() => { globalThis.document = prior.document; Object.assign(ui, prior.ui); });
  const render = () => {
    const out = [QUIET_ON_NOTE(), quietMissingGuide([]).text, quietMissingGuide([{ field: 'folder', reason: 'r' }]).text];
    const quiet = [{ enabled: false }, { enabled: false, generation: 1 }, { enabled: true, state: 'running' }, { enabled: true, state: 'idle', idleReason: 'r' }, { enabled: true, state: 'stopped_by_user' }, { enabled: true }];
    for (const [quietMode, extra] of [...quiet.map(q => [q, {}]), [{ enabled: true }, { quietTransition: true }], [{ enabled: false, generation: 1 }, { quietRecord: { resumeOpen: 2 } }]]) {
      const attrs = [];
      const element = () => ({ dataset: {}, setAttribute: (name, value) => { if (name === 'aria-label') attrs.push(value); } });
      const button = element(), history = element();
      globalThis.document = { querySelector: s => s === '#quiet-topbar' ? button : s === '#quiet-history' ? history : s === '#workspace' ? { hidden: false } : null };
      Object.assign(ui, { state: { projects: [{ id: 'x', quietMode, ...extra }], runs: [] }, currentView: 'intake', intakeProject: 'x' });
      renderQuietTopbar();
      out.push(button.textContent, button.title, ...attrs);
    }
    return out.join('\n');
  };
  assertEnglish(render, /방해금지 · 켜짐/);
});

test('the allowed access card is English, with every source, record and auto-allow state', () => {
  const sources = ['intake', 'goal-user', 'goal-model', 'goal', 'manual', 'approval', 'coupled:ssh', 'odd'];
  const grants = [...sources.map((source, i) => ({ id: String(i), kind: 'ssh', value: 'lab-box', status: 'granted', source, decidedAt: 1, decidedBy: i % 2 ? 'local' : 'public' })),
    { id: 'n', kind: 'network', status: 'granted' }, { id: 'c', kind: 'command', value: 'make', status: 'granted' }, { id: 'p', kind: 'ssh', status: 'proposed' },
    { id: 'd', kind: 'readFolder', value: '/w', status: 'denied', decidedAt: 1 }, { id: 'r', kind: 'ssh', value: 'x', status: 'revoked', revokedAt: 1 }];
  const safe = enabled => ({ enabled, groups: [{ label: 'read', items: [{ id: 'cat', label: 'cat', on: true, note: 'n' }] }],
    extra: ['public', 'local', null].map((addedBy, i) => ({ id: String(i), value: 'make lint', addedBy, warn: 'w' })) });
  const render = () => [renderGrantsCard(grants, { aliases: ['lab-box'], safe: safe(true), codex: true, open: true }), renderGrantsCard([], { aliases: [], safe: { ...safe(false), extra: [] } }),
    renderGrantsCard([]), renderGrantsCard([], { error: 'x' }), CODEX_NOTE()].join('\n');
  assertEnglish(render, /허용된 접근/);
});

test('the autonomy policy card is English, loaded or not, locked or not', () => {
  const view = { stored: true, editable: true, hardStops: [{ title: 'destroy', text: 'x' }], planNeeds: kinds.map((kind, i) => ({ kind, value: 'v', auto: i % 2 === 0, goal: i ? 'g' : '' })),
    toolCatalog: [{ id: 'ls', kind: 'safe', label: 'ls', warn: 'w', unmeasured: true }, { id: 't', kind: 'test', label: 'npm test' }],
    policy: { revision: 3, leadMayDecide: ['a'], mustAsk: [], readFolders: ['/r'], readExclude: [], allowedCommands: ['make'], reviewRounds: 2, sameFailureLimit: 3, tools: {} } };
  const render = () => [renderAutonomyCard(null, { projectId: 'p' }), renderAutonomyCard({ error: 'x' }, { projectId: 'p' }),
    renderAutonomyCard({ view, draft: autonomyDraftOf(view), conflict: true, error: 'x' }, { projectId: 'p', quietOn: true }),
    renderAutonomyCard({ view: { ...view, stored: false, planNeeds: [], policy: { ...view.policy, folder: '/w', allowedCommands: [] } }, saving: true }, { projectId: 'p' })].join('\n');
  assertEnglish(render, /방해금지 때 총괄이 할 수 있는 일/);
  setLocale('en');
  try { assert.match(render(), /Codex \(and old Gemini registrations\), it runs read-only/); } finally { setLocale('ko'); }
});

test('the Auto-run card is English for running, stopped, night and step modes', () => {
  const project = (ap, intake = {}) => ({ id: 'p', intake: { status: 'confirmed', sources: {}, ...intake }, autopilot: { mode: 'auto', budget: { rounds: 5, goals: 3, minutes: 60 }, ...ap } });
  const render = () => [project({ nightHold: true, nightRun: true, usageCoverage: { measured: 1, partial: 1, unknown: 2 }, tokens: 1000 }, { sources: { outcome: { auto: true } } }),
    project({ budget: null, usageCoverage: { measured: 0, partial: 0, unknown: 0 } }), project({ stopped: { reason: 'r', hint: 'h' } }), project({ mode: 'step' })].map(renderAutopilotCard).join('\n');
  assertEnglish(render, /이어서 자동 진행/);
});

test('the Cloudflare Access card is English in every state', () => {
  const denials = Object.fromEntries(['exp', 'nbf', 'iat', 'aud', 'iss', 'signature', 'alg', 'kid', 'email', 'format', 'jwks', 'jwks-stale', 'off', 'odd'].map(k => [k, 1]));
  const ready = { state: 'ready', teamDomain: 'team.example.com', emails: ['a@example.com'], sessionSeconds: 86400, audSet: true, jwks: { ok: true, keys: 2, cachedAt: 0 }, denials };
  const render = () => [renderAccess(ready, { check: { ok: true, keys: 2 } }), renderAccess({ ...ready, state: 'off', jwks: { ok: false } }, { confirmOn: true, check: { ok: false }, error: 'x' }),
    renderAccess({ ...ready, state: 'off' }), renderAccess({ state: 'absent' }), renderAccess({ state: 'error', reason: 'x' }), renderAccess({ state: 'odd' })].join('\n');
  assertEnglish(render, /대상\(AUD\) 불일치/);
  assert.match(render(), /꺼져 있음 1 · odd 1/);
});

test('Access sign-in messages follow the screen language', async () => {
  const replies = [async () => { throw new Error('x'); }, async () => ({ ok: false, status: 401 }), async () => ({ ok: false, status: 500 })];
  assert.match((await accessLogin(replies[0])).message, /서버에 연결할 수 없습니다/);
  setLocale('en');
  try { for (const reply of replies) assert.deepEqual(koreanLeft((await accessLogin(reply)).message), []); } finally { setLocale('ko'); }
});

test('quiet item and stage names are Korean by default (the server uses them) and English on an English screen', () => {
  assert.deepEqual([QUIET_ITEM_LABEL.intakeplan, quietStageText('review', 2), quietStageText('lead'), quietStageText('weird')], ['계획 승인', '리뷰 2차', '총괄 안 작성', '처리 중']);
  assertEnglish(() => [...Object.values(QUIET_ITEM_LABEL), ...Object.keys(QUIET_STAGE_LABEL).map(stage => quietStageText(stage, 1)), quietStageText('weird')].join('\n'), /접수 질문/);
});

test('the messages used by the controllers exist in English', () => {
  setLocale('en');
  try { for (const key of Object.keys(en)) assert.deepEqual(koreanLeft(t(key, 1, 2, 3, 4)), [], key); } finally { setLocale('ko'); }
});
