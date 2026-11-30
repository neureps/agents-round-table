import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { PRESET_LABELS, canStart, defaultSelection, leadBlocked, renderQuickOptions, reviewerProviderDefault,
  roleChoice, quickRoles, quickPlanRequest, quickStartRequest } from '../public/views/render-quick.js';
import { PRESET_LABELS as SERVER_LABELS, reviewerProviderDefault as serverDefault } from '../src/goals/presets.js';

// WO-7b: 목표 시작 화면의 역할 프리셋(순수 함수). 실제 클릭·모바일 폭은 scripts/dev/presets-shots.mjs가 격리 fixture에서 확인한다.
const providers = [{ provider: 'codex', label: 'Codex', usable: true }, { provider: 'claude', label: 'Claude Code', usable: true },
  { provider: 'gemini', label: 'Gemini CLI', usable: false }];
const options = { folders: ['/w/app'], minutes: [30, 60, 180], completions: ['confirm', 'command', 'both'], recentTexts: [],
  presets: ['solo', 'review', 'lead'],
  workers: { '/w/app': [{ id: 'w1', name: 'app-one' }, { id: 'w2', name: 'app-two' }] } };
const base = { folder: '/w/app', provider: 'claude', completion: 'confirm', minutes: 60 };
const pressed = html => [...html.matchAll(/data-(qs-\w+)="([^"]+)" aria-pressed="true"/g)].map(m => `${m[1]}=${m[2]}`);

test('the client and the server agree on labels and on the default reviewer provider', () => {
  assert.deepEqual(PRESET_LABELS, SERVER_LABELS);
  const cases = [['claude', ['claude', 'codex', 'gemini'], ['claude', 'gemini', 'codex']], ['claude', ['claude', 'codex', 'gemini'], []],
    ['claude', ['claude'], ['claude']],
    ['codex', [], []], ['gemini', ['codex', 'claude'], ['claude']], ['codex', ['codex', 'claude'], ['codex']]];
  for (const [work, usable, recent] of cases) assert.equal(reviewerProviderDefault(work, usable, recent), serverDefault(work, usable, recent),
    JSON.stringify([work, usable, recent]));
});

test('the roles row shows three presets and only the rows the chosen preset needs', () => {
  const solo = renderQuickOptions(options, providers, { ...base, preset: 'solo' });
  assert.deepEqual([...solo.matchAll(/data-qs-preset="(\w+)"/g)].map(m => m[1]), ['solo', 'review', 'lead']);
  assert.deepEqual(pressed(solo).filter(x => x.startsWith('qs-preset')), ['qs-preset=solo']);
  assert.equal(/data-qs-reviewer|data-qs-worker/.test(solo), false, 'solo needs nobody else');
  const review = renderQuickOptions(options, providers, { ...base, preset: 'review' });
  assert.match(review, /<h3>리뷰<\/h3>/);
  assert.deepEqual(pressed(review).filter(x => x.startsWith('qs-reviewer')), ['qs-reviewer=claude'], 'the same provider as the working Claude by default');
  assert.equal(/data-qs-worker/.test(review), false);
  assert.equal(/data-qs-reviewer="gemini"/.test(review), false, 'an unusable provider is not offered as a reviewer');
  const lead = renderQuickOptions(options, providers, { ...base, preset: 'lead', worker: 'w2' });
  assert.deepEqual(pressed(lead).filter(x => x.startsWith('qs-worker')), ['qs-worker=w2']);
  assert.deepEqual([...lead.matchAll(/data-qs-worker="(\w+)"/g)].map(m => m[1]), ['w1', 'w2']);
  const guess = renderQuickOptions(options, providers, { ...base, preset: 'lead', worker: 'gone' });
  assert.deepEqual(pressed(guess).filter(x => x.startsWith('qs-worker')), ['qs-worker=w1'], 'a stale choice falls back to the first candidate');
  const none = renderQuickOptions({ ...options, workers: {} }, providers, { ...base, preset: 'lead' });
  assert.match(none, /시작할 때 이 폴더에 파일을 고칠 수 있는 새 에이전트를 자동으로 만듭니다/);
  assert.equal(/data-qs-worker/.test(none), false);
});

