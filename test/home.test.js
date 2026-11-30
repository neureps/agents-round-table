import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { agentsSummary, defaultProject, devicesSummary, effectiveFilter, folderLabels, folderName, goalsSummary, isDecisionWait }
  from '../public/views/render-home.js';
import { needsRelease, openReservations, releaseWaits, renderReleaseCards } from '../public/views/render-releases.js';
import { renderDetect, quickAgentRequest } from '../public/views/render-agents.js';
import { canStart, defaultSelection, renderQuickOptions, renderRecent } from '../public/views/render-quick.js';
import { advanced, closedAdvanced, openAdvanced } from '../public/shared/format.js';
import { renderClient, renderHost } from '../public/views/render-devices.js';
import { renderRemoteOverview } from '../public/views/render-home-view.js';
import { projectViewSource } from './helpers/project-source.js';
import { t } from '../public/i18n/index.js';

const root = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'public');
const run = (id, status, extra = {}) => ({ id, status, projectId: 'p1', createdAt: 1, ...extra });

test('remote home summary is read-only, escapes names and distinguishes missing or stale snapshots', () => {
  assert.equal(renderRemoteOverview([]), '');
  const html = renderRemoteOverview([{id:'a',name:'<WSL>',snapshot:{projects:[{id:'same',runs:[]},{id:'next',runs:[{},{}]}]},receivedAt:1},
    {id:'b',name:'offline',snapshot:null,stale:true}]);
  assert.match(html, /&lt;WSL&gt;/); assert.match(html, /프로젝트 2 · 목표 2/);
  assert.match(html, /수신 대기/); assert.match(html, /아직 수신한 상태 없음/);
  assert.match(renderRemoteOverview([{name:'failed',lastError:'failed',snapshot:null}]), /연결 확인 필요/);
  assert.match(renderRemoteOverview([{name:'stale',stale:true,snapshot:{projects:[]}}]), /오래된 상태/);
  assert.doesNotMatch(html, /data-project=|<WSL>|data-new-goal/);
  assert.doesNotMatch(renderRemoteOverview([]), /offline/);
});

