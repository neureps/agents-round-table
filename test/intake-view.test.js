import test from 'node:test';
import assert from 'node:assert/strict';
import { renderIntakeCard, renderSetupForm, setupModelFields, setupReady } from '../public/views/render-intake.js';
import { modelCatalog } from '../src/agents/models.js';

// WO-10c·10f: 홈 입구 setup 카드(총괄·폴더 고르기)와 프로젝트 화면의 요구사항·사양 카드(순수 함수).
test('the setup card chooses nothing for the user: no default provider, model or effort, and it cannot start until all are filled', () => {
  const catalog = modelCatalog();
  assert.match(setupModelFields(catalog, ''), /먼저 총괄 에이전트를 고르세요/);
  const claude = setupModelFields(catalog, 'claude');
  assert.match(claude, /<input type="hidden" data-setup-field="model"[^>]*value=""/, 'the model starts empty');
  assert.equal(/selected/.test(claude), false, 'nothing is preselected, not even the role default');
  assert.match(claude, /<option value="">공급자 기본<\/option>/);
  const codex = setupModelFields(catalog, 'codex');
  assert.match(codex, /&quot;id&quot;:&quot;gpt-6\.1-sol&quot;/, 'Codex has the confirmed list');
  const gemini = setupModelFields(catalog, 'gemini');
  assert.match(gemini, /<input data-setup-field="model"/);
  assert.match(gemini, /Gemini 설정의 모델 이름을 그대로 적으세요/);
  assert.equal(setupReady({ provider: 'claude', model: 'opus', folder: '/w' }), true);
  for (const missing of [{ model: 'opus', folder: '/w' }, { provider: 'claude', folder: '/w' }, { provider: 'claude', model: '  ', folder: '/w' },
    { provider: 'claude', model: 'opus', folder: ' ' }, { provider: 'nope', model: 'x', folder: '/w' }, undefined]) {
    assert.equal(setupReady(missing), false, JSON.stringify(missing));
  }
});

test('the setup form: local shows recent folders as chips plus a typed field and a browse button; public shows names only and no path field', () => {
  const item = { id: 'intake:p1:setup', projectId: 'p1', setup: { local: true, folders: ['/work/a', '/work/b'], names: { '/work/a': 'a', '/work/b': 'b' } } };
  const local = renderSetupForm(item, modelCatalog());
  assert.match(local, /data-setup-folder="\/work\/a"[^>]*title="\/work\/a">a<\/button>/);
  assert.match(local, /<input id="setup-folder-p1" data-setup-field="folder"[^>]*>/);
  assert.match(local, /data-browse="#setup-folder-p1">찾기<\/button>/);
  assert.match(local, /data-setup-start="intake:p1:setup" disabled>총괄을 선택하세요<\/button>/);
  assert.equal(/selected/.test(local.replace(/<select data-setup-field="mode".*?<\/select>/s, '')), false, 'only the progress mode is preselected');
  const open = { ...item, setup: { local: false, folders: ['f-1111111111111111'], names: { 'f-1111111111111111': 'weave' } } };
  const shared = renderSetupForm(open, modelCatalog());
  assert.match(shared, /data-setup-folder="f-1111111111111111" aria-pressed="false">weave<\/button>/);
  assert.equal(shared.includes('title='), false, 'no path tooltip');
  assert.equal(shared.includes('찾기'), false, 'no browse on the public address');
  assert.match(shared, /<input type="hidden" data-setup-field="folder"/);
  const hostile = renderSetupForm({ ...item, id: '"><b>', projectId: '"><i>', setup: { local: true, folders: ['<s>'], names: { '<s>': '<u>' } } }, {});
  assert.equal(/<b>|<i>|<s>|<u>/.test(hostile), false, 'escaped');
});

test('a project that is only a sentence shows its state and a way to the decision box, without a lead', () => {
  const html = renderIntakeCard({ id: 'p1', name: '분류', intake: { status: 'setup', round: 0, requirement: '분류 모델을 개선하자', lead: null, spec: {}, sources: {},
    questions: [], firstGoals: [], goalChoices: [] } }, { decisionCount: 1 });
  assert.match(html, /총괄과 작업 폴더를 고르는 중 · 회차 0/);
  assert.equal(html.includes('총괄 ') && /총괄 [a-z]+\//.test(html), false);
  assert.match(html, /data-open-intake="[^"]+">세부사항 협의하기 \(1\)/);
});

test('the intake card shows status, spec values with their source, first goals and a link to the decision box; it escapes text', () => {
  const project = { id: 'p1', name: 'album', intake: {
    status: 'waiting', round: 1, requirement: '<b>업로드</b> 오류', lead: { provider: 'claude', model: 'opus' },
    spec: { constraints: '서버 코드 금지', workMode: '실행 + 리뷰' }, sources: { constraints: { kind: 'quote' }, workMode: { kind: 'answer' } },
    questions: [{ status: 'open' }, { status: 'later' }], firstGoals: [{ title: '재현' }], goalChoices: [{ index: 0, status: 'proposed' }] } };
  const html = renderIntakeCard(project, { decisionCount: 2 });
  assert.match(html, /질문에 답할 차례 · 회차 1 · 남은 질문 1 · 미결 1 · 총괄 claude\/opus/);
  assert.match(html, /<th scope="row">제약<\/th><td>서버 코드 금지<\/td><td class="hint">요구사항 인용<\/td>/);
  assert.match(html, /<th scope="row">작업 방식<\/th><td>실행 \+ 리뷰<\/td><td class="hint">내 답<\/td>/);
  assert.match(html, /<th scope="row">결과<\/th><td>—<\/td><td class="hint">미결<\/td>/);
  assert.match(html, /data-open-intake="[^"]+">세부사항 협의하기 \(2\)/);
  assert.match(html, /&lt;b&gt;업로드&lt;\/b&gt;/);
  assert.match(html, /재현 <span class="pill">승인 대기<\/span>/);
  const confirmed = renderIntakeCard({ ...project, intake: { ...project.intake, status: 'confirmed', goalChoices: [{ index: 0, status: 'created' }],
    files: { spec: 'spec.json', document: '2026-10-19-album.md' } } });
  assert.ok(!/data-open-intake/.test(confirmed), 'nothing to answer once the goals are decided');
  assert.match(confirmed, /사양 문서: <code>2026-10-19-album.md<\/code>/);
  assert.equal(renderIntakeCard({ id: 'p2', name: 'plain' }), '', 'projects without an intake show nothing');
  const failed = renderIntakeCard({ ...project, intake: { ...project.intake, status: 'failed', error: '형식 오류' } });
  assert.match(failed, /warning-box" role="status">형식 오류/);
});
