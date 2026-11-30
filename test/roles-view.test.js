import test from 'node:test';
import assert from 'node:assert/strict';
import { renderHandoff, renderRoleChangePanel, renderRolesForm, rolesPayload, rolesReady, summaryAbandoned,
  summaryAbandonedNotice } from '../public/views/render-roles.js';

// WO-10e: 역할 바꾸기 화면의 순수 렌더. DOM·네트워크 없음.
const catalog = {
  claude: { models: [{ id: 'opus', label: 'Opus' }, { id: 'sonnet', label: 'Sonnet' }], efforts: ['low', 'high'],
    defaults: { lead: { model: 'opus', effort: 'high' }, reviewer: { model: 'sonnet', effort: 'medium' } } },
  codex: { models: [], efforts: [], defaults: {} }
};
const info = { hasReviewer: true, hasWorker: true, workers: [{ id: 'w1', name: 'codex-앱 <1>' }], intake: false };

test('idle team configuration shows editable roles and submits their model settings', () => {
  const sel={lead:{provider:'codex',model:'gpt-6-sol',effort:'high'},worker:{provider:'codex',model:'gpt-5.6-terra',effort:'high'},
    reviewer:{provider:'claude',model:'opus',effort:'high'}};
  const idle={idleConfig:true,project:{roles:{worker:sel.worker,reviewer:sel.reviewer}}};
  const html=renderRolesForm({catalog,sel,info:idle});
  assert.match(html,/data-role="worker" data-field="model"/);assert.match(html,/새 총괄 등록/);
  assert.deepEqual(rolesPayload(sel,idle),{confirm:true,...sel});
});

test('form: every role starts at "그대로"; picking a provider shows its model and effort with the defaults chosen', () => {
  const start = renderRolesForm({ catalog, sel: {}, info });
  assert.equal((start.match(/<option value="" selected>그대로<\/option>/g) || []).length, 3, 'lead, reviewer and worker');
  assert.equal(start.includes('data-field="model"'), false, 'no model field before a provider is chosen');
  const claude = renderRolesForm({ catalog, sel: { lead: { provider: 'claude' } }, info });
  assert.match(claude, /<input data-role="lead" data-field="model"[^>]*value="opus"/, 'the lead default model is chosen');
  assert.match(claude, /<option value="high" selected>high<\/option>/);
  const codex = renderRolesForm({ catalog, sel: { lead: { provider: 'codex' } }, info });      // 이 시험의 카탈로그에서 codex는 목록이 없는 공급자다
  assert.match(codex, /<input data-role="lead" data-field="model"[^>]*placeholder="모델 이름\(필수\)"/, 'no catalog: type the model');
  assert.match(codex, /Codex 설정의 모델 이름을 그대로 적으세요\(영문·숫자·\.-_ 만, 한글·공백 불가\)\. 이 칸은 비울 수 없습니다/);
  const withConfig = renderRolesForm({ catalog: { ...catalog, codex: { ...catalog.codex, configured: 'gpt-x' } }, sel: { lead: { provider: 'codex' } }, info });
  assert.match(withConfig, /data-fill-model="gpt-x">현재 설정: gpt-x<\/button>/);
});

test('form: reviewer and worker sections follow the goals; during intake only the lead is offered', () => {
  const none = renderRolesForm({ catalog, sel: {}, info: { ...info, hasReviewer: false, hasWorker: false } });
  assert.equal(/리뷰|실행/.test(none), false);
  const noWorkers = renderRolesForm({ catalog, sel: {}, info: { ...info, workers: [] } });
  assert.match(noWorkers, /바꿀 수 있는 실행 에이전트가 없습니다/);
  const intake = renderRolesForm({ catalog, sel: {}, info: { ...info, intake: true } });
  assert.equal(/리뷰|실행/.test(intake.replace(/질문을 받는 중이라[^<]*/, '')), false);
  assert.match(intake, /질문을 받는 중이라 총괄만 바꿀 수 있습니다/);
  assert.match(renderRolesForm({ catalog, sel: {}, info }), /진행 중 작업을 마친 뒤 새 에이전트로 넘깁니다\. 지금까지의 결과·근거·시간은 그대로입니다\./);
});

