import test from 'node:test';
import assert from 'node:assert/strict';
import { Store } from '../src/core/store.js';
import { Engine } from '../src/engine.js';
import { projectSummary } from '../src/web/state-summary.js';
import { HARD_STOPS, MAX_POLICY_ITEMS, MAX_POLICY_TEXT, defaultAutonomyPolicy, splitDecisions } from '../src/goals/autonomy-policy.js';

// 방해금지 v2 Q2-1: 프로젝트별 자율 정책(저장·기본값 분리·revision·방해금지 중 편집 거절·요약 노출 범위).
const DECISIONS = ['총괄이 정해도 되는 것: 구현 방식; 폴더 구조', '- 파일 이름은 알아서 정함', '반드시 물을 것: 배포와 데이터 삭제', '선택 질문의 답은 승인을 받고 진행', '기타 사항'].join('\n');
function world(t, { decisions = DECISIONS, confirm = true } = {}) {
  const store = new Store(), engine = new Engine(store, { now: () => 1_000_000 });
  t.after(async () => { await engine.shutdown(); store.close(); });
  const p = engine.startIntakeSetup({ requirement: '자율 정책 시험' });
  Object.assign(p.intake, { status: 'confirming', revision: 0, keyword: 'policy', folder: '/work/album', lead: { provider: 'codex', model: 'm', effort: 'high', sessionId: 'lead' },
    spec: { outcome: '결과', decisions }, firstGoals: [{ title: '목표', description: '설명' }], goalChoices: [] });
  store.put('projects', p);
  return { store, engine, id: p.id, confirm: () => engine.confirmIntakeNow(p.id, store.get('projects', p.id)), project: () => store.get('projects', p.id) };
}

test('decisions are split by deterministic line rules; anything ambiguous goes to must-ask', () => {
  const split = splitDecisions(DECISIONS);
  assert.deepEqual(split.leadMayDecide, ['구현 방식', '폴더 구조', '파일 이름은 알아서 정함']);
  assert.deepEqual(split.mustAsk, ['배포와 데이터 삭제', '선택 질문의 답은 승인을 받고 진행', '기타 사항'], 'a marker-less line and a mixed line are must-ask');
  assert.deepEqual(splitDecisions('묻지 않고 정해도 되는 범위: 폴더 구조\n승인 없이 알아서 정함').leadMayDecide, ['폴더 구조', '승인 없이 알아서 정함'], 'negated asks are not asks');
  assert.deepEqual(splitDecisions('총괄이 정해도 되는 것과 반드시 물을 것: 모호한 항목').mustAsk, ['모호한 항목'], 'both markers in the label is ambiguous');
  assert.deepEqual(splitDecisions(undefined), { leadMayDecide: [], mustAsk: [] });
  const many = splitDecisions(Array.from({ length: 40 }, (_, i) => `항목 ${i} 알아서 정함`).join('\n'));
  assert.equal(many.leadMayDecide.length, MAX_POLICY_ITEMS, 'capped');
  assert.equal(splitDecisions(`${'가'.repeat(MAX_POLICY_TEXT + 50)} 알아서 정함`).leadMayDecide.every(x => x.length <= MAX_POLICY_TEXT), true);
  assert.deepEqual(splitDecisions('알아서 정함\n알아서 정함').leadMayDecide, ['알아서 정함'], 'duplicates are folded');
});

test('confirming the intake creates revision 1 from the spec decisions, with the fixed defaults and no hard stops inside', async t => {
  const w = world(t);
  assert.equal(w.project().autonomyPolicy, undefined);
  await w.confirm();
  const policy = w.project().autonomyPolicy;
  assert.equal(policy.revision, 1);
  assert.deepEqual(policy.leadMayDecide, ['구현 방식', '폴더 구조', '파일 이름은 알아서 정함']);
  assert.equal(policy.mustAsk.includes('배포와 데이터 삭제'), true);
  assert.equal(policy.folder, '/work/album');
  assert.equal(policy.tools.writeInFolder, true, 'writing inside the work folder is allowed by default');
  assert.ok(policy.tools.safeCommands.length > 0 && policy.tools.testCommands.length > 0);
  assert.deepEqual([policy.reviewRounds, policy.sameFailureLimit], [2, 3]);
  assert.deepEqual(policy.network, { grantIds: [] });
  assert.equal(JSON.stringify(policy).includes(HARD_STOPS[1].text), false, 'the fixed hard-stop list is code, not policy');
  assert.equal(HARD_STOPS.length, 4);
  // a second confirmation after a user edit keeps the edited policy
  const edited = await w.engine.setAutonomyPolicy(w.id, { expectedRevision: 1, mustAsk: ['새 항목'] });
  assert.equal(edited.policy.revision, 2);
  const again = w.store.get('projects', w.id);again.intake.revision = 1;again.intake.status = 'confirming';w.store.put('projects', again);
  await w.confirm();
  assert.equal(w.project().autonomyPolicy.revision, 2, 'confirming again does not overwrite');
});

