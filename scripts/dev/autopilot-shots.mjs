// 자동 진행 화면 증빙(WO-14): 설정 카드의 진행 방식 칸, 프로젝트 화면의 자동 진행 카드(진행 중·멈춤·단계마다 확인·자동 채움 알림·예산 칸), 결정함의 「계속할까요」와 「아침에 이어서」를
// 390/360/1280으로 캡처하고 가로 넘침·터치 대상 44px를 확인한다. 상태는 저장소에 직접 적는다(모델 호출·네트워크 없음).
// 사용법: node scripts/dev/autopilot-shots.mjs [저장소 폴더=.] [출력 폴더=./autopilot-shots]   실패가 있으면 종료 코드 1.
import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { openFixture, sleep } from './ui-fixture.mjs';

const repo = path.resolve(process.argv[2] || '.'), out = path.resolve(process.argv[3] || 'autopilot-shots');
await mkdir(out, { recursive: true });
const failures = [];
const expect = (name, ok, detail = '') => {
  console.log(`${ok ? 'ok  ' : 'FAIL'} ${name}${ok || !detail ? '' : ` — ${detail}`}`);
  if (!ok) failures.push(name);
};
const sizes = [['desktop-1280', { width: 1280, height: 800 }], ['mobile-390', { width: 390, height: 844, mobile: true }], ['mobile-360',
  { width: 360, height: 780, mobile: true }]];