test('old global mode preference is ignored and the header has no mode toggle', async () => {
  const html = await readFile(path.join(root, 'index.html'), 'utf8');
  const app = await readFile(path.join(root, 'app.js'), 'utf8');
  const css = await readFile(path.join(root, 'style.css'), 'utf8');
  assert.doesNotMatch(html, /id="mode-toggle"|data-mode=/);
  assert.doesNotMatch(app, /roundtable-mode|ui\.mode\b|applyMode|readMode/);
  assert.doesNotMatch(css, /body\[data-mode=/);
  assert.match(html, /id="work-mode"/);
});

test('goal card counts active, decision-waiting and paused goals and says what to do next in two sentences', () => {
  const projects = [{ id: 'p1' }];
  const runs = [run('a', 'waiting_result'), run('b', 'awaiting_user'), run('c', 'paused'), run('d', 'completed'), run('e', 'limit_reached'),
    run('f', 'paused', { restartRecovery: { id: 'x' } }), run('g', 'ready', { waitingOn: { at: 1 } })];
  const summary = goalsSummary(runs, projects);
  assert.equal(summary.active, 1, 'only the running goal is in progress');
  assert.equal(summary.waiting, 4, 'user confirmation, limit, restart recovery and app permission wait for a decision');
  assert.equal(summary.paused, 1);
  assert.equal(summary.open.length, 6, 'completed goals leave the list, limit_reached stays');
  assert.equal(summary.line, '진행 중 1개, 결정 대기 4건, 일시정지 1개. 상단 종 버튼에서 결정을 먼저 확인하세요.');
  assert.equal(goalsSummary([run('a', 'waiting_result')], projects).line, '진행 중 1개, 결정 대기 0건. 새 목표를 더 시작할 수 있습니다.');
  assert.equal(goalsSummary([], projects).line, '진행 중 0개. 새 목표로 시작하세요.');
  assert.match(goalsSummary([], []).line, /프로젝트가 아직 없습니다\. 새 목표를 누르면 프로젝트 이름부터 정합니다\./);
  assert.equal(goalsSummary([], projects).button, '새 목표');
  assert.equal(isDecisionWait(run('x', 'completed')), false);
});

test('agent card separates connected from disconnected and asks for the next action', () => {
  const sessions = ['idle', 'working', 'prepared', 'disconnected', 'approval_required', 'unknown'].map(state => ({ state }));
  const summary = agentsSummary(sessions);
  assert.deepEqual([summary.live, summary.down], [3, 3]);
  assert.equal(summary.line, '연결 3, 끊김 3. 끊긴 에이전트를 확인하세요.');
  assert.equal(agentsSummary([{ state: 'idle' }]).line, '연결 1, 끊김 0. 에이전트를 더 추가할 수 있습니다.');
  assert.equal(agentsSummary([]).line, '에이전트가 없습니다. 에이전트를 추가하세요.');
  assert.equal(summary.button, '에이전트 추가');
});

test('device card shows this device only, participants, or a joined state, and offers the matching button', () => {
  assert.deepEqual([devicesSummary(null).button, devicesSummary(undefined).line], ['주관 기기 정하기', '이 기기만 사용 중. 다른 기기와 함께 쓰려면 주관 기기를 정하세요.']);
  const host = devicesSummary({ host: { devices: [{}, {}] }, client: { phase: 'idle' } });
  assert.equal(host.line, '참여 기기 2대. 기기 화면에서 상태를 확인하세요.');
  assert.equal(host.button, '기기 보기');
  const joined = devicesSummary({ host: { devices: [] }, client: { phase: 'joined' } });
  assert.equal(joined.line, '주관 기기에 참가 중입니다. 기기 화면에서 상태를 확인하세요.');
  assert.equal(devicesSummary({ host: { devices: [] }, client: { phase: 'idle' } }).participants, 0);
});

test('a new goal from home goes to the selected project, else the one with the newest goal, else asks for a project', () => {
  const projects = [{ id: 'old' }, { id: 'new' }, { id: 'empty' }];
  const runs = [{ projectId: 'old', createdAt: 5 }, { projectId: 'new', createdAt: 9 }];
  assert.equal(defaultProject(projects, runs, 'old'), 'old');
  assert.equal(defaultProject(projects, runs, null), 'new');
  assert.equal(defaultProject(projects, runs, 'unassigned'), 'new', 'unassigned goals have no project to add to');
  assert.equal(defaultProject(projects, runs, 'gone'), 'new', 'a stale selection is ignored');
  assert.equal(defaultProject([], runs, null), null);
});

test('a goal card shows only the last folder name and tolerates trailing separators, Windows paths and empty values', () => {
  assert.equal(folderName('/private/var/folders/qh/T/rt-smoke-x'), 'rt-smoke-x');
  assert.equal(folderName('/work/project/'), 'project');
  assert.equal(folderName('C:\\Users\\me\\proj'), 'proj');
  assert.equal(folderName('/'), '/');
  for (const empty of ['', null, undefined]) assert.equal(folderName(empty), '');
});

test('the advanced fold keeps what the user opened across re-renders and escapes its labels', () => {
  openAdvanced.clear();
  const closed = advanced('k1', '고급 <설정>', '<p>안</p>');
  assert.match(closed, /^<details class="advanced-fold " data-adv="k1"><summary>고급 &lt;설정&gt;<\/summary><p>안<\/p><\/details>$/);
  openAdvanced.add('k1');
  assert.match(advanced('k1', 's', 'b'), /data-adv="k1" open>/);
  assert.doesNotMatch(advanced('k2', 's', 'b'), / open>/);
  openAdvanced.clear();
  assert.match(advanced('k3', 's', 'b', '', true), /data-adv="k3" open>/, 'open by default');
  closedAdvanced.add('k3');
  assert.doesNotMatch(advanced('k3', 's', 'b', '', true), / open>/, 'but a fold the user closed stays closed');
  closedAdvanced.clear();
});

test('device panels fold the host setup form and the fingerprint input but keep every control id', () => {
  const host = renderHost({ prepared: false, open: false, requests: [], devices: [], hostNodeId: 'h' });
  assert.match(host, /<details class="advanced-fold " data-adv="host-setup"><summary>예약 서버 켜기 \(고급 설정\)<\/summary><form id="join-server-form"/);
  for (const id of ['join-server-host', 'join-server-cert', 'join-server-key']) assert.ok(host.includes(`id="${id}"`), id);
  const client = renderClient({ phase: 'idle', detected: [] });
  assert.match(client, /data-adv="join-fingerprint"><summary>TLS 지문 직접 입력 \(고급 설정\)<\/summary><label>주관 기기 TLS 지문<input id="join-fingerprint"/);
  assert.ok(client.includes('data-join-action="probe"'), 'the fingerprint check button stays outside the fold');
  assert.match(host.replace(/<details[\s\S]*?<\/details>/, ''), /<section/, 'the rest of the host panel is still shown');
});

// index.html의 태그 스택으로 각 id의 조상(details.advanced-fold 또는 data-tier="collab")을 구한다.
async function ancestors() {
  const html = await readFile(path.join(root, 'index.html'), 'utf8'), stack = [], found = new Map();
  const void_ = new Set(['meta', 'input', 'br', 'hr', 'link', 'img']);
  for (const [, close, name, attrs] of html.matchAll(/<(\/?)([a-z0-9]+)([^>]*)>/g)) {
    if (close) {
      const at = stack.map(x => x.name).lastIndexOf(name);
      if (at >= 0) stack.length = at;
      continue;
    }
    const id = /\sid="([^"]+)"/.exec(attrs)?.[1];
    if (id) found.set(id, stack.map(x => x.attrs).join(' '));
    if (!void_.has(name)) stack.push({ name, attrs });
  }
  return found;
}

