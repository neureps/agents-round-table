// 시간표 맨 위 두 줄 증빙(WO-7c): 격리 fixture에서 시간표 화면을 열어 "지금 쓸 수 있나 / 다음 차례"가 맨 위에 나오고 나머지는 접혀 있는지,
// 하드웨어가 비었을 때·사용 중일 때(내 목표 포함)·접힘을 열었을 때를 모바일 폭(390·360)으로 캡처하고 가로 넘침을 확인한다. 모델은 부르지 않는다.
// 사용: node scripts/dev/timetable-shots.mjs [저장소 폴더=.] [출력 폴더=./timetable-shots]   실패가 있으면 종료 코드 1.
import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { openFixture, sleep } from './ui-fixture.mjs';

const repo = path.resolve(process.argv[2] || '.'), out = path.resolve(process.argv[3] || 'timetable-shots');
await mkdir(out, { recursive: true });
const failures = [];
const expect = (name, ok, detail = '') => {
  console.log(`${ok ? 'ok  ' : 'FAIL'} ${name}${ok || !detail ? '' : ` — ${detail}`}`);
  if (!ok) failures.push(name);
};
const open = async (fx, label, scenario, mutate) => {
  const { evaluate, send, click } = fx;
  const shot = async name => {
    await evaluate(`document.getElementById('toast').hidden = true`);
    const { result } = await send('Page.captureScreenshot', { format: 'png', captureBeyondViewport: true });
    const file = path.join(out, `${name}-${label}.png`);
    await writeFile(file, Buffer.from(result.data, 'base64'));
    console.log(`     ${file}`);
  };
  await mutate?.();
  await send('Page.navigate', { url: fx.link });
  await sleep(2500);
  await click('[data-view="timetable"]');
  await sleep(1800);
  const info = () => evaluate(`(() => { const now = document.getElementById('timetable-now'), fold = document.getElementById('timetable-detail');
    return { lines: [...now.querySelectorAll('.tt-now-line')].map(l => l.innerText.replace(/\\s+/g, ' ').trim()), text: now.innerText,
      empty: !!now.querySelector('[data-view="devices"]'),
      folded: fold.open === false, foldHasCards: !!fold.querySelector('.hardware-card'),
      nowAboveFold: now.getBoundingClientRect().top < fold.getBoundingClientRect().top,
      overflow: document.documentElement.scrollWidth > innerWidth,
      small: [...now.querySelectorAll('button')].filter(b => b.getBoundingClientRect().height < 44).length }; })()`);
  return { info, shot, scenario };
};
const run = async (label, size) => {
  console.log(`\n== ${label} ${size.width}x${size.height}`);
  // 1) 비어 있음 + 나중 수동 예약
  let fx = await openFixture({ repo, ...size });
  try {
    const t = await open(fx, label, 'free');
    let s = await t.info();
    expect('free: two lines, the first says usable (with the later manual window), the second says it can be reserved now',
      s.lines.length === 2 && /지금 쓸 수 있나.*쓸 수 있음/.test(s.lines[0]) && /에 예약 있음/.test(s.lines[0])
      && /다음 차례.*바로 예약할 수 있습니다/.test(s.lines[1]), JSON.stringify(s.lines));
    expect('free: the rest is folded (closed), above the fold are the two lines only, no overflow', s.folded && s.nowAboveFold && !s.overflow
      && s.foldHasCards, JSON.stringify(s));
    await t.shot('1-free');
    await fx.evaluate(`document.getElementById('timetable-detail').open = true`);
    await sleep(300);
    s = await t.info();
    expect('folded section opened: the hardware cards are there and nothing overflows', s.foldHasCards && !s.overflow, JSON.stringify(s));
    await t.shot('2-free-open');
    expect('no page errors', fx.problems.filter(p => !p.startsWith('log: Failed to load resource')).length === 0, fx.problems.join(' | '));
  } finally {
    await fx.close();
  }
  // 2) 내 목표가 사용 중
  fx = await openFixture({ repo, ...size });
  try {
    const gpu = fx.controller.scheduler.snapshot().resources.find(r => r.shared === true);
    const run = fx.store.all('runs')[0];
    const agent = { kind: 'agent', nodeId: fx.controller.nodeId, sessionId: 'native-agent-0' };
    const t = await open(fx, label, 'busy', () => {
      const reservation = fx.controller.scheduler.reserve(agent,
        { requestId: 'shots-1', resourceId: gpu.id, taskId: run.id, purpose: '학습', startAt: Date.now(), durationMs: 45 * 60000 });
      fx.controller.scheduler.start(agent, reservation.id, 'exec-shots');
    });
    const s = await t.info();
    expect('busy with my goal: usage until a time in the first line, and "my agent is using it" in the second',
      /사용 중 — \d\d:\d\d까지/.test(s.lines[0] || '') && /내 에이전트가 .*쓰는 중입니다/.test(s.lines[1] || ''), JSON.stringify(s.lines));
    expect('busy: folded and no overflow', s.folded && !s.overflow, JSON.stringify(s));
    await t.shot('3-busy-mine');
  } finally {
    await fx.close();
  }
  // 3) 공유 하드웨어 없음
  fx = await openFixture({ repo, ...size });
  try {
    const gpu = fx.controller.scheduler.snapshot().resources.find(r => r.shared === true);
    for (const block of fx.controller.scheduler.snapshot().blocks || []) fx.controller.timetable.cancel(block.id);
    const t = await open(fx, label, 'empty', () => fx.controller.sharedHardware.share(gpu.id, false, 'Mac'));
    const s = await t.info();
    expect('no shared hardware: one line and a button to the devices screen (44px), no two-line summary', s.empty && /공유 하드웨어가 없습니다/.test(s.text)
      && s.small === 0 && !/지금 쓸 수 있나/.test(s.text), JSON.stringify(s));
    await t.shot('4-empty');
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
process.exit(failures.length ? 1 : 0);
