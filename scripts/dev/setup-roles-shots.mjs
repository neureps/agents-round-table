// 접수 setup 카드의 「작업 방식」 증빙: 총괄·폴더 고르기 카드에서 방식을 고르면(혼자 / 실행 + 리뷰 / 총괄 + 실행 + 리뷰) 실행 담당·리뷰어 칸이 기본값으로 채워지고,
// 쓸 수 없는 에이전트는 이유와 함께 비활성으로 보이며, 방식을 고르기 전에는 시작이 닫혀 있는 것을 390/360/1280으로 캡처하고 가로 넘침·터치 대상 44px를 확인한다. 모델은 부르지 않는다.
// 사용법: node scripts/dev/setup-roles-shots.mjs [저장소 폴더=.] [출력 폴더=./setup-roles-shots]   실패가 있으면 종료 코드 1.
import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { openFixture, sleep } from './ui-fixture.mjs';

const repo = path.resolve(process.argv[2] || '.'), out = path.resolve(process.argv[3] || 'setup-roles-shots');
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
  const { evaluate, send, click, setValue, engine } = fx;
  try {
    const mobile = Boolean(size.mobile);
    const shot = async name => {
      await evaluate(`document.getElementById('toast').hidden = true`);
      const { result } = await send('Page.captureScreenshot', { format: 'png', captureBeyondViewport: true });
      const file = path.join(out, `${name}-${label}.png`);
      await writeFile(file, Buffer.from(result.data, 'base64'));
      console.log(`     ${file}`);
    };
    const probe = () => evaluate(`(() => { const root = document.querySelector('[data-setup]');
      const small = [...root.querySelectorAll('button')].filter(b => ${mobile} && b.checkVisibility()
        && b.getBoundingClientRect().height < 43).map(b => b.textContent.trim());
      return { text: root.innerText, overflow: document.documentElement.scrollWidth > innerWidth || root.scrollWidth > root.clientWidth + 1, small,
        start: !document.querySelector('[data-setup-start]').disabled,
        pressed: document.querySelector('[data-setup-workmode][aria-pressed="true"]')?.textContent.trim() ?? null,
        rows: [...root.querySelectorAll('[data-setup-role-row]')].map(r => r.dataset.setupRoleRow),
        reviewer: root.querySelector('[data-setup-role="reviewer"][data-setup-role-field="provider"]')?.value ?? null,
        worker: root.querySelector('[data-setup-role="worker"][data-setup-role-field="provider"]')?.value ?? null,
        workerModel: root.querySelector('[data-setup-role="worker"][data-setup-role-field="model"]')?.value ?? null,
        disabledOption: [...root.querySelectorAll('option[disabled]')].map(o => o.textContent.trim()) }; })()`);
    const project = engine.startIntakeSetup({ requirement: '사진 앨범 앱의 업로드 오류를 고쳐 주세요.' });
    await send('Page.navigate', { url: `${fx.link}` });
    await sleep(2500);
    await evaluate(`location.hash = '#project/${project.id}/intake'`);
    await sleep(1800);
    let s = await probe();
    expect(`three modes, none chosen, start closed ${label}`, s.pressed === null && s.start === false && /혼자/.test(s.text) && /실행 \+ 리뷰/.test(s.text)
      && /총괄 \+ 실행 \+ 리뷰/.test(s.text));
    expect(`setup card: no overflow, touch targets ${label}`, !s.overflow && !s.small.length, JSON.stringify([s.overflow, s.small]));
    await shot('1-no-mode');
    await evaluate(`(() => { const s = document.querySelector('[data-setup-field="provider"]'); s.value = 'claude'; s.dispatchEvent(new Event('change', { ` +
      `bubbles: true })); })()`);
    await sleep(500);
    await evaluate(`(() => { const m = document.querySelector('[data-setup-field="model"]'); m.value = 'opus'; m.dispatchEvent(new Event('change', { ` +
      `bubbles: true })); })()`);
    await setValue('[data-setup-field="folder"]', '/tmp');
    await click('[data-setup-workmode="review"]');
    await sleep(600);
    s = await probe();
    expect(`review fills a reviewer row only, with a default provider, and the start opens ${label}`, s.pressed === '실행 + 리뷰' && s.rows.join() === 'reviewer'
      && Boolean(s.reviewer) && s.start === true,
      JSON.stringify([s.pressed, s.rows, s.reviewer, s.start]));
    await shot('2-review');
    await click('[data-setup-workmode="lead"]');
    await sleep(600);
    s = await probe();
    expect(`lead adds the executor row of the lead's provider with the actor model ${label}`, s.rows.join() === 'worker,reviewer' && s.worker === 'claude'
      && s.workerModel === 'sonnet',
      JSON.stringify([s.rows, s.worker, s.workerModel]));
    expect(`an agent that cannot be used is disabled with its reason ${label}`, s.disabledOption.length === 0
      || s.disabledOption.every(t => /쓸 수 없음/.test(t)), JSON.stringify(s.disabledOption));
    expect(`lead mode: no overflow, touch targets ${label}`, !s.overflow && !s.small.length, JSON.stringify([s.overflow, s.small]));
    await shot('3-lead');
    await click('[data-setup-workmode="solo"]');
    await sleep(400);
    s = await probe();
    expect(`solo needs no rows and the start stays open ${label}`, s.rows.length === 0 && s.start === true);
    await shot('4-solo');
  } finally {
    await fx.close();
  }
}
if (failures.length) {
  console.log(`\n${failures.length}개 실패`);
  process.exit(1);
}
console.log('\n모두 통과');