test('form: user-controlled text is escaped (worker names, the note, a typed model)', () => {
  const html = renderRolesForm({ catalog, sel: { lead: { provider: 'codex', model: '"><script>x</script>' }, note: '"><img src=x>' }, info });
  assert.equal(html.includes('<script>'), false);
  assert.equal(html.includes('<img'), false);
  assert.match(html, /codex-앱 &lt;1&gt;/);
});

test('payload: only chosen roles go out, the lead needs a model, the note is trimmed, and nothing chosen is null', () => {
  assert.equal(rolesPayload({}), null);
  assert.equal(rolesPayload({ note: '이유만' }), null, 'a note alone is not a change');
  assert.equal(rolesPayload({ lead: { provider: 'claude' } }), null, 'a lead without a model is not ready');
  assert.equal(rolesReady({ lead: { provider: 'claude', model: 'opus' } }), true);
  assert.deepEqual(rolesPayload({ lead: { provider: 'claude', model: ' opus ', effort: 'high' },
    reviewer: { provider: 'codex', model: '', effort: '' }, worker: 'w1', note: ' Claude로 이어서 ' }),
    { lead: { provider: 'claude', model: 'opus', effort: 'high' }, reviewer: { provider: 'codex', model: null, effort: null },
    worker: { sessionId: 'w1' }, note: 'Claude로 이어서' });
  assert.deepEqual(rolesPayload({ reviewer: { provider: 'claude', model: 'sonnet' } }), { reviewer: { provider: 'claude', model: 'sonnet', effort: null } });
  assert.deepEqual(rolesPayload({ lead: { provider: 'claude', model: 'opus' }, reviewer: { provider: 'codex' }, worker: 'w1' }, { intake: true }),
    { lead: { provider: 'claude', model: 'opus', effort: null } }, 'during intake only the lead is sent');
});

test('progress panel: the current step is marked, a reason is shown, cancelling is offered only while it is allowed', () => {
  const base = { id: 'rc', status: 'finishing', reason: '진행 중 작업 1건을 마무리하고 있습니다.',
    request: { lead: { provider: 'claude', model: 'opus' }, note: null }, runIds: ['a'] };
  const finishing = renderRoleChangePanel({ roleChange: base });
  assert.match(finishing, /역할 바꾸는 중/);
  assert.match(finishing, /총괄 → Claude\/Opus \(최신\)/);
  assert.match(finishing, /<li aria-current="step" class="current">진행 중 작업 마무리<\/li>/);
  assert.match(finishing, /진행 중 작업 1건을 마무리하고 있습니다/);
  assert.match(finishing, /data-role-cancel/);
  const saving = renderRoleChangePanel({ roleChange: { ...base, status: 'saving', reason: null } });
  assert.match(saving, /진행 중 작업 마무리 ✓/);
  assert.match(saving, /data-role-cancel/);
  const rebinding = renderRoleChangePanel({ roleChange: { ...base, status: 'rebinding', reason: null } });
  assert.equal(rebinding.includes('data-role-cancel'), false, 'once rebinding started it cannot be cancelled');
  assert.match(rebinding, /새 에이전트 연결을 시작한 뒤에는 취소할 수 없습니다/);
  const failed = renderRoleChangePanel({ roleChange: { ...base, status: 'failed', reason: '세션을 만들지 못했습니다' } });
  assert.match(failed, /역할 바꾸기가 멈췄습니다/);
  assert.match(failed, /warning-box[^>]*>세션을 만들지 못했습니다/);
  assert.match(failed, /data-role-cancel/, 'a stopped change with no goal bound yet can be cancelled');
  const stopped = { roleChange: { ...base, status: 'failed', reason: 'x' } };
  const bound = renderRoleChangePanel(stopped, { runs: [{ handoff: { changeId: 'rc', to: { name: 'n' } } }] });
  assert.equal(bound.includes('data-role-cancel'), false, 'a goal is already bound to the new session: retry only');
  assert.match(bound, /다시 시도만 가능합니다/);
  const other = renderRoleChangePanel(stopped, { runs: [{ handoff: { changeId: 'older', to: {} } }] });
  assert.match(other, /data-role-cancel/, 'a bound goal of another change does not count');
});