test('a project without a policy shows computed defaults at revision 0 and the first save makes revision 1', async t => {
  const w = world(t, { decisions: '알아서 정함' });
  const before = await w.engine.autonomyPolicyView(w.id);
  assert.equal(before.stored, false);assert.equal(before.policy.revision, 0);assert.equal(before.editable, true);assert.equal(before.hardStops.length, 4);
  assert.equal(w.project().autonomyPolicy, undefined, 'viewing creates nothing');
  const saved = await w.engine.setAutonomyPolicy(w.id, { expectedRevision: 0, leadMayDecide: ['구현 방식'] });
  assert.equal(saved.changed, true);assert.equal(saved.policy.revision, 1);
  assert.equal(w.project().autonomyPolicyHistory, undefined, 'there was no stored previous revision');
  assert.equal(w.store.where('meta', 'kind', 'decision-record').filter(x => x.decisionKind === 'autonomy_policy').length, 0);
  assert.equal((await w.engine.autonomyPolicyView(w.id)).stored, true);
});

test('saving needs the shown revision, bumps it, keeps the previous one in history and a secret-free reference in the ledger', async t => {
  const w = world(t);await w.confirm();
  await assert.rejects(w.engine.setAutonomyPolicy(w.id, { expectedRevision: 0, mustAsk: ['x'] }), error => error.status === 409 && /바뀌었습니다/.test(error.message));
  await assert.rejects(w.engine.setAutonomyPolicy(w.id, { mustAsk: ['x'] }), /정책 번호/);
  const second = await w.engine.setAutonomyPolicy(w.id, { expectedRevision: 1, mustAsk: ['결제 관련 일은 비공개 문장 ZZTOPSECRET'], tools: { writeInFolder: false } });
  assert.equal(second.policy.revision, 2);assert.equal(second.policy.tools.writeInFolder, false);assert.equal(second.policy.updatedAt, 1_000_000);
  await assert.rejects(w.engine.setAutonomyPolicy(w.id, { expectedRevision: 1, mustAsk: ['x'] }), error => error.status === 409, 'a stale editor cannot overwrite');
  await w.engine.setAutonomyPolicy(w.id, { expectedRevision: 2, mustAsk: ['다른 문장'] });
  const project = w.project();
  assert.deepEqual(project.autonomyPolicyHistory.map(h => h.revision), [1, 2]);
  assert.equal(project.autonomyPolicyHistory[1].mustAsk.includes('결제 관련 일은 비공개 문장 ZZTOPSECRET'), true, 'the previous revision is kept whole in the project');
  const records = w.store.where('meta', 'kind', 'decision-record').filter(x => x.decisionKind === 'autonomy_policy');
  assert.deepEqual(records.map(r => r.details.revision).sort(), [1, 2]);
  assert.equal(JSON.stringify(records).includes('ZZTOPSECRET'), false, 'the ledger holds only digests and counts');
  assert.match(records[0].details.digest, /^[0-9a-f]{16,}$/);
});

test('an edit that changes nothing does not create a revision; the same sentence on both sides is must-ask', async t => {
  const w = world(t);await w.confirm();
  const same = await w.engine.setAutonomyPolicy(w.id, { expectedRevision: 1, mustAsk: w.project().autonomyPolicy.mustAsk });
  assert.equal(same.changed, false);assert.equal(w.project().autonomyPolicy.revision, 1);assert.equal(w.project().autonomyPolicyHistory, undefined);
  const both = await w.engine.setAutonomyPolicy(w.id, { expectedRevision: 1, leadMayDecide: ['같은 문장', '자유 문장'], mustAsk: ['같은 문장'] });
  assert.deepEqual(both.policy.leadMayDecide, ['자유 문장']);assert.deepEqual(both.policy.mustAsk, ['같은 문장']);
});