test('advanced controls stay in their folds and role controls remain available', async () => {
  const found = await ancestors(), folded = id => /advanced-fold/.test(found.get(id) ?? ''), collab = id => /data-tier="collab"/.test(found.get(id) ?? '');
  const advancedIds = ['iterations', 'minutes', 'no-progress', 'auto-continue', 'nudge-enabled', 'nudge-mode', 'nudge-interval', 'nudge-max', 'nudge-expiry',
    'connect-provider', 'connect-cwd', 'diagnose-connection', 'create-tested-session', 'connect-auth', 'connect-mode', 'refresh-connections',
    'manual-connection', 'timetable-settings', 'setting-memory', 'setting-utilization', 'setting-late', 'setting-confirm', 'setting-asks', 'setting-gap',
    'program-exit', 'journal-current', 'new-journal', 'session-connection', 'peer-cert', 'peer-url', 'resource-enabled', 'save-resource-host'];
  const tabOnly = ['program-exit'];      // 고급 설정은 접힘이 아니라 탭이다: 프로그램 종료는 그 탭 안에 있다
  for (const id of advancedIds) {
    assert.ok(found.has(id), `${id} still exists`);
    assert.ok(tabOnly.includes(id) ? /id="view-settings"/.test(found.get(id)) : folded(id), `${id} is inside a fold or the advanced-settings tab`);
  }
  assert.ok(found.has('delegate-decisions') && !/data-adv="create-limits"/.test(found.get('delegate-decisions')),
    'delegation is a collaboration item, not part of the advanced limits fold');
  for (const id of ['resource-host-node', 'session-role', 'session-instructions'])
    assert.ok(found.has(id) && collab(id), `${id} is a collaboration control`);
  assert.ok(found.has('node-filter') && !collab('node-filter'), 'device filter remains visible in general mode');
  for (const id of ['quick-text', 'quick-options', 'quick-start', 'quick-command', 'new-project', 'new-session',
    'start-run', 'detect-list', 'refresh-detect'])      // 설치 감지 결과는 처음 쓰는 사람이 바로 봐야 한다
    assert.ok(found.has(id) && !folded(id), `${id} stays in the general path`);
  assert.ok(found.has('new-goal') && folded('new-goal'), 'new goal remains accessible inside work management');
  // 이전 목표 만들기 폼은 지우지 않고 고급 설정(상세 목표 만들기) 안으로 옮겼다.
  for (const id of ['work-mode', 'existing-session', 'goal', 'task-description', 'add-criterion', 'worker-session', 'reviewer-enabled']) {
    assert.ok(found.has(id), `${id} still exists`);
    assert.match(found.get(id), /data-adv="goal-detail"/, `${id} is inside the detailed goal fold`);
  }
});

