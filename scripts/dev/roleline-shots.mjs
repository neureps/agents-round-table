// 역할 구성 표시 증빙: 목표 시작 화면의 "이 구성으로 시작합니다" 줄(혼자·실행+리뷰), 목표 카드와 목표 화면 상단의 역할 줄(자동/직접 선택)을
// 390/360/1280으로 캡처하고 가로 넘침과 터치 대상 44px를 확인한다. 모델은 부르지 않는다.
// 사용법: node scripts/dev/roleline-shots.mjs [저장소 폴더=.] [출력 폴더=./roleline-shots]   실패가 있으면 종료 코드 1.
import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { openFixture, sleep } from './ui-fixture.mjs';

const repo = path.resolve(process.argv[2] || '.'), out = path.resolve(process.argv[3] || 'roleline-shots');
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
    const probe = selector => evaluate(`(() => { const root = document.querySelector(${JSON.stringify(selector)});
      const small = [...(root?.querySelectorAll('button') || [])].filter(b => ${mobile} && b.checkVisibility()
        && b.getBoundingClientRect().height < 43).map(b => b.textContent.trim());
      return { text: root?.innerText || '', overflow: document.documentElement.scrollWidth > innerWidth, small }; })()`);
    const project = engine.createProject({ name: 'Weave' });
    const base = engine.store.all('sessions')[0];
    const main = await engine.createSession({ provider: 'claude', cwd: base.cwd, mode: 'workspace-write', name: 'claude-exec', model: 'opus' });
    const reviewer = await engine.createSession({ provider: 'codex', cwd: base.cwd, mode: 'read-only', role: 'reviewer', name: 'codex-rev' });
    const run = await engine.createRun({ sessionId: main.id, reviewerId: reviewer.id, projectId: project.id, workMode: 'collaboration',
      description: '업로드 오류를 재현하고 고친다', decisionFlow: false, goal: '업로드 오류 고치기',
      criteria: [{ label: '사용자가 확인한다', type: 'manual' }], rolesAuto: { provider: true, model: false, reviewerProvider: true, reviewerModel: true,
        worker: true } });
    await send('Page.navigate', { url: fx.link });
    await sleep(2500);
    await click('[data-view="goals"]');
    await sleep(800);
    await click(`[data-project="${project.id}"]`);
    await sleep(1500);
    const card = await probe('#goal-list');
    expect(`the goal card names executor and reviewer with the auto marks ${label}`, /실행 Claude\/opus/.test(card.text) && /리뷰어 Codex/.test(card.text)
      && /읽기 전용/.test(card.text)
      && /일부 자동/.test(card.text) && /자동/.test(card.text), card.text.slice(0, 200));
    expect(`goal card: no overflow ${label}`, !card.overflow);
    await shot('1-goal-card');
    await click(`[data-run="${run.id}"]`);
    await sleep(1500);
    const screen = await probe('#run-detail');
    expect(`the goal screen shows the same role line at the top ${label}`, /실행 Claude\/opus/.test(screen.text) && /리뷰어 Codex/.test(screen.text),
      screen.text.slice(0, 200));
    expect(`goal screen: no overflow ${label}`, !screen.overflow);
    await shot('2-goal-screen');
    // 시작 화면: 협업 방식 + 실행+리뷰
    await evaluate(`document.getElementById('back-goals')?.click()`);
    await sleep(500);
    await click('#mode-toggle [data-mode="collaboration"]');
    await sleep(500);
    await click('#new-goal');
    await sleep(1800);
    await click('[data-qs-preset="review"]');
    await sleep(1500);
    const plan = await probe('#quick-plan');
    expect(`the quick start says which configuration starts, with new sessions, read-only reviewer and auto marks ${label}`,
      /이 구성으로 시작합니다/.test(plan.text) && /리뷰어/.test(plan.text) && /읽기 전용/.test(plan.text) && /새 세션/.test(plan.text) && /자동/.test(plan.text), plan.text.slice(0,
        220));
    expect(`plan line: no overflow, touch target ${label}`, !plan.overflow && !plan.small.length, JSON.stringify([plan.overflow, plan.small]));
    await shot('3-quick-plan');
    await click('[data-plan-change]');
    await sleep(500);
    await shot('4-after-change');
  } finally {
    await fx.close();
  }
}
if (failures.length) {
  console.log(`\n${failures.length}개 실패`);
  process.exit(1);
}
console.log('\n모두 통과');
