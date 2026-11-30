// 홈 탭 증빙: 격리 fixture에서 모바일(390x844)과 데스크톱(1280x900)으로 네 상태(진행 중 / 결정 배너 / 에이전트 있고 대기 / 에이전트 0)를 캡처하고
// 각 상태의 핵심 요소를 확인한다. 모델은 부르지 않는다(빠른 시작은 입력과 버튼 활성화만 확인하고 누르지 않는다).
// 사용: node scripts/dev/home-shots.mjs [저장소 폴더=.] [출력 폴더=./home-shots]   실패가 있으면 종료 코드 1.
import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { openFixture, sleep } from './ui-fixture.mjs';

const repo = path.resolve(process.argv[2] || '.'), out = path.resolve(process.argv[3] || 'home-shots');
await mkdir(out, { recursive: true });
const failures = [];
const expect = (name, ok, detail = '') => {
  console.log(`${ok ? 'ok  ' : 'FAIL'} ${name}${ok || !detail ? '' : ` — ${detail}`}`);
  if (!ok) failures.push(name);
};
const run = async (label, size) => {
  console.log(`\n== ${label} ${size.width}x${size.height}`);
  const fx = await openFixture({ repo, ...size });
  const { evaluate, send, store, click, setValue } = fx;
  const shot = async name => {
    const { result } = await send('Page.captureScreenshot', { format: 'png', captureBeyondViewport: true });
    const file = path.join(out, `${name}-${label}.png`);
    await writeFile(file, Buffer.from(result.data, 'base64'));
    console.log(`     ${file}`);
  };
  const reload = async () => {
    await send('Page.navigate', { url: fx.link });
    await sleep(2800);
  };
  const info = () => evaluate(`({ view: document.querySelector('.view:not([hidden])')?.id, tab: document.querySelector('.nav.active')?.dataset.view,
    banner: document.querySelector('.home-banner')?.textContent || '', runs: document.querySelectorAll('.home-run').length,
    start: !!document.querySelector('.home-start'), quick: !document.getElementById('home-quick').hidden,
    recent: document.querySelectorAll('[data-home-continue]').length,
    ready: document.getElementById('home-ready').textContent, tt: document.querySelector('#home-timetable')?.textContent.slice(0, 80) || '',
    overflow: document.documentElement.scrollWidth > innerWidth, tabs: [...document.querySelectorAll('nav .nav')].map(b => b.textContent.trim()) })`);
  try {
    fx.fake.settleRequests();      // 합류 요청이 없어야 결정 배너가 없는 진행 중 화면을 볼 수 있다
    const runs = () => store.all('runs');
    const patch = (run, fields) => store.put('runs', Object.assign(run, fields));
    // 1. 진행 중
    const news = '검증을 기다리는 중입니다. Authorization: Bearer abc.def.ghi';
    runs().forEach((run, i) => patch(run, { status: 'waiting_result', startedAt: Date.now() - (12 + i) * 60000, reason: news }));
    await reload();
    let s = await info();
    expect('first screen is Home with the five tabs', s.view === 'view-home' && s.tab === 'home' && s.tabs.length === 5, JSON.stringify([s.view, s.tabs]));
    expect('active: one card per open goal, no banner, no checklist, no quick box', s.runs === 2 && s.banner === '' && !s.start && !s.quick, JSON.stringify(s));
    expect('active: the news is masked', !(await evaluate('document.body.innerText')).includes('abc.def'));
    expect('no horizontal overflow', !s.overflow);
    await shot('1-active');
    // 2. 결정 배너
    fx.seedDecisions();
    await reload();
    s = await info();
    expect('decisions: a one-line banner with the count', /^결정 대기 \d+건/.test(s.banner), s.banner);
    await click('.home-banner');
    await sleep(300);
    expect('the banner opens the existing bell sheet', await evaluate(`!document.getElementById('decision-sheet').hidden`));
    await click('#sheet-close');
    await shot('2-decision-banner');
    // 3. 에이전트 있고 진행 0
    runs().forEach((run, i) => patch(run, { status: 'completed', reason: i ? '두 번째 결과를 정리했습니다.' : '로그인 문구를 고쳤습니다.', createdAt: 100 + i }));
    await reload();
    s = await info();
    expect('idle: quick box, recent finished (with continue), readiness line, no run cards',
      s.quick && s.runs === 0 && s.recent >= 1 && /에이전트 \d+ 준비됨/.test(s.ready), JSON.stringify(s));
    await setValue('#home-quick-text', '로그인 화면의 오류 문구를 고쳐 주세요');
    await sleep(150);
    expect('idle: text 1 + click 1 is enough (the start button is enabled after one entry)',
      await evaluate(`!document.getElementById('home-quick-start').disabled`));
    expect('idle: the timetable is one line or a grid, never an empty box', /오늘|예약|시간표/.test(s.tt) || s.tt === '', s.tt);
    await shot('3-idle');
    // 4. 에이전트 0
    store.all('sessions').forEach(session => store.remove('sessions', session.id));
    await reload();
    s = await info();
    // 홈 입구(WO-10f): 문장 상자는 에이전트가 아직 없어도 보인다(총괄과 폴더는 접수 뒤 결정함이 묻는다). 진행 카드는 없다.
    expect('no agents: the start checklist and the sentence entrance, no run cards', s.start && s.quick && s.runs === 0, JSON.stringify(s));
    expect('no agents: the open lines are buttons (agents, devices; the project line is ticked because a goal exists)',
      (await evaluate(`[...document.querySelectorAll('.home-start [data-home-action]')].map(b => b.dataset.homeAction).join()`)) === 'sessions,devices');
    await shot('4-no-agents');
    // 탭 이동: 시간표는 홈에서 열고 홈으로 돌아온다
    expect('no timetable tab', !s.tabs.some(t => t.includes('시간표')));
    // 첫 접속의 /api/auth 401(부트스트랩 전)과 아이콘 404는 정상 동작이라 제외한다.
    const real = fx.problems.filter(p => !p.startsWith('log: Failed to load resource'));
    expect('no page errors', real.length === 0, real.join(' | '));
  } finally {
    await fx.close();
  }
};
try {
  await run('mobile-390', { width: 390, height: 844, mobile: true });
  await run('desktop-1280', { width: 1280, height: 900 });
} catch (error) {
  failures.push(String(error.stack || error));
  console.error(error);
}
console.log(failures.length ? `\n${failures.length}건 실패` : '\n모두 통과');
process.exit(failures.length ? 1 : 0);