const entry = (extra = {}) => ({ type: 'agent', id: 'r', mode: 'honor', phase: 'in_use', status: 'running', warnings: [], purpose: '학습', ...extra });
const timetable = (entries, readOnly = false) => ({ readOnly, hardware: [{ name: 'RTX 3080', entries }] });

test('reservations that need the user to confirm the return become decision cards with the existing release button', () => {
  const view = timetable([
    entry({ id: 'unconfirmed', phase: 'unconfirmed' }),
    entry({ id: 'overrun', warnings: [{ code: 'overrun' }] }),
    entry({ id: 'restart', status: 'uncertain' }),
    entry({ id: 'finishing', phase: 'finishing' }),
    entry({ id: 'plain' }),
    entry({ id: 'executor', mode: 'executor', phase: 'unconfirmed' }),
    { type: 'manual', id: 'block', phase: 'active', warnings: [{ code: 'overrun' }] }
  ]);
  const waits = releaseWaits(view);
  assert.deepEqual(waits.map(w => w.id), ['unconfirmed', 'overrun', 'restart'], 'only states the release API accepts, never the agent-confirmation step');
  assert.ok(waits.every(w => w.hardware === 'RTX 3080' && w.purpose === '학습' && w.reason.length > 10));
  const html = renderReleaseCards(waits);
  assert.equal([...html.matchAll(/data-reservation-action="release" data-id="([^"]+)">반납 확인</g)].map(m => m[1]).join(), 'unconfirmed,overrun,restart');
  assert.equal(openReservations(view), 7, 'every listed entry is an open reservation, manual blocks included');
  assert.deepEqual(releaseWaits(timetable([entry({ phase: 'unconfirmed' })], true)), [], 'a participant cannot release');
  assert.equal(needsRelease(entry({ phase: 'unconfirmed' }), true), false);
  assert.deepEqual(releaseWaits(null), []);
});

test('release waits count as decisions on the summary, and the timetable tab is gone (it opens from the home timetable instead)', async () => {
  const projects = [{ id: 'p1' }];
  assert.equal(goalsSummary([run('a', 'waiting_result')], projects, 2).line, '진행 중 1개, 결정 대기 2건. 상단 종 버튼에서 결정을 먼저 확인하세요.');
  assert.equal(goalsSummary([run('a', 'awaiting_user')], projects, 1).waiting, 2, 'goal decisions and release waits add up');
  assert.match(goalsSummary([], [], 1).line, /결정 대기 1건/, 'a pending return outranks "no project yet"');
  assert.equal(goalsSummary([run('a', 'awaiting_user')], projects, 1, 3).waiting, 3, 'the inbox count replaces the local estimate');
  assert.match(goalsSummary([run('a', 'ready')], projects, 0, 0).line, /결정 대기 0건/);
  const css = await readFile(path.join(root, 'style.css'), 'utf8');
  assert.doesNotMatch(css, /data-reservations="open"\] \.nav\[data-tier="collab"\]/, 'no timetable menu item to reveal any more');
  const html = await readFile(path.join(root, 'index.html'), 'utf8');
  assert.doesNotMatch(html, /<button class="nav"[^>]*data-view="timetable"/, 'the timetable has no tab');
});

test('the selected device filter is applied without a global mode', async () => {
  assert.equal(effectiveFilter('local'), 'local');
  assert.equal(effectiveFilter('peer-1'), 'peer-1');
  assert.equal(effectiveFilter(null), 'all');
  const source = await projectViewSource();
  assert.match(source, /effectiveFilter\(ui\.nodeFilter\)/);
});