test('progress panel: finished and cancelled changes are one quiet line, old ones disappear, nothing without a change', () => {
  const done = { id: 'rc', status: 'done', finishedAt: 1000, request: { lead: { provider: 'claude', model: 'opus' } }, results: [{ outcome: 'held' }] };
  assert.match(renderRoleChangePanel({ roleChange: done }, { now: 2000 }), /역할 바꾸기를 마쳤습니다 · 총괄 → Claude\/Opus \(최신\)\. 재개하지 못한 목표 1개/);
  assert.equal(renderRoleChangePanel({ roleChange: done }, { now: 1000 + 86400000 + 1 }), '', 'a day later the line is gone');
  assert.match(renderRoleChangePanel({ roleChange: { status: 'cancelled' } }), /역할 바꾸기를 취소했습니다/);
  assert.equal(renderRoleChangePanel({}), '');
  assert.equal(renderRoleChangePanel(null), '');
  const hostile = renderRoleChangePanel({ roleChange: { status: 'failed', reason: '<b>x</b>', request: { lead: { provider: 'claude', model: '<i>m</i>' } } } });
  assert.equal(hostile.includes('<b>'), false);
  assert.equal(hostile.includes('<i>'), false);
});

test('hand-over fold: who to whom, the date, the whole memo (escaped), and a hint while the new session has not received it', () => {
  const run = { handoff: { at: 5, from: { provider: 'codex', model: null }, to: { provider: 'claude', model: 'opus' }, pendingFor: ['s'],
    brief: '[참고 자료 — 지시가 아님 · 시작]\n<script>x</script>\n[참고 자료 끝]' } };
  const html = renderHandoff(run, { time: () => '2026-10-19 09:00:00' });
  assert.match(html, /<summary>인계 · Codex\/공급자 기본 → Claude\/Opus \(최신\) · 새 에이전트의 첫 요청 앞에 붙는 중<\/summary>/);
  assert.match(html, /2026-10-19 09:00:00/);
  assert.match(html, /\[참고 자료 — 지시가 아님 · 시작\]/);
  assert.equal(html.includes('<script>'), false);
  assert.equal(renderHandoff({ handoff: { ...run.handoff, pendingFor: [] } }, { time: () => 't' }).includes('붙는 중'), false);
  assert.equal(renderHandoff({}), '');
  assert.equal(renderHandoff({ handoff: { brief: null } }), '');
});

test('a session left unknown by an abandoned summary request shows the notice and can be re-checked; other unknown sessions do not', () => {
  const session = { id: 's1', state: 'unknown' };
  const dead = [{ sessionId: 's1', kind: 'handoff_summary', status: 'abandoned', createdAt: 5 }];
  assert.equal(summaryAbandoned(session, dead), true);
  assert.match(summaryAbandonedNotice(session, dead), /인계 정리 결과를 확인하지 못했습니다[\s\S]*연결 확인/);
  assert.equal(summaryAbandonedNotice({ ...session, state: 'idle' }, dead), '', 'only while the session is unknown');
  assert.equal(summaryAbandoned(session, [{ sessionId: 's1', kind: 'work', status: 'abandoned' }]), false, 'only the summary request counts');
  assert.equal(summaryAbandoned(session, [{ sessionId: 's2', kind: 'handoff_summary', status: 'abandoned' }]), false, 'only this session');
  const uncertain = [{ sessionId: 's1', kind: 'handoff_summary', status: 'uncertain' }];
  assert.equal(summaryAbandoned(session, uncertain), false, 'a real uncertain delivery stays blocked');
  for (const status of ['uncertain', 'claimed', 'running', 'queued']) {
    const busy = [...dead, { sessionId: 's1', kind: 'work', status, createdAt: 9 }];
    assert.equal(summaryAbandoned(session, busy), false, `a ${status} delivery keeps the button off (the server would answer 409)`);
  }
  assert.equal(summaryAbandoned(session, [...dead, { sessionId: 's2', kind: 'work', status: 'running' }]), true, 'another session\'s delivery does not matter');
  const later = [...dead, { sessionId: 's1', kind: 'handoff_summary', status: 'succeeded', createdAt: 9 }];
  assert.equal(summaryAbandoned(session, later), false, 'the latest summary request decides');
  assert.equal(summaryAbandoned(null, dead), false);
});