test('input is validated: unknown keys, fixed counts, tool lists, sentence length and count, secrets', async t => {
  const w = world(t);await w.confirm();
  const bad = async (input, pattern) => assert.rejects(w.engine.setAutonomyPolicy(w.id, { expectedRevision: 1, ...input }), pattern, JSON.stringify(input).slice(0, 60));
  await bad({ folder: '/etc' }, /정책 항목/);
  await bad({ hardStops: [] }, /정책 항목/);
  await bad({ reviewRounds: 5 }, /리뷰 횟수/);
  await bad({ sameFailureLimit: 1 }, /같은 실패/);
  await bad({ tools: { safeCommands: ['rm'] } }, /알 수 없는 명령/);
  await bad({ tools: { allowAll: true } }, /도구 항목/);
  await bad({ tools: { writeInFolder: 'yes' } }, /도구 항목/);
  await bad({ tools: [] }, /도구 항목/);
  await bad({ mustAsk: 'one string' }, /목록/);
  await bad({ mustAsk: Array.from({ length: MAX_POLICY_ITEMS + 1 }, (_, i) => `항목 ${i}`) }, /목록/);
  await bad({ mustAsk: ['가'.repeat(MAX_POLICY_TEXT + 1)] }, /자로 적으세요/);
  await bad({ mustAsk: [''] }, /자로 적으세요/);
  await bad({ mustAsk: [42] }, /문장/);
  await assert.rejects(w.engine.setAutonomyPolicy(w.id, null), /요청 형식/);
  const masked = await w.engine.setAutonomyPolicy(w.id, { expectedRevision: 1, mustAsk: ['로그인은 password=hunter2 로 한다'] });
  assert.equal(JSON.stringify(masked.policy).includes('hunter2'), false, 'secrets are masked before storing');
  assert.deepEqual(masked.policy.tools.safeCommands, defaultAutonomyPolicy(w.engine, w.project()).tools.safeCommands, 'tool lists stay server-owned');
});

test('editing is refused with 409 while quiet mode is on, and the view says so', async t => {
  const w = world(t);await w.confirm();
  const project = w.project();project.quietMode = { enabled: true, policyRevision: 1, startedAt: 1, endedAt: null, state: 'running', idleReason: null, generation: 1 };w.store.put('projects', project);
  await assert.rejects(w.engine.setAutonomyPolicy(w.id, { expectedRevision: 1, mustAsk: ['x'] }), error => error.status === 409 && /방해금지 중/.test(error.message));
  const view = await w.engine.autonomyPolicyView(w.id);
  assert.equal(view.editable, false);assert.equal(view.quietOn, true);assert.equal(view.policy.revision, 1);
  project.quietMode = { enabled: false, policyRevision: 1, startedAt: 1, endedAt: 2, state: 'running', idleReason: null, generation: 2 };w.store.put('projects', project);
  assert.equal((await w.engine.setAutonomyPolicy(w.id, { expectedRevision: 1, mustAsk: ['x'] })).policy.revision, 2, 'off, edit, then on again');
});

test('the state summary carries only the revision and the item counts, never the policy sentences', async t => {
  const w = world(t);await w.confirm();
  await w.engine.setAutonomyPolicy(w.id, { expectedRevision: 1, leadMayDecide: ['ZZLEADSENTENCE'], mustAsk: ['ZZASKSENTENCE', 'ZZASKTWO'] });
  const project = w.project();
  const summary = projectSummary(project);
  assert.deepEqual(summary.autonomyPolicy, { revision: 2, leadMayDecide: 1, mustAsk: 2 });
  const text = JSON.stringify(summary);
  for (const sentence of ['ZZLEADSENTENCE', 'ZZASKSENTENCE', 'ZZASKTWO']) assert.equal(text.includes(sentence), false, sentence);
  assert.equal('autonomyPolicyHistory' in summary, false);
  assert.deepEqual(projectSummary({ id: 'x', name: 'n' }).autonomyPolicy, { revision: 0, leadMayDecide: 0, mustAsk: 0 });
});

