// 프로젝트 접수 화면 증빙(WO-10c·10f): 격리 fixture에서 가짜 총괄 회신으로 모바일(390x844, 360x780) 실제 클릭을 하며 캡처하고
// 클릭 수(홈에서 문장 1회 + 시작 1회, 결정함에서 공급자 1·모델 1·폴더 1·시작 1), 가로 넘침, 터치 대상 44px, 질문이 결정함에 오고 답하면 사양 카드가 바뀌는지 확인한다.
// 모델은 부르지 않는다(전달기를 가짜로 바꾼다). 임시 폴더만 쓴다.
// 사용: node scripts/dev/intake-shots.mjs [저장소 폴더=.] [출력 폴더=./intake-shots]   실패가 있으면 종료 코드 1.
import { mkdir, mkdtemp, readdir, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { openFixture, sleep } from './ui-fixture.mjs';

const repo = path.resolve(process.argv[2] || '.'), out = path.resolve(process.argv[3] || 'intake-shots');
await mkdir(out, { recursive: true });
const failures = [];
const expect = (name, ok, detail = '') => {
  console.log(`${ok ? 'ok  ' : 'FAIL'} ${name}${ok || !detail ? '' : ` — ${detail}`}`);
  if (!ok) failures.push(name);
};
const REQ = '사진 앨범 앱의 업로드 오류를 고쳐 주세요. 서버 코드는 건드리지 마세요. 끝나면 제가 직접 확인하겠습니다.';
const json = value => '```json\n' + JSON.stringify(value) + '\n```';
const ROUND1 = { fields: { constraints: { value: '서버 코드는 건드리지 않는다', quote: '서버 코드는 건드리지 마세요' } },
  questions: [{ field: 'workMode', question: '작업 방식은 어떻게 할까요?', why: '리뷰어를 둘지 정합니다', options: ['혼자', '실행 + 리뷰'],
    recommended: '실행 + 리뷰', recommended_source: '일반 기본값', blocking: false }], keyword: 'photo-upload-fix', complete: false };
const ROUND2 = { fields: { done: { value: '사용자 확인', quote: '제가 직접 확인하겠습니다' } }, questions: [], keyword: 'photo-upload-fix',
  firstGoals: [{ title: '업로드 오류 재현과 수정', description: '실패하는 경우를 재현하고 고친다' }], complete: true };

const run = async (label, size) => {
  console.log(`\n== ${label} ${size.width}x${size.height}`);
  const fx = await openFixture({ repo, ...size });
  const { evaluate, send, click, setValue, engine } = fx;
  const replies = [ROUND1, ROUND2];
  let delivered = 0;
  engine.adapters.deliver = async session => {
    delivered += 1;
    return { status: 'succeeded', nativeId: session.nativeId || crypto.randomUUID(), result: json(replies.shift()) };
  };
  for (const goal of engine.store.all('runs')) engine.change(goal.id, 'stop');      // 홈의 접수 입구는 진행 중인 목표가 없을 때 보인다
  // 최근 폴더 칩의 첫 칸이 쓸 수 있는 프로젝트 폴더가 되게 한다(fixture의 기본 폴더는 데이터 폴더라 작업 폴더로 거절된다).
  const work = await mkdtemp(path.join(os.tmpdir(), 'rt-intake-work-'));
  await engine.createSession({ provider: 'claude', cwd: work, mode: 'read-only', role: 'actor', name: 'work-agent' });
  const before = engine.store.all('sessions').length;
  engine.dataDir = fx.dir;
  engine.specExportDir = await mkdtemp(path.join(os.tmpdir(), 'rt-intake-docs-'));
  let clicks = 0;
  const press = async selector => {
    clicks += 1;
    await click(selector);
    await sleep(1500);
  };
  const shot = async name => {
    await evaluate(`document.getElementById('toast').hidden = true`);
    const { result } = await send('Page.captureScreenshot', { format: 'png', captureBeyondViewport: true });
    const file = path.join(out, `${name}-${label}.png`);
    await writeFile(file, Buffer.from(result.data, 'base64'));
    console.log(`     ${file}`);
  };
  const layout = scope => evaluate(`(() => { const root = ${scope};
    const visible = [...root.querySelectorAll('button, select, input, textarea')]
      .filter(b => b.offsetParent && !b.closest('details:not([open]) > :not(summary)'));
    return { overflow: document.documentElement.scrollWidth > innerWidth || root.scrollWidth > root.clientWidth + 1,
      small: visible.filter(b => b.tagName === 'BUTTON' && b.getBoundingClientRect().height < 43).map(b => b.textContent.trim()),
      text: root.innerText }; })()`);
  try {
    await send('Page.navigate', { url: fx.link });
    await sleep(2500);
    // 홈 입구(WO-10f): 문장 하나 → 시작 → 결정함이 총괄 모델과 폴더를 묻는다(공급자 1 · 모델 1 · 폴더 1 · 시작 1).
    const home = await layout(`document.getElementById('home-quick')`);
    expect('home: the entrance is a sentence box that says the lead model and folder are asked first',
      /무엇을 할까요/.test(home.text) && /먼저 총괄 모델과 작업 폴더를 물은 뒤/.test(home.text), home.text.slice(0, 200));
    expect('home: no overflow, touch targets 44px', !home.overflow && !home.small.length, JSON.stringify([home.overflow, home.small]));
    await shot('0-home');
    await setValue('#home-quick-text', REQ);
    await evaluate(`document.getElementById('home-quick-text').dispatchEvent(new Event('input'))`);
    await press('#home-quick-start');      // 시작
    await sleep(1000);
    expect('starting made no model call and no session', delivered === 0 && engine.store.all('sessions').length === before, `${delivered} calls`);
    const setup = await layout(`document.getElementById('decision-sheet')`);
    expect('the decision box opened on the setup card with nothing chosen for the user',
      /총괄과 폴더 정하기/.test(setup.text) && /총괄 에이전트/.test(setup.text) && /고르세요/.test(setup.text) && /작업 폴더/.test(setup.text), setup.text.slice(0, 260));
    expect('setup: the start button waits, no overflow, touch targets 44px',
      await evaluate(`document.querySelector('[data-setup-start]').disabled`) === true && !setup.overflow && !setup.small.length,
      JSON.stringify([setup.overflow, setup.small]));
    await shot('1-setup');
    clicks = 0;
    await setValue('[data-setup-field="provider"]', 'claude');
    clicks += 1;      // 공급자 1
    expect('choosing the provider leaves the model select on the empty "고르세요" entry (the on-screen text, not only the value)',
      await evaluate(`document.querySelector('[data-setup-field="model"]').value`) === ''
      && await evaluate(`document.querySelector('[data-setup-field="model"]').selectedOptions[0].textContent`) === '고르세요', 'model should start empty');
    expect('and the start button is still off with only the provider chosen',
      await evaluate(`document.querySelector('[data-setup-start]').disabled`) === true);
    await shot('1b-provider-chosen');
    await setValue('[data-setup-field="model"]', 'opus');
    clicks += 1;      // 모델 1
    await press('[data-setup-folder]');      // 폴더 1(최근 폴더 칩)
    expect('the start button is on once provider, model and folder are chosen',
      await evaluate(`document.querySelector('[data-setup-start]').disabled`) === false);
    // 결정함 목록이 다시 그려져도(다른 항목이 생겨 목록이 바뀌어도) 고르던 값이 남는다.
    engine.startIntakeSetup({ requirement: '다른 프로젝트 문장' });
    await evaluate(`document.dispatchEvent(new Event('visibilitychange'))`);
    for (let i = 0; i < 14 && await evaluate(`document.querySelectorAll('[data-setup-start]').length`) < 2; i++) await sleep(1000);
    const kept = await evaluate(`(() => { const card = document.querySelector('[data-setup]');
      return { provider: card.querySelector('[data-setup-field="provider"]').value, model: card.querySelector('[data-setup-field="model"]').value,
        pressed: card.querySelectorAll('[data-setup-folder][aria-pressed="true"]').length, cards: document.querySelectorAll('[data-setup]').length,
        off: card.querySelector('[data-setup-start]').disabled }; })()`);
    expect('the list was redrawn with the second setup card and the first card kept its choices',
      kept.cards === 2 && kept.provider === 'claude' && kept.model === 'opus' && kept.pressed === 1 && kept.off === false, JSON.stringify(kept));
    await shot('2-setup-filled');
    await press('[data-setup-start]');      // 시작 1
    await sleep(1500);
    expect('setup took provider 1, model 1, folder 1 and start 1 (4 steps)', clicks === 4, String(clicks));
    await evaluate(`document.querySelector('[data-sheet-close]')?.click()`);
    await sleep(500);
    let card = await layout(`document.getElementById('intake-card')`);
    expect('the project shows the intake card waiting for an answer with a link to the decision box',
      /질문에 답할 차례/.test(card.text) && /결정함에서 답하기/.test(card.text) && /서버 코드는 건드리지 마세요/.test(card.text), card.text.slice(0, 240));
    expect('card: no overflow', !card.overflow);
    await shot('2-card');
    await press('[data-open-decisions]');
    const sheet = await layout(`document.getElementById('decision-sheet')`);
    expect('the question is in the decision box with its options and the recommendation',
      /작업 방식은 어떻게 할까요/.test(sheet.text) && /실행 \+ 리뷰/.test(sheet.text) && /모두 추천대로/.test(sheet.text), sheet.text.slice(0, 240));
    expect('sheet: no overflow, touch targets 44px', !sheet.overflow && !sheet.small.length, JSON.stringify([sheet.overflow, sheet.small]));
    await shot('3-question');
    const item = (await engine.decisions()).items.find(i => i.kind === 'intake');
    await click(`[data-decision="${item.id}"][data-decision-option="opt:1"]`);
    await sleep(2500);
    await evaluate(`document.querySelector('[data-sheet-close]')?.click()`);
    await sleep(800);
    card = await layout(`document.getElementById('intake-card')`);
    expect('after answering, the next round ran and the spec waits for confirmation',
      /사양 확인 대기/.test(card.text) && /실행 \+ 리뷰/.test(card.text) && /내 답/.test(card.text), card.text.slice(0, 300));
    await shot('4-review');
    expect('no page errors', fx.problems.filter(p => !p.startsWith('log: Failed to load resource')).length === 0, fx.problems.join(' | '));
    expect('no document is written before confirmation', (await readdir(engine.specExportDir)).length === 0);
  } finally {
    await fx.close();
  }
};
try {
  await run('mobile-390', { width: 390, height: 844, mobile: true });
  await run('mobile-360', { width: 360, height: 780, mobile: true });
} catch (error) {
  failures.push(String(error.stack || error));
  console.error(error);
}
console.log(failures.length ? `\n${failures.length}건 실패` : '\n모두 통과');
process.exitCode = failures.length ? 1 : 0;
