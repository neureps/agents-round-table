// 「사양대로 첫 목표 만들기」 증빙: 확정된 사양이 있는 프로젝트의 새 목표 화면(사양 카드·기본값 적용)과 버튼으로 목표가 만들어지는 것을 390/360/1280으로 캡처하고
// 가로 넘침·터치 대상 44px를 확인한다. 목표를 시작한 전달은 fixture의 가짜 어댑터가 받는다(모델 호출 없음).
// 사용법: node scripts/dev/spec-goal-shots.mjs [저장소 폴더=.] [출력 폴더=./spec-goal-shots]   실패가 있으면 종료 코드 1.
import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { openFixture, sleep } from './ui-fixture.mjs';

const repo = path.resolve(process.argv[2] || '.'), out = path.resolve(process.argv[3] || 'spec-goal-shots');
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
  const { evaluate, send, click, engine } = fx;
  try {
    const mobile = Boolean(size.mobile);
    const shot = async name => {
      await evaluate(`document.getElementById('toast').hidden = true`);
      const { result } = await send('Page.captureScreenshot', { format: 'png', captureBeyondViewport: true });
      const file = path.join(out, `${name}-${label}.png`);
      await writeFile(file, Buffer.from(result.data, 'base64'));
      console.log(`     ${file}`);
    };
    const base = engine.store.all('sessions')[0], project = engine.createProject({ name: 'Weave' }), made = engine.store.get('projects', project.id);
    made.intake = { status: 'confirmed', folder: base.cwd, lead: { provider: base.provider }, requirement: 'r', questions: [], firstGoals: [], goalChoices: [],
      sources: { done: { kind: 'quote', quote: '`npm test` 통과' } },
      spec: { scope_in: '업로드 오류를 재현하고 고친다', outcome: '사진 업로드가 된다', done: '`npm test` 통과', workMode: '혼자', limits: '60' } };
    engine.store.put('projects', made);
    const runsBefore = engine.store.all('runs').length;
    await send('Page.navigate', { url: fx.link });
    await sleep(2500);
    await click('[data-view="goals"]');
    await sleep(800);
    await click(`[data-project="${project.id}"]`);
    await sleep(1200);
    await click('#new-goal');
    await sleep(1800);
    const card = await evaluate(`(() => { const root = document.getElementById('quick-spec');
      const small = [...root.querySelectorAll('button')].filter(b => ${mobile} && b.getBoundingClientRect().height < 43).map(b => b.textContent.trim());
      return { text: root.innerText, overflow: document.documentElement.scrollWidth > innerWidth, small,
        command: document.getElementById('quick-command').value,
        completion: document.querySelector('[data-qs-completion][aria-pressed="true"]')?.textContent.trim(),
        ticked: document.querySelector('[data-spec-command]')?.checked }; })()`);
    expect(`the spec card shows the task, the time, the command and the no-model note ${label}`, /업로드 오류를 재현하고 고친다/.test(card.text) && /1시간/.test(card.text)
      && /npm test/.test(card.text) && /직접 실행/.test(card.text) && /모델을 부르지 않고/.test(card.text) && /사양대로 첫 목표 만들기/.test(card.text), card.text.slice(0, 200));
    expect(`the completion stays user confirmation and the command box is unticked ${label}`, card.completion === '사용자 확인' && card.command === ''
      && card.ticked === false,
      JSON.stringify([card.completion, card.command, card.ticked]));
    expect(`spec card: no overflow, touch target ${label}`, !card.overflow && !card.small.length, JSON.stringify([card.overflow, card.small]));
    await shot('1-new-goal');
    await click('[data-spec-command]');      // 후보 원문을 보고 체크하면 테스트 명령으로도 쓴다
    await click('[data-spec-goal]');
    await sleep(2500);
    const runs = engine.store.all('runs');
    expect(`one tick and one click create the goal from the spec ${label}`, runs.length === runsBefore + 1 && runs.at(-1).goal === '업로드 오류를 재현하고 고친다'
      && runs.at(-1).projectId === project.id && runs.at(-1).criteria.some(c => c.type === 'command'
        && c.command === 'npm'), JSON.stringify(runs.at(-1)?.goal));
    const screen = await evaluate(`({ text: document.getElementById('goal-list')?.innerText || '', overflow: document.documentElement.scrollWidth > ` +
      `innerWidth })`);
    expect(`the goal list shows the new goal ${label}`, /업로드 오류를 재현하고 고친다/.test(screen.text) && !screen.overflow);
    await shot('2-created');
  } finally {
    await fx.close();
  }
}
if (failures.length) {
  console.log(`\n${failures.length}개 실패`);
  process.exit(1);
}
console.log('\n모두 통과');