test('deleting the project removes its policy history with it', async t => {
  const w = world(t);await w.confirm();
  await w.engine.setAutonomyPolicy(w.id, { expectedRevision: 1, mustAsk: ['a'] });
  await w.engine.deleteProject?.(w.id);
  assert.equal(w.store.get('projects', w.id), null);
});

test('Q2-6 E: safe and test command lists are edited by id inside the SAFE_ITEMS catalog; unknown ids, the wrong group and bad shapes are refused; a change makes a new revision', async t => {
  const w = world(t);await w.confirm();
  const before = w.project().autonomyPolicy.tools;
  assert.ok(before.safeCommands.includes('ls') && !before.safeCommands.includes('npm-test'));assert.ok(before.testCommands.includes('npm-test'));
  const view = await w.engine.autonomyPolicyView(w.id);
  assert.ok(view.toolCatalog.some(i => i.id === 'ls' && i.kind === 'safe') && view.toolCatalog.some(i => i.id === 'npm-test' && i.kind === 'test' && i.warn), 'the card gets the catalog with warnings');
  const saved = await w.engine.setAutonomyPolicy(w.id, { expectedRevision: 1, tools: { safeCommands: ['pwd', 'ls', 'ls'], testCommands: ['npm-run-check'] } });
  assert.equal(saved.policy.revision, 2);assert.deepEqual(saved.policy.tools.safeCommands, ['ls', 'pwd'], 'ordered by the catalog, deduplicated');assert.deepEqual(saved.policy.tools.testCommands, ['npm-run-check']);assert.equal(saved.policy.tools.writeInFolder, true);
  const bad = (tools, pattern) => assert.rejects(w.engine.setAutonomyPolicy(w.id, { expectedRevision: 2, tools }), error => error.status === 400 && pattern.test(error.message), JSON.stringify(tools));
  await bad({ safeCommands: ['rm-everything'] }, /알 수 없는 명령/);await bad({ safeCommands: ['npm-test'] }, /안전 명령 목록에 둘 수 없습니다/);await bad({ testCommands: ['ls'] }, /테스트 명령 목록에 둘 수 없습니다/);
  await bad({ safeCommands: 'ls' }, /형식/);await bad({ safeCommands: [1] }, /형식/);await bad({ extra: true }, /도구 항목/);
  const same = await w.engine.setAutonomyPolicy(w.id, { expectedRevision: 2, tools: { safeCommands: ['ls', 'pwd'] } });assert.equal(same.changed, false, 'the same lists are not a new revision');
  w.engine.setProjectQuietMode;const p = w.project();p.quietMode = { enabled: true, policyRevision: 2, startedAt: 1, endedAt: null, state: 'running', idleReason: null, generation: 1 };w.store.put('projects', p);
  await assert.rejects(w.engine.setAutonomyPolicy(w.id, { expectedRevision: 2, tools: { safeCommands: [] } }), error => error.status === 409);
});

test('Q2-6 F: 26 real-looking intake sentences split as expected; the agent checking or the user\'s wishes as a boundary do not force must-ask, while a user confirming or any ambiguity still does', () => {
  const lead = [
    '총괄이 확인하고 정해도 됨', '사용자가 원하는 방향 안에서 알아서', '구현 방식은 총괄이 정해도 됨', '파일 이름과 폴더 구조는 알아서 정함', '라이브러리 선택: 총괄이 판단해도 됨', '변수명·주석 스타일은 자유롭게',
    '테스트 구성은 총괄이 결정한다', '총괄이 확인한 뒤 우선순위를 정해도 됨', '묻지 않고 정해도 되는 범위: 폴더 구조', '승인 없이 알아서 정함', '에이전트가 확인하고 알아서 진행', '사용자가 정한 범위 안에서는 총괄에게 맡김'
  ];
  const ask = [
    '배포는 반드시 사용자에게 물어볼 것', '사용자 확인 후에만 데이터 삭제', '결제 관련은 사용자가 직접 정함', '외부 서비스 가입은 승인을 받고 진행', '일정 변경은 사람이 결정', '개인정보가 들어가면 확인 필요', '기타 사항',
    '총괄이 정해도 되는 것과 반드시 물을 것: 모호한 항목', '사용자가 확인해야 함', '비용이 드는 작업은 사용자 허락을 받는다', '범위 밖 변경은 사용자가 동의해야 함', '총괄이 확인하고 정해도 되지만 배포는 사용자에게 물어볼 것',
    '원본 데이터는 삭제하기 전에 확인', '알아서 하되 사용자 승인이 필요한 것은 물어볼 것'
  ];
  for (const line of lead) { const out = splitDecisions(line);assert.equal(out.mustAsk.length, 0, `lead-only: ${line}`);assert.equal(out.leadMayDecide.length >= 1, true, `lead: ${line}`); }
  for (const line of ask) { const out = splitDecisions(line);assert.equal(out.leadMayDecide.length, 0, `ask-only: ${line}`);assert.equal(out.mustAsk.length >= 1, true, `ask: ${line}`); }
  assert.equal(lead.length + ask.length, 26);
});