test('goal cards disambiguate folders and retain the delegation action', async () => {
  const labels = folderLabels(['/work/a/app', '/work/b/app', '/work/c/tool', '/work/c/tool']);
  assert.deepEqual([labels.get('/work/a/app'), labels.get('/work/b/app'), labels.get('/work/c/tool')], ['…/a/app', '…/b/app', 'tool']);
  assert.equal(folderLabels(['/only']).get('/only'), 'only');
  const run = await readFile(path.join(root, 'views', 'run.js'), 'utf8');
  assert.doesNotMatch(run, /<div data-tier="collab"><hr><h3>결정 권한/, 'the decision-authority block is not hidden as a whole');
  assert.match(run, /<button data-tier="collab" data-delegation=/, 'only the delegation button is a collaboration control');
  assert.match(run, /t\('goals\.run\.delegated'\)/, 'the delegated state stays visible');
  assert.equal(t('goals.run.delegated'), '총괄에게 위임됨 · 이 목표 범위');
});

test('the home card says how many goals are testing their connection, and the goal shows the failure with a retry button', async () => {
  const projects = [{ id: 'p1' }];
  const line = goalsSummary([run('a', 'ready', { connectionCheck: 'running' }), run('b', 'waiting_result')], projects).line;
  assert.equal(line, '진행 중 2개, 결정 대기 0건, 연결 테스트 중 1개. 새 목표를 더 시작할 수 있습니다.');
  assert.doesNotMatch(goalsSummary([run('a', 'ready')], projects).line, /연결 테스트/);
  const source = await readFile(path.join(root, 'views', 'run.js'), 'utf8');
  assert.match(source, /<h3>\$\{t\('goals\.run\.retryTitle'\)\}<\/h3>/);
  assert.match(source, /uncertain'\)\?'':`<button class="primary" data-run-action="resume" data-run-id="\$\{esc\(r\.id\)\}">\$\{t\('goals\.run\.retry'\)\}<\/button>`/, 'no retry button after an uncertain result');
  assert.match(source, /t\('goals\.run\.testing'\)\}<\/span>/, 'the goal detail shows the running test');
  assert.deepEqual(['retryTitle', 'retry', 'testing'].map(id => t(`goals.run.${id}`)), ['연결 테스트 실패', '다시 시도', '연결 테스트 중']);
});

