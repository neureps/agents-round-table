// 접수 페이지(WO-10g) 증빙: 격리 fixture에 질문 3개(꼭 필요 1, 초안·제안 포함)와 지난 회차가 있는 접수 프로젝트를 만들고 390/360/1280에서 캡처한다.
// 결정함 요약 카드, 페이지 이동, 답 초안 저장·되돌리기·보내기 단계의 클릭 수와 가로 넘침을 확인한다. 모델은 부르지 않는다.
// 사용: node scripts/dev/intake-page-shots.mjs [저장소 폴더=.] [출력 폴더=./intake-page-shots]   실패가 있으면 종료 코드 1.
import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { openFixture, sleep } from './ui-fixture.mjs';

const repo = path.resolve(process.argv[2] || '.'), out = path.resolve(process.argv[3] || 'intake-page-shots');
await mkdir(out, { recursive: true });
const failures = [];
const expect = (name, ok, detail = '') => {
  console.log(`${ok ? 'ok  ' : 'FAIL'} ${name}${ok || !detail ? '' : ` — ${detail}`}`);
  if (!ok) failures.push(name);
};
for (const [label, size] of [['desktop-1280', { width: 1280, height: 800 }], ['mobile-390', { width: 390, height: 844, mobile: true }], ['mobile-360',
  { width: 360, height: 780, mobile: true }]]) {
  console.log(`\n== ${label}`);
  const fx = await openFixture({ repo, ...size });
  const { evaluate, send, click, engine } = fx;
  try {
    const session = engine.store.all('sessions')[0];
    const project = engine.createProject({ name: '사진 앨범' });
    const q = (id, over) => ({ id, field: 'decisions', question: '', why: '', options: [], recommended: null, recommendedSource: null, blocking: false,
      status: 'open', round: 2, ...over });
    project.intake = { status: 'waiting', requirement: '사진 앨범 앱의 업로드 오류를 고쳐 주세요. 서버 코드는 건드리지 마세요. 끝나면 제가 직접 확인하겠습니다.',
      folder: '/tmp', lead: { provider: 'claude', model: 'opus', effort: 'high',
        sessionId: session?.id ?? 'x' }, round: 2, spec: {}, sources: {}, firstGoals: [],
      suggestUsed: { round: 2, count: 1 },
      questions: [
        q('old', { field: 'workMode', round: 1, question: '작업 방식은?', status: 'answered', answer: '실행 + 리뷰', answeredBy: 'option' }),
        q('a', { field: 'scope_in', question: '어떤 오류인가요? 실패하는 경우를 알려 주세요.', why: '고칠 범위를 정하려면 필요합니다.', blocking: true,
          suggestions: [{ id: 's1', text: '여러 장을 한 번에 올릴 때 멈추는지, 큰 파일에서만 그런지를 먼저 나누어 보세요. 큰 파일이면 용량 제한을 확인하는 쪽을 권합니다.', at: 1, round: 2 }] }),
        q('b', { field: 'done', question: '끝났다고 볼 기준은?', why: '완료 조건', options: ['제가 직접 확인', '테스트 통과', '리뷰어 승인'], recommended: '제가 직접 확인',
          recommendedSource: '일반 기본값',
          draft: { value: '테스트 통과', by: 'option', at: 1 } }),
        q('c', { field: 'limits', question: '목표당 시간 상한(분)은?', options: ['30', '60'], recommended: '60', recommendedSource: '일반 기본값' })] };
    engine.store.put('projects', project);
    await send('Page.navigate', { url: fx.link });
    await sleep(2500);
    const shot = async name => {
      await evaluate(`document.getElementById('toast').hidden = true`);
      const { result } = await send('Page.captureScreenshot', { format: 'png', captureBeyondViewport: true });
      const file = path.join(out, `${name}-${label}.png`);
      await writeFile(file, Buffer.from(result.data, 'base64'));
      console.log(`     ${file}`);
    };
    const info = () => evaluate(`({ overflow: document.documentElement.scrollWidth > innerWidth, hash: location.hash,
      view: document.querySelector('.view:not([hidden])')?.id,
      questions: document.querySelectorAll('[data-intake-question]').length, submit: document.querySelector('[data-intake-submit]')?.disabled,
      sheet: document.getElementById('decision-alerts')?.innerText.slice(0, 400) })`);
    await evaluate(`document.getElementById('decision-bell').click()`);
    await sleep(900);
    const sheet = await info();
    expect(`decision box shows the summary and the button ${label}`, /세부사항을 협의할 차례/.test(sheet.sheet) && /세부사항 협의하기/.test(sheet.sheet), sheet.sheet);
    expect(`decision box has no answer options ${label}`, !/모두 추천대로|답 보내기/.test(sheet.sheet));
    await shot('decision-box');
    await evaluate(`document.querySelector('[data-open-intake]').click()`);
    await sleep(1200);
    const page = await info();
    expect(`the button opens the page ${label}`, page.view === 'view-intake' && page.hash.startsWith('#project/'), JSON.stringify(page));
    expect(`all three questions of the round at once ${label}`, page.questions === 3, String(page.questions));
    expect(`no overflow ${label}`, !page.overflow);
    expect(`send is disabled while the required question is open ${label}`, page.submit === true);
    await shot('page');
    // 필수 질문에 직접 답을 적고 저장 → 보내기가 켜진다. 한 번 더 고친 뒤 되돌려 본다.
    await evaluate(`(() => { const el = document.querySelector('[data-intake-text="a"]'); el.value = '여러 장을 한 번에 올리면 멈춥니다'; el.dispatchEvent(new ` +
      `Event('input', { bubbles: true })); })()`);
    await evaluate(`document.querySelector('[data-intake-typed="a"]').click()`);
    await sleep(1200);
    const saved = await info();
    expect(`saving the required answer enables sending ${label}`, saved.submit === false, JSON.stringify(saved));
    await shot('page-drafted');
    await evaluate(`document.querySelector('[data-intake-clear="a"]').click()`);
    await sleep(1000);
    expect(`a saved answer can be taken back ${label}`, (await info()).submit === true);
    await evaluate(`document.querySelector('[data-intake-pick="a"]')?.click()`);
    await evaluate(`window.history.back()`);
    await sleep(1000);
    const back = await info();
    expect(`browser back returns to the project screen ${label}`, back.view === 'view-goals' && back.hash === '', JSON.stringify(back));
    expect(`no overflow after back ${label}`, !back.overflow);
  } finally {
    await fx.close();
  }
}
process.exit(failures.length ? 1 : 0);
