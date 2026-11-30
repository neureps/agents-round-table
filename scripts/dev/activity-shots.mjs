// 활동 페이지 증빙: 프로젝트의 「지금」 줄과 시간순 목록(요청·회신·자동 단계·결정·세션 재사용)을 390/360/1280으로 캡처하고 가로 넘침·터치 대상 44px를 확인한다.
// 사용법: node scripts/dev/activity-shots.mjs [저장소 폴더=.] [출력 폴더=./activity-shots]   실패가 있으면 종료 코드 1. 모델 호출·네트워크 없음.
import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { openFixture, sleep } from './ui-fixture.mjs';

const repo = path.resolve(process.argv[2] || '.'), out = path.resolve(process.argv[3] || 'activity-shots');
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
    const project = engine.startIntakeSetup({ requirement: '아이 사진을 정리하는 앨범 앱의 업로드 오류를 고쳐 주세요.' });
    const now = Date.now();
    const mk = (n, role, state, mode = 'workspace-write') => {
      const session = { id: `act-${n}`, name: `labproj ${n}`, provider: 'codex', model: 'gpt-6-luna', effort: 'medium', role, mode, state,
        transport: 'managed', interface: 'cli',
        cwd: '/tmp/album', instance: 'i', createdFor: project.id, createdAt: now };
      engine.store.put('sessions', session);
    };
    mk(1, 'coordinator', 'idle', 'read-only');
    mk(4, 'actor', 'working');
    mk(3, 'reviewer', 'idle', 'read-only');
    engine.store.put('runs', { id: 'run-act', projectId: project.id, goal: '업로드 오류 재현', description: '', status: 'monitoring', startedAt: now - 600000,
      version: 1, sessionId: 'act-1',
      workerId: 'act-4', reviewerId: 'act-3', cwd: '/tmp/album', criteria: [], iteration: 1, messages: 1, createdAt: now - 600000, reason: '',
      limits: { durationMs: 3600000, iterations: 10, messages: 100 }, nudge: { enabled: false } });
    engine.store.put('deliveries', { id: 'd-run', runId: 'run-act', projectId: project.id, sessionId: 'act-4', kind: 'work', status: 'running', version: 1,
      createdAt: now - 7 * 60000 });
    engine.store.put('deliveries', { id: 'd-old', runId: 'run-act', projectId: project.id, sessionId: 'act-4', kind: 'work', status: 'succeeded', version: 1,
      createdAt: now - 20 * 60000,
      finishedAt: now - 15 * 60000, result: '업로드가 413으로 실패합니다. 서버 한도를 확인하세요.\n둘째 줄 설명', body: '요청' });
    engine.store.event('project.auto_step', { projectId: project.id, step: 'submit-round', by: 'auto' }, now - 30 * 60000);
    engine.store.event('project.decision', { projectId: project.id, kind: 'intakegoal', label: '이 목표 시작', by: 'public' }, now - 12 * 60000);
    engine.store.event('session.reused', { projectId: project.id, runId: 'run-act', sessionId: 'act-3', role: '리뷰' }, now - 11 * 60000);
    engine.store.event('run.created', { runId: 'run-act' }, now - 10 * 60000);
    await send('Page.navigate', { url: fx.link });
    await sleep(2500);
    await evaluate(`location.hash = '#project/${project.id}/activity'`);
    await sleep(2200);
    let s = await probe('#activity-page');
    expect(`the now line says who works on which goal ${label}`, /지금: 실행 labproj 4가 「업로드 오류 재현」 작업 중 · 7분/.test(s.text), s.text.slice(0, 200));
    expect(`the list has request, reply, auto step, decision and reuse rows ${label}`, /요청 보냄/.test(s.text) && /회신 도착/.test(s.text)
      && /자동 진행 · 질문 답을 보냄/.test(s.text)
      && /결정 · 이 목표 시작 \(public\)/.test(s.text) && /세션 다시 씀/.test(s.text), s.text.slice(0, 400));
    expect(`activity page: no overflow, touch targets ${label}`, !s.overflow && !s.small.length, JSON.stringify([s.overflow, s.small]));
    await shot('1-activity');
    await evaluate(`document.querySelector('#activity-page details summary')?.click()`);
    await sleep(300);
    s = await probe('#activity-page');
    expect(`a reply folds open to its full text ${label}`, /둘째 줄 설명/.test(s.text) && !s.overflow, JSON.stringify([s.overflow]));
    await shot('2-reply-open');
    // 프로젝트 화면: 현황창(지금 줄 + 최근 항목)이 첫 화면에 보이고 요구사항·사양, 허용된 접근은 접혀 있다
    const saved = engine.store.get('projects', project.id);
    Object.assign(saved.intake, { status: 'confirmed', folder: '/tmp/album', lead: { provider: 'codex', model: 'gpt-6-sol', sessionId: 'act-1' },
      firstGoals: [], goalChoices: [],
      spec: {}, sources: {} });
    engine.store.put('projects', saved);
    await evaluate(`history.replaceState(null, '', location.pathname)`);
    await send('Page.navigate', { url: fx.link });
    await sleep(2500);
    await evaluate(`document.querySelector('[data-project="${project.id}"]')?.click()`);
    await sleep(2500);
    s = await probe('#live-card');
    expect(`the project screen shows the live card with the now line and recent rows ${label}`, /현황/.test(s.text) && /지금: 실행 labproj 4가/.test(s.text)
      && /현황 전체 보기/.test(s.text),
      s.text.slice(0, 200));
    const folded = await evaluate(`({ spec: document.querySelector('#spec-card details.card-fold')?.open,
      specText: document.querySelector('#spec-card summary')?.innerText ?? '',
      access: document.querySelector('#access-card details.card-fold')?.open ?? null,
      liveFirst: document.querySelector('#live-card').getBoundingClientRect().top < document.querySelector('#spec-card').getBoundingClientRect().top })`);
    expect(`the spec card is folded with a summary and the live card comes before it ${label}`, folded.spec === false && /요구사항 · 사양/.test(folded.specText)
      && /사양 확정/.test(folded.specText)
      && folded.liveFirst, JSON.stringify(folded));
    const page = await probe('#view-goals');
    expect(`project screen: no overflow ${label}`, !page.overflow, JSON.stringify([page.overflow]));
    await shot('4-project-screen');
    // 프로젝트 화면의 「활동 보기」 버튼과 홈 카드의 한 줄
    await evaluate(`history.replaceState(null, '', location.pathname)`);
    await send('Page.navigate', { url: fx.link });
    await sleep(2500);
    const home = await probe('#view-home');
    expect(`the home progress card has the same now line ${label}`, /지금: 실행 labproj 4가/.test(home.text), home.text.slice(0, 200));
    await shot('3-home-card');
  } finally {
    await fx.close();
  }
}
if (failures.length) {
  console.log(`\n${failures.length}개 실패`);
  process.exit(1);
}
console.log('\n모두 통과');