test('the review follow-ups: refresh does not wait for the timetable, and the wide timetable is never closed behind the user', async () => {
  const core = await readFile(path.join(root, 'core.js'), 'utf8'), timetable = await readFile(path.join(root, 'views', 'timetable.js'), 'utf8');
  assert.doesNotMatch(core, /await loadReleases\(\)/, 'the decision panel and home are drawn before the timetable answers');
  assert.match(core, /loadReleases\(\)\.then\(fresh=>/, 'return confirmations are added when the answer arrives');
  assert.match(timetable, /if\(seq!==releaseSeq\|\|auth!==authIdentity\(ui\)\)return false;/, 'an older answer never overwrites a newer one');
  assert.doesNotMatch(timetable, /currentView==='timetable'&&!ui\.openReservations/);
});

const detected = (extra = {}) => ({ provider: 'codex', label: 'Codex', command: 'codex', version: '1.0', path: '/bin/codex', state: 'ready', usable: true,
  line: '로그인됨, 바로 사용 가능.', action: { kind: 'use' }, notice: null, alternate: null, ...extra });

test('the available-agents list shows one line and one button per provider and offers commands as copy buttons', () => {
  assert.match(renderDetect(null), /확인하고 있습니다/);
  const ready = renderDetect([detected()]);
  assert.match(ready, /data-quick="codex">이 에이전트 사용<\/button>/);
  assert.match(ready, /title="\/bin\/codex"/, 'the real executable path is in the tooltip, not in the text');
  assert.match(ready, /codex · 1\.0/);
  const missing = renderDetect([detected({ state: 'not-installed', usable: false, path: null, version: null, line: '설치 안 됨. 설치 방법 보기.',
    action: { kind: 'install', command: 'npm install -g @openai/codex', url: 'https://example.test/install' } })]);
  assert.doesNotMatch(missing, /data-quick=/, 'an unavailable provider has no use button');
  assert.match(missing, /data-copy-command="npm install -g @openai\/codex">명령 복사/);
  assert.match(missing, /<a class="link-button" href="https:\/\/example\.test\/install" target="_blank" rel="noopener noreferrer">설치 방법 보기<\/a>/);
  const login = renderDetect([detected({ state: 'login-needed', usable: false, line: '로그인 필요.', action: { kind: 'login', command: 'codex login' } })]);
  assert.match(login, /<code class="detect-command">codex login<\/code><button data-copy-command="codex login">명령 복사/);
  const gemini = renderDetect([detected({ provider: 'gemini', notice: '공지 <b>', alternate: { label: 'Antigravity CLI', command: 'agy' } })]);
  assert.match(gemini, /공지 &lt;b&gt;/, 'the notice is escaped');
  assert.match(gemini, /Antigravity CLI\(agy\)가 설치돼 있습니다\. 이 앱은 아직 연결을 지원하지 않습니다\./);
});

test('chosen quick agent role is sent as selected', () => {
  assert.deepEqual(quickAgentRequest('codex','reviewer'), {provider:'codex',role:'reviewer'});
  assert.deepEqual(quickAgentRequest('claude','coordinator'), {provider:'claude',role:'coordinator'});
  assert.throws(() => quickAgentRequest('codex','other'), /역할/);
  const html = renderDetect([detected()], 'reviewer');
  assert.match(html, /data-tier="collab" role="group" aria-label="새 에이전트의 역할"/);
  const marked = [...html.matchAll(/data-quick-role="(\w+)" aria-pressed="(\w+)"/g)].map(m => `${m[1]}:${m[2]}`);
  assert.deepEqual(marked, ['actor:false', 'reviewer:true', 'coordinator:false']);
});

const providers = [
  { provider: 'codex', label: 'Codex', usable: true },
  { provider: 'claude', label: 'Claude Code', usable: false },
  { provider: 'gemini', label: 'Gemini CLI', usable: true }
];
const options = {
  folders: ['/w/a/app', '/w/b/app', '/w/tool'], minutes: [30, 60, 180], completions: ['confirm', 'command', 'both'],
  recentTexts: ['첫째\n둘째', '다른 문장']
};

test('quick-start options mark the selection, offer only usable providers, and disambiguate equal folder names', () => {
  const html = renderQuickOptions(options, providers, { folder: '/w/b/app', provider: 'gemini', completion: 'both', minutes: 180 });
  const pressed = [...html.matchAll(/data-(qs-\w+)="([^"]+)" aria-pressed="true"/g)].map(m => `${m[1]}=${m[2]}`);
  assert.deepEqual(pressed, ['qs-folder=/w/b/app', 'qs-provider=gemini', 'qs-completion=both', 'qs-minutes=180', 'qs-preset=solo']);
  assert.match(html, /…\/a\/app/);
  assert.match(html, /…\/b\/app/);
  assert.match(html, />tool</, 'a unique name stays short');
  assert.doesNotMatch(html, /data-qs-provider="claude"/, 'an unusable provider is not offered');
  assert.deepEqual([...html.matchAll(/data-qs-minutes="(\d+)"[^>]*>([^<]+)</g)].map(m => `${m[1]}:${m[2]}`), ['30:30분', '60:1시간', '180:3시간']);
  assert.match(html, /<details class="quick-group quick-roles"><summary>작업 방식 · 혼자<\/summary>/, 'role options are reachable in a closed fold');
  const none = renderQuickOptions({ ...options, folders: [] }, providers.map(p => ({ ...p, usable: false })), {});
  assert.match(none, /사용 가능한 에이전트가 없습니다/);
  assert.match(none, /data-view="sessions">에이전트 준비하기/);
  assert.match(none, /서버의 기본 폴더/);
});

test('the start button needs a sentence and a usable provider, and a test command when one is chosen', () => {
  const selection = { provider: 'codex', completion: 'confirm' };
  assert.equal(canStart('', selection, providers, ''), false);
  assert.equal(canStart('   ', selection, providers, ''), false);
  assert.equal(canStart('문장', selection, providers, ''), true);
  assert.equal(canStart('문장', { provider: 'claude', completion: 'confirm' }, providers, ''), false, 'an unusable provider cannot start');
  assert.equal(canStart('문장', { provider: null, completion: 'confirm' }, providers, ''), false);
  assert.equal(canStart('문장', { provider: 'codex', completion: 'command' }, providers, ' '), false);
  assert.equal(canStart('문장', { provider: 'codex', completion: 'both' }, providers, 'npm test'), true);
});

test('defaults are the newest folder, the most recent usable provider, user confirmation and one hour; recent sentences become buttons', () => {
  const sessions = [{ provider: 'claude', createdAt: 9 }, { provider: 'gemini', createdAt: 5 }, { provider: 'codex', createdAt: 1 }];
  assert.deepEqual(defaultSelection(options, providers, sessions),
    { folder: '/w/a/app', provider: 'gemini', completion: 'confirm', minutes: 60, preset: 'solo', reviewer: null, worker: null },
    'the newest provider is unusable, so the next most recent usable one is chosen');
  assert.equal(defaultSelection(options, providers, []).provider, 'codex', 'else the first usable provider');
  assert.deepEqual(defaultSelection({ folders: [] }, [], []),
    { folder: null, provider: null, completion: 'confirm', minutes: 60, preset: 'solo', reviewer: null, worker: null });
  const recent = renderRecent(options.recentTexts);
  const buttons = [...recent.matchAll(/data-qs-recent="(\d)"[^>]*>([^<]+)</g)].map(m => `${m[1]}:${m[2]}`);
  assert.deepEqual(buttons, ['0:첫째', '1:다른 문장'], 'a button shows the first line');
  assert.equal(renderRecent([]), '');
});

test('the quick start sits above the detailed form, which keeps its ids in an advanced fold', async () => {
  const html = await readFile(path.join(root, 'index.html'), 'utf8');
  assert.ok(html.indexOf('id="quick-goal"') < html.indexOf('id="goal-detail"') && html.indexOf('id="goal-detail"') < html.indexOf('id="goal-form"'));
  assert.doesNotMatch(html, /id="manual-detail" required/, 'the reason field is required only for a revision request (checked in the dialog script)');
  const project = await projectViewSource();
  const core = await readFile(path.join(root, 'core.js'), 'utf8');
  assert.match(core, /home:'common\.nav\.home',goals:'common\.nav\.projects'/, 'the breadcrumb says Home on the home tab');
  assert.doesNotMatch(project, /simple\?/, 'the project tab no longer doubles as the home');
});

test('quick-start: the local screen has a typed folder field with 찾기 (kept outside the list too); the public one has neither', () => {
  const selection = { folder: '/w/a/app', provider: 'gemini', completion: 'confirm', minutes: 60 };
  const local = renderQuickOptions(options, providers, selection);
  assert.match(local, /<input id="qs-folder-input"[^>]*value=""[^>]*>/, 'a folder from the list leaves the field empty');
  assert.match(local, /data-browse="#qs-folder-input">찾기<\/button>/);
  assert.equal((local.match(/id="qs-folder-input"/g) || []).length, 1);
  const typed = renderQuickOptions(options, providers, { ...selection, folder: '/w/new "x"' });
  assert.match(typed, /value="\/w\/new &quot;x&quot;"/, 'a typed folder is kept in the field and escaped');
  assert.equal([...typed.matchAll(/data-qs-folder="[^"]+" aria-pressed="true"/g)].length, 0, 'no chip is pressed for a typed folder');
  const none = renderQuickOptions({ ...options, folders: [] }, providers, { ...selection, folder: null });
  assert.match(none, /id="qs-folder-input"/, 'even with no recent folder a path can be typed');
  const shared = renderQuickOptions({ ...options, folders: ['f-1'], folderNames: { 'f-1': 'weave' } }, providers, { ...selection, folder: 'f-1' });
  assert.equal(shared.includes('qs-folder-input'), false, 'no typed path on the public address');
  assert.equal(shared.includes('찾기'), false);
});