test('read folders: up to five existing directories outside the work folder are stored as real paths; missing, file, relative, too broad, inside or around the work folder are refused; a change is a new revision', async t => {
  const { mkdtemp, mkdir, writeFile, symlink, realpath } = await import('node:fs/promises');
  const os = await import('node:os'), path = await import('node:path');
  const w = world(t);await w.confirm();
  const root = await realpath(await mkdtemp(path.join(os.tmpdir(), 'rt-rf-'))), work = path.join(root, 'work'), ref = path.join(root, 'ref'), ref2 = path.join(root, 'ref2');
  for (const d of [work, ref, ref2, path.join(work, 'inner')]) await mkdir(d);
  await writeFile(path.join(root, 'file.txt'), 'x');await symlink(ref2, path.join(root, 'link'));
  const p = w.project();p.intake.folder = work;p.autonomyPolicy.folder = work;w.store.put('projects', p);
  const set = (readFolders, rev) => w.engine.setAutonomyPolicy(w.id, { expectedRevision: rev, readFolders });
  const bad = (readFolders, pattern, rev = 1) => assert.rejects(set(readFolders, rev), error => error.status === 400 && pattern.test(error.message), JSON.stringify(readFolders));
  await bad([path.join(root, 'nope')], /존재하는 폴더만/);await bad([path.join(root, 'file.txt')], /폴더가 아닙니다/);await bad(['relative/dir'], /절대 경로/);await bad([os.homedir()], /너무 넓은/);await bad(['/'], /너무 넓은/);await bad([path.join(os.homedir(), 'Library')], /너무 넓은/);await bad(['/Volumes'], /너무 넓은/);
  await bad([work], /작업 폴더와 같거나/);await bad([path.join(work, 'inner')], /작업 폴더와 같거나/);await bad([root], /작업 폴더와 같거나/);
  await bad(Array.from({ length: 6 }, (_, i) => ref + i), /5개 이하/);await bad('x', /5개 이하/);
  const ok = await set([ref, path.join(root, 'link'), ref], 1);
  assert.equal(ok.policy.revision, 2);assert.deepEqual(ok.policy.readFolders, [ref, ref2], 'symlink resolved to the real path, duplicates folded');
  assert.equal((await set([ref, ref2], 2)).changed, false);assert.equal((await set([], 2)).policy.revision, 3);
  assert.deepEqual((await w.engine.autonomyPolicyView(w.id)).policy.readFolders, []);
  const q = w.project();q.quietMode = { enabled: true, policyRevision: 3, startedAt: 1, endedAt: null, state: 'running', idleReason: null, generation: 1 };w.store.put('projects', q);
  await assert.rejects(set([ref], 3), error => error.status === 409);
});

test('regression: a policy made from the defaults can be saved as it is and edited (no "…은(는) 안전 명령 목록에 둘 수 없습니다"), and the lists are classified by one function', async t => {
  const { SAFE_ITEMS } = await import('../src/goals/safe-commands.js');
  const { kindOfItem, normalizeToolLists } = await import('../src/goals/autonomy-policy.js');
  const w = world(t);await w.confirm();
  const view = await w.engine.autonomyPolicyView(w.id), tools = view.policy.tools;
  for (const id of tools.safeCommands) assert.equal(kindOfItem(SAFE_ITEMS.find(i => i.id === id)), 'safe', `${id} is in the safe list`);
  for (const id of tools.testCommands) assert.equal(kindOfItem(SAFE_ITEMS.find(i => i.id === id)), 'test', `${id} is in the test list`);
  assert.ok(tools.testCommands.includes('node-version'), 'node --version is a check item, so it lives in the test list');assert.equal(tools.safeCommands.includes('node-version'), false);
  const saved = await w.engine.setAutonomyPolicy(w.id, { expectedRevision: view.policy.revision, tools: { writeInFolder: true, safeCommands: tools.safeCommands, testCommands: tools.testCommands } });
  assert.ok(saved.policy.revision >= 1 && saved.policy.tools.testCommands.includes('node-version'), 'the default lists, sent back unchanged, are accepted (no 400)');
  const edited = await w.engine.setAutonomyPolicy(w.id, { expectedRevision: saved.policy.revision, leadMayDecide: ['파일 이름'] });
  assert.equal(edited.policy.revision, saved.policy.revision + 1);
  assert.deepEqual(edited.policy.leadMayDecide, ['파일 이름']);
  assert.deepEqual(normalizeToolLists({ safeCommands: ['ls', 'node-version'], testCommands: ['npm-test', 'ls', 'bogus'] }), { safeCommands: ['ls'], testCommands: ['node-version', 'npm-test'] });
});