test('the start button validates the selected roles', () => {
  const lead = { ...base, preset: 'lead' };
  assert.equal(canStart('문장', lead, providers, '', options, true), true);
  assert.equal(canStart('문장', lead, providers, '', { ...options, workers: {} }, true), true, 'lead without an executor candidate: one is made at the start');
  assert.equal(canStart('문장', { ...base, preset: 'review' }, providers.map(p => ({ ...p, usable: p.provider === 'claude' })).filter(p => p.usable), '',
    options, true), true,
    'the same provider can review in a separate session when it is the only one');
  assert.equal(canStart('문장', { ...base, preset: 'review' },
    [{ provider: 'claude', label: 'Claude', usable: true }].map(p => ({ ...p, usable: false })), '', options, true), false);
  assert.equal(canStart('문장', { ...base, preset: 'solo' }, providers, '', options, true), true);
  assert.equal(canStart('문장', { ...base, completion: 'command', preset: 'review' }, providers, '', options, true), false,
    'the test command rule still applies');
});

test('the role choice uses what the user pressed when it is still valid, otherwise the defaults', () => {
  assert.deepEqual(roleChoice(options, providers, { ...base, reviewer: 'claude', worker: 'w2' }),
    { reviewer: 'claude', worker: 'w2', workers: options.workers['/w/app'] });
  assert.deepEqual(roleChoice(options, providers, { ...base, reviewer: 'gemini', worker: 'zzz' }, ['codex']),
    { reviewer: 'claude', worker: 'w1', workers: options.workers['/w/app'] });
  assert.equal(defaultSelection(options, providers, []).preset, 'solo');
});

test('preview and actual request preserve explicit roles and fixed project teams', () => {
  const solo = {...base, preset:'solo'}, team = {...base, preset:'lead', reviewer:'codex', worker:'w2'};
  const soloRoles = quickRoles(options,providers,solo), teamRoles = quickRoles(options,providers,team);
  assert.deepEqual(soloRoles,{preset:'solo'});
  assert.deepEqual(teamRoles,{preset:'lead',reviewerProvider:'codex',workerIds:['w2']});
  const projectId='project', picked={picked:{reviewer:true}};
  const plan=quickPlanRequest({projectId,selection:team,roles:teamRoles,picked});
  const request=quickStartRequest({requestId:'request',text:'goal',projectId,selection:team,roles:teamRoles,picked});
  for(const key of ['preset','reviewerProvider','workerIds','provider','folder','projectId','picked']) assert.deepEqual(plan[key],request[key],key);
  assert.equal(quickStartRequest({requestId:'r',text:'goal',selection:solo,roles:soloRoles}).preset,undefined);
  assert.deepEqual(quickPlanRequest({projectId,projectRoles:{preset:'lead'},selection:team,roles:teamRoles}),{projectId,useProjectRoles:true});
  const fixed=quickStartRequest({requestId:'r',text:'goal',projectId,projectRoles:{preset:'lead'},selection:team,roles:teamRoles});
  assert.equal(fixed.useProjectRoles,true);assert.equal(fixed.preset,undefined);assert.equal(fixed.provider,undefined);
});

test('an agent that cannot lead gets a warning and cannot start the lead preset; nothing is blocked if the server did not say', () => {
  const blocked = { ...options, canLead: { '/w/app': { codex: true, claude: false } } };
  const lead = { ...base, preset: 'lead' };
  assert.equal(leadBlocked(blocked, lead), true);
  assert.equal(leadBlocked(blocked, { ...lead, provider: 'codex' }), false);
  assert.equal(leadBlocked(options, lead), false, 'no information: not blocked (the server checks again)');
  assert.match(renderQuickOptions(blocked, providers, lead), /이 에이전트는 총괄을 맡을 수 없습니다\. 다른 에이전트를 고르세요\./);
  assert.equal(/총괄을 맡을 수 없습니다/.test(renderQuickOptions(blocked, providers, { ...lead, provider: 'codex' })), false);
  assert.equal(/총괄을 맡을 수 없습니다/.test(renderQuickOptions(blocked, providers, { ...lead, preset: 'review' })), false, 'only the lead preset needs a lead');
  assert.equal(canStart('문장', lead, providers, '', blocked, true), false);
  assert.equal(canStart('문장', { ...lead, provider: 'codex' }, providers, '', blocked, true), true);
  assert.equal(canStart('문장', { ...lead, preset: 'review' }, providers, '', blocked, true), true);
  assert.equal(canStart('문장', lead, providers, '', blocked), false, 'selected preset is always validated');
});