for (const [label, size] of sizes) {
  console.log(`\n== ${label}`);
  const fx = await openFixture({ repo, ...size });
  const { evaluate, send, engine } = fx;
  try {
    const mobile = Boolean(size.mobile);
    const shot = async name => {
      await evaluate(`document.getElementById('toast').hidden = true`);
      const { result } = await send('Page.captureScreenshot', { format: 'png', captureBeyondViewport: true });
      const file = path.join(out, `${name}-${label}.png`);
      await writeFile(file, Buffer.from(result.data, 'base64'));
      console.log(`     ${file}`);
    };
    const probe = selector => evaluate(`(() => { const root = document.querySelector(${JSON.stringify(selector)}) || document.body;
      const small = [...root.querySelectorAll('button')].filter(b => ${mobile} && b.checkVisibility()
        && b.getBoundingClientRect().height < 43).map(b => b.textContent.trim());
      return { text: root.innerText, overflow: document.documentElement.scrollWidth > innerWidth || root.scrollWidth > root.clientWidth + 1, small }; })()`);
    const reload = async hash => {
      await send('Page.navigate', { url: fx.link });
      await sleep(2500);
      if (hash) await evaluate(`location.hash = ${JSON.stringify(hash)}`);
      await sleep(1800);
    };
    const openProject = async projectId => {      // 목록에서 프로젝트를 눌러 프로젝트 화면을 연다
      await reload();
      await evaluate(`document.querySelector('[data-project="${projectId}"]')?.click()`);
      await sleep(1500);
    };
    // 1) 설정 카드의 진행 방식 칸
    const fresh = engine.startIntakeSetup({ requirement: '사진 앨범 앱의 업로드 오류를 고쳐 주세요.' });
    await reload(`#project/${fresh.id}/intake`);
    let s = await probe('[data-setup]');
    const mode = await evaluate(`document.querySelector('[data-setup-field="mode"]')?.value ?? null`);
    expect(`the setup card has the progress mode, auto by default ${label}`, mode === 'auto' && /진행 방식/.test(s.text) && /단계마다 확인/.test(s.text), String(mode));
    expect(`setup card: no overflow, touch targets ${label}`, !s.overflow && !s.small.length, JSON.stringify([s.overflow, s.small]));
    await shot('1-setup-mode');
    // 2) 프로젝트 화면의 자동 진행 카드: 진행 중
    const project = engine.startIntakeSetup({ requirement: '아이 사진을 정리하는 앨범 앱의 업로드 오류를 고쳐 주세요.' });
    const put = change => {
      const saved = engine.store.get('projects', project.id);
      change(saved);
      engine.store.put('projects', saved);
    };
    put(saved => {
      Object.assign(saved.intake, { status: 'confirmed', folder: '/tmp/album', lead: { provider: 'claude', model: 'opus', sessionId: 'none' }, firstGoals: [],
        goalChoices: [],
        spec: { scope_in: '업로드 오류 수정' }, sources: { scope_in: { kind: 'answer', questionId: 'q', auto: true } } });
      saved.roles = { preset: 'solo' };
      saved.autopilot = { mode: 'auto', steps: 7, calls: 4, tokens: 123456, started: 2, failures: 0, log: [], stopped: null, stage: '목표 실행 중: 업로드 오류 수정',
        next: '결과를 확인하고 승인하세요', budget: { rounds: 5, goals: 3, minutes: 360 }, budgetBase: { goals: 0, rounds: 1, at: Date.now() } };
    });
    await openProject(project.id);
    s = await probe('.autopilot-card');
    expect(`the running card shows the stage, the next intervention point, stop, the budget and the confirmed notice ${label}`,
      /목표 실행 중/.test(s.text) && /다음 개입 지점: 결과를 확인하고 승인하세요/.test(s.text) && /멈추기/.test(s.text) && /예산: 자동 질문 회차 0\/5회/.test(s.text)
      && /확정됨 — 자동이 채운 값이 있습니다/.test(s.text) && /모델 호출 4회/.test(s.text), s.text.slice(0, 300));
    expect(`running card: no overflow, touch targets ${label}`, !s.overflow && !s.small.length, JSON.stringify([s.overflow, s.small]));
    await shot('2-running');
    await evaluate(`document.querySelector('.autopilot-card details').open = true`);
    await sleep(300);
    s = await probe('.autopilot-card');
    expect(`the budget form opens without overflow ${label}`, /상한 끄기/.test(s.text) && !s.overflow && !s.small.length, JSON.stringify([s.overflow, s.small]));
    await shot('3-budget-form');
    // 3) 멈춤 + 결정함의 「계속할까요」
    put(saved => { saved.autopilot.stopped = { at: Date.now(), reason: '예산(자동 목표 3개)에 도달했습니다.', hint: '결정함의 「계속할까요」에 답하면 이어 갑니다.', budget: true }; });
    await openProject(project.id);
    s = await probe('.autopilot-card');
    expect(`the stopped card says why and offers to resume ${label}`, /예산\(자동 목표 3개\)에 도달/.test(s.text) && /이어서 자동 진행/.test(s.text), s.text.slice(0, 200));
    expect(`stopped card: no overflow, touch targets ${label}`, !s.overflow && !s.small.length, JSON.stringify([s.overflow, s.small]));
    await shot('4-stopped');
    await evaluate(`document.getElementById('decision-bell')?.click()`);
    await sleep(1200);
    s = await probe('#decision-sheet');
    expect(`the decision box asks "continue?" with two answers ${label}`, /계속하기/.test(s.text) && /여기서 멈추기/.test(s.text), s.text.slice(0, 260));
    expect(`decision sheet: no overflow ${label}`, !s.overflow, JSON.stringify([s.overflow]));
    await shot('5-continue-question');
    // 4) 밤 보류와 단계마다 확인
    put(saved => { saved.autopilot.stopped = null; saved.autopilot.nightHold = true; });
    await openProject(project.id);
    s = await probe('.autopilot-card');
    expect(`the night note is on the card ${label}`, /밤\(00–07시\)/.test(s.text), s.text.slice(0, 200));
    await evaluate(`document.getElementById('decision-bell')?.click()`);
    await sleep(1200);
    s = await probe('#decision-sheet');
    expect(`the decision box has the morning item ${label}`, /아침 7시 이후/.test(s.text) || /아침에 이어서/.test(s.text), s.text.slice(0, 260));
    await shot('6-night');
    // 목표 상자 안의 에이전트 칩: 총괄 대기·실행 진행 중·리뷰 멈춤이 한 상자에 보인다(상태는 세션 state와 열린 전달로 정해진다)
    const mk = (n, role, state, mode = 'workspace-write') => {
      const session = { id: `chip-${n}`, name: `labproj ${n}`, provider: 'codex', model: 'gpt-6-luna', effort: 'medium', role, mode, state,
        transport: 'managed',
        interface: 'cli', cwd: '/tmp/album', instance: 'i', createdFor: project.id, createdAt: Date.now() };
      engine.store.put('sessions', session);
      return session;
    };
    mk(1, 'coordinator', 'idle', 'read-only');
    mk(4, 'actor', 'working');
    mk(3, 'reviewer', 'unknown', 'read-only');
    mk(9, 'actor', 'idle');
    engine.store.put('runs', { id: 'run-chip', projectId: project.id, goal: '업로드 오류 재현', description: '', status: 'monitoring', startedAt: Date.now(),
      version: 1,
      sessionId: 'chip-1', workerId: 'chip-4', reviewerId: 'chip-3', cwd: '/tmp/album', criteria: [], iteration: 1, messages: 1, createdAt: Date.now(),
      reason: '',
      limits: { durationMs: 3600000, iterations: 10, messages: 100 }, nudge: { enabled: false } });
    await openProject(project.id);
    s = await probe('.goal-card');
    expect(`the goal box holds the agent chips with a state each ${label}`, /총괄/.test(s.text) && /진행 중[\s\S]*실행/.test(s.text) && /멈춤[\s\S]*리뷰/.test(s.text),
      s.text.slice(0, 260));
    expect(`goal box: no overflow ${label}`, !s.overflow, JSON.stringify([s.overflow, s.small]));
    const idle = await probe('.idle-sessions');
    expect(`unbound sessions are folded into one waiting line ${label}`, /대기 중 세션 1개/.test(idle.text), idle.text.slice(0, 120));
    await shot('8-agent-chips');
    // Codex가 ssh를 하려다 샌드박스 네트워크에 막힌 경우: 목표 상자의 안내와 허용된 접근 카드의 Codex 주의 문구
    put(saved => { saved.roles = { preset: 'lead', lead: { provider: 'codex' }, worker: { provider: 'codex' } }; });
    engine.store.put('deliveries', { id: 'd-ssh', runId: 'run-chip', projectId: project.id, sessionId: 'chip-4', kind: 'work', status: 'succeeded',
      version: 1, attempts: [],
      createdAt: Date.now() - 1000, finishedAt: Date.now(), commandLog: ['ssh -- lab-box hostname'],
      diagnostic: 'ssh: connect to host lab-box: Operation not permitted', result: '`ssh -- lab-box hostname` 이 Operation not permitted 로 실패했습니다.' });
    await openProject(project.id);
    s = await probe('.goal-card');
    expect(`the goal box says Codex needs the network grant ${label}`, /Codex는 네트워크 허용이 필요합니다/.test(s.text) && !s.overflow, s.text.slice(0, 200));
    await evaluate(`document.querySelector('#access-card details.card-fold').open = true`);      // 접힌 카드를 펼쳐 안의 주의 문구를 본다
    await sleep(300);
    const access = await probe('#access-card');
    expect(`the grants card warns about Codex and ssh ${label}`, /Codex 세션은 ssh만 따로 열 수 없어/.test(access.text) && !access.overflow, access.text.slice(0, 160));
    await shot('9-codex-network');
    // 회신 요약 소제목: 목표 화면의 「작업과 회신」에서 결론·다음 할 일·상태가 맨 위에 크게 보이고 상세는 접혀 있다
    engine.store.put('deliveries', { id: 'd-sum', runId: 'run-chip', projectId: project.id, sessionId: 'chip-4', kind: 'work', status: 'succeeded',
      version: 1, attempts: [],
      createdAt: Date.now() - 2000, finishedAt: Date.now() - 1000, body: '요청', sentBody: '요청',
      result: '결론: 업로드가 큰 사진에서 413으로 실패하는 것을 재현했습니다.\n다음 할 일: 사용자: 서버 한도를 올려도 되는지 승인해 주세요.\n상태: 부분 완료\n\n상세 설명입니다.',
      summary: { conclusion: '업로드가 큰 사진에서 413으로 실패하는 것을 재현했습니다.', next: '사용자: 서버 한도를 올려도 되는지 승인해 주세요.', state: '부분 완료' } });
    for (const entry of [{ type: 'text', text: '업로드 코드를 읽겠습니다.' }, { type: 'tool', tool: 'Bash', target: 'grep -rn upload src' }, { type: 'tool_result',
      text: 'src/upload.js:12: const limit = 1MB', code: 0 },
      { type: 'text', text: '한도가 1MB로 고정돼 있습니다.' }, { type: 'approval', text: '승인 대기: Bash' }]) engine.recordStream('d-sum', entry);
    engine.finishStream('d-sum', engine.store.get('deliveries', 'd-sum'));
    await openProject(project.id);
    await evaluate(`document.querySelector('[data-run="run-chip"]')?.click()`);
    await sleep(1500);
    await evaluate(`document.querySelectorAll('.work-record').forEach(el => el.setAttribute('open', ''))`);      // 작업 기록 접힘을 펼쳐 안의 요약을 본다
    await sleep(300);
    s = await probe('#run-detail');
    expect(`the run page shows the reply summary on top and folds the detail ${label}`, /결론: 업로드가 큰 사진에서 413으로 실패/.test(s.text)
      && /다음 할 일: 사용자: 서버 한도를/.test(s.text)
      && /부분 완료/.test(s.text) && !s.overflow, s.text.slice(0, 200));
    const liveText = await probe('#live-window');
    expect(`the live window shows the agent tabs, the conversation and the final reply ${label}`, /대화/.test(liveText.text)
      && /실행 · labproj 4/.test(liveText.text)
      && /업로드 코드를 읽겠습니다/.test(liveText.text) && /grep -rn upload src/.test(liveText.text) && /결론: 업로드가 큰 사진에서 413/.test(liveText.text) && !liveText.overflow,
      liveText.text.slice(0, 260));
    expect(`live window: touch targets ${label}`, !liveText.small.length, JSON.stringify(liveText.small));
    await shot('11-live-window');
    await shot('10-reply-summary');
    put(saved => { saved.autopilot.nightHold = false; saved.autopilot.mode = 'step'; });
    await openProject(project.id);
    s = await probe('.autopilot-card');
    expect(`step mode offers the way back to auto ${label}`, /자동 진행으로 바꾸기/.test(s.text) && !s.overflow && !s.small.length,
      JSON.stringify([s.overflow, s.small]));
    await shot('7-step-mode');
  } finally {
    await fx.close();
  }
}
if (failures.length) {
  console.log(`\n${failures.length}개 실패`);
  process.exit(1);
}
console.log('\n모두 통과');