test('regression: a policy stored earlier with node --version in the safe list is shown with the right lists, can be saved (the move counts as a change and makes a new revision), and the stored lists are fixed', async t => {
  const w = world(t);await w.confirm();
  const first = await w.engine.autonomyPolicyView(w.id), saved = await w.engine.setAutonomyPolicy(w.id, { expectedRevision: first.policy.revision, mustAsk: ['x'] });
  const project = w.store.get('projects', w.id);      // 옛 데이터: 안전 목록에 node-version·npm-version이 섞여 있다
  project.autonomyPolicy.tools = { ...project.autonomyPolicy.tools, safeCommands: [...project.autonomyPolicy.tools.safeCommands, 'node-version', 'npm-version'], testCommands: project.autonomyPolicy.tools.testCommands.filter(id => id !== 'node-version') };
  w.store.put('projects', project);
  const view = await w.engine.autonomyPolicyView(w.id);
  assert.equal(view.policy.tools.safeCommands.includes('node-version'), false);assert.equal(view.policy.tools.testCommands.includes('node-version'), true);
  const next = await w.engine.setAutonomyPolicy(w.id, { expectedRevision: saved.policy.revision, tools: { writeInFolder: true, safeCommands: view.policy.tools.safeCommands, testCommands: view.policy.tools.testCommands } });
  assert.equal(next.policy.revision, saved.policy.revision + 1);assert.equal(next.changed !== false, true);
  assert.equal(w.store.get('projects', w.id).autonomyPolicy.tools.safeCommands.includes('node-version'), false, 'the stored list is clean');
});

// 결함 45: 총괄 제안이 한 문장에 두 묶음 표지를 섞어도 각각의 칸으로 나뉜다.
test('splitDecisions separates mixed section markers in one sentence into the two lists',()=>{
  const split=splitDecisions('총괄이 정해도 되는 것(파일 구조, 나누기 규칙, 표 형식, 기본 N, 오류 문구, 시험 구성) 반드시 물을 것(07:00 이후): 외부 패키지 설치, 공개 배포');
  assert.deepEqual(split.leadMayDecide,['파일 구조','나누기 규칙','표 형식','기본 N','오류 문구','시험 구성']);
  assert.deepEqual(split.mustAsk,['외부 패키지 설치','공개 배포']);
  const lines=splitDecisions('- 총괄이 정해도 되는 것: 폴더 구조; 이름 규칙\n- 반드시 물을 것: 삭제');
  assert.deepEqual(lines.leadMayDecide,['폴더 구조','이름 규칙']);assert.deepEqual(lines.mustAsk,['삭제']);
});

import { folderFromRequest } from '../src/goals/intake-setup.js';
import os from 'node:os';
test('folderFromRequest suggests the path written in the request (home or absolute), only when it or its parent exists',()=>{
  assert.equal(folderFromRequest(`단어 빈도 CLI를 ${os.homedir()}/rt-night-sandbox-test-new 에 만들어 줘`),`${os.homedir()}/rt-night-sandbox-test-new`);
  assert.equal(folderFromRequest('폴더는 ~/rt-night-sandbox-test-new 입니다'),`${os.homedir()}/rt-night-sandbox-test-new`);
  assert.equal(folderFromRequest('/nonexistent-zz/a/b 에서 작업'),null);
  assert.equal(folderFromRequest('경로 없음'),null);
});