test('the lead warning tells what to do: another agent if one can lead, else the review preset or connecting one (7c follow-up c)', () => {
  const lead = { ...base, preset: 'lead' };
  const two = { ...options, canLead: { '/w/app': { codex: true, claude: false } } };
  assert.match(renderQuickOptions(two, providers, lead), /총괄을 맡을 수 없습니다\. 다른 에이전트를 고르세요\./);
  const only = renderQuickOptions({ ...two, canLead: { '/w/app': { codex: false, claude: false } } }, providers, lead);
  assert.match(only, /총괄을 맡을 수 없습니다\. 실행 \+ 리뷰 프리셋을 쓰거나 에이전트 화면에서 다른 에이전트를 연결하세요\./);
  assert.equal(/다른 에이전트를 고르세요/.test(only), false);
  const single = renderQuickOptions(two, [{ provider: 'claude', label: 'Claude Code', usable: true }], lead);
  assert.match(single, /실행 \+ 리뷰 프리셋을 쓰거나/, 'no other usable provider at all');
});

test('a result note of the last attempt is cleared when an input changes (7c follow-up d)', async () => {
  const quick = await readFile(new URL('../public/views/quick.js', import.meta.url), 'utf8');
  assert.match(quick, /q\.sent = null;\s*\$\('#quick-status'\)\.textContent = '';/);
});

test('the spec card lists what the button creates, escapes values, offers the command candidate unticked, and nothing without defaults', async () => {
  const { applySpecDefaults, renderSpecGoal } = await import('../public/views/render-quick.js');
  const defaults = { title: '업로드 <b>오류</b> 수정', preset: 'review', minutes: 180, completion: 'confirm', commandCandidate: 'npm test', done: '`npm test` 통과' };
  const html = renderSpecGoal(defaults);
  assert.match(html, /<dt>할 것<\/dt><dd>업로드 &lt;b&gt;오류&lt;\/b&gt; 수정<\/dd>/);
  assert.match(html, /<dt>작업 방식<\/dt><dd>실행 \+ 리뷰<\/dd>/);
  assert.match(html, /<dt>시간 상한<\/dt><dd>3시간<\/dd>/);
  assert.match(html, /<dt>완료 조건<\/dt><dd>사용자 확인\(사양의 문장을 목표 본문에 넣습니다\)<\/dd>/);
  assert.match(html, /<input type="checkbox" data-spec-command> 이 명령을 테스트 명령으로도 쓰기: <code>npm test<\/code>/);
  assert.equal(html.includes('data-spec-command checked'), false, 'never ticked by default');
  assert.match(html, /검증 명령은 서버가 작업 폴더에서 직접 실행하며, 폴더 안의 파일\(package\.json·설정 등\)이 실행 내용을 정할 수 있습니다/);
  assert.match(html, /data-spec-goal>사양대로 첫 목표 만들기<\/button>/);
  assert.match(html, /모델을 부르지 않고/);
  const plain = renderSpecGoal({ ...defaults, commandCandidate: null, done: '' });
  assert.equal(plain.includes('data-spec-command'), false, 'no candidate, no box');
  assert.match(plain, /<dd>사용자 확인<\/dd>/);
  assert.equal(renderSpecGoal(null), '');
  assert.equal(renderSpecGoal({ ...defaults, title: '가'.repeat(300) }).includes('가'.repeat(141)), false, 'a long task is cut');
  assert.equal(renderSpecGoal({ ...defaults, commandCandidate: '<img src=x>' }).includes('<img'), false, 'the candidate is escaped');
  const merged = applySpecDefaults({ folder: 'f', preset: 'solo', minutes: 60, completion: 'confirm', provider: 'claude' }, defaults);
  assert.deepEqual([merged.preset, merged.minutes, merged.completion, merged.folder, merged.provider], ['solo', 180, 'confirm', 'f', 'claude']);
  assert.equal(applySpecDefaults({ preset: 'lead' }, defaults).preset, 'lead', 'an explicit choice remains selected');
  assert.deepEqual(applySpecDefaults({ preset: 'solo' }, null), { preset: 'solo' });
});
