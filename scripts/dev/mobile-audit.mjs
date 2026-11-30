// 모바일·데스크톱 화면 감사: 격리 fixture에서 화면 27개를 찍고 가로 넘침, 44px 미만 터치 대상, 16px 미만 입력 글꼴, 가로로 넘치는 요소를 센다.
// 사용: node scripts/dev/mobile-audit.mjs <저장소 폴더> <출력 JSON> [너비=390] [높이=844] [스크린샷 폴더]
// 스크린샷 폴더를 주면 화면마다 PNG를 저장한다. 외부 의존성은 없다.
import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { openFixture, sleep } from './ui-fixture.mjs';

const repo = path.resolve(process.argv[2] || '.'), out = process.argv[3];
const width = Number(process.argv[4] || 390), height = Number(process.argv[5] || 844), shots = process.argv[6];
if (!out) throw new Error('사용: node scripts/dev/mobile-audit.mjs <저장소 폴더> <출력 JSON> [너비] [높이] [스크린샷 폴더]');
const fx = await openFixture({ repo, width, height, mobile: true });
const { evaluate, click, send } = fx;
const report = [];
if (shots) await mkdir(shots, { recursive: true });

// 열린 대화상자가 있으면 그 안만, 없으면 화면 전체를 검사한다.
const AUDIT = `(() => {
  const vw = innerWidth, out = { scrollWidth: document.documentElement.scrollWidth, innerWidth: vw, small: [], wide: [], fonts: [] };
  const visible = el => {
    const r = el.getBoundingClientRect(), s = getComputedStyle(el);
    return r.width > 0 && r.height > 0 && s.visibility !== 'hidden' && s.display !== 'none';
  };
  const inScroller = el => {
    for (let p = el.parentElement; p && p !== document.body; p = p.parentElement) {
      const s = getComputedStyle(p);
      if (/(auto|scroll)/.test(s.overflowX) && p.scrollWidth > p.clientWidth + 1) return true;
    }
    return false;
  };
  const scope = document.querySelector('dialog[open]') || document;
  const label = el => (el.id ? '#' + el.id : '') + '.' + String(el.className || '').split(' ')[0] + '<' + el.tagName.toLowerCase() + '>'
    + (el.innerText || el.value || el.getAttribute('aria-label') || '').trim().slice(0, 24);
  for (const el of scope.querySelectorAll('button, a[href], input:not([type=hidden]), select, textarea, summary, [role=button]')) {
    if (!visible(el)) continue;
    let r = el.getBoundingClientRect();
    if (el.matches('input[type=checkbox],input[type=radio]') && el.closest('label')) {
      const lr = el.closest('label').getBoundingClientRect();
      if (lr.width * lr.height > r.width * r.height) r = lr;
    }
    if (r.width < 43.5 || r.height < 43.5) out.small.push(label(el) + ' ' + Math.round(r.width) + 'x' + Math.round(r.height));
    const text = el.matches('input:not([type=checkbox]):not([type=radio]),select,textarea');
    if (text && parseFloat(getComputedStyle(el).fontSize) < 16) out.fonts.push(label(el) + ' ' + getComputedStyle(el).fontSize);
  }
  for (const el of scope.querySelectorAll('body *')) {
    if (!visible(el) || el.closest('.table-scroll,.tt-lane,.tt-timeline')) continue;
    const r = el.getBoundingClientRect();
    if (r.right > vw + 1 && !inScroller(el) && !el.closest('.sidebar')) out.wide.push(label(el) + ' right=' + Math.round(r.right));
  }
  out.small = [...new Set(out.small)];
  out.wide = [...new Set(out.wide)].slice(0, 8);
  out.fonts = [...new Set(out.fonts)];
  return out;
})()`;
let count = 0;
let homeTimetable = null;      // 홈 시간표가 좁은 폭에서 카드 전체 폭에 24시간을 담고 현재 시각 선이 보이는지
const shot = async name => {
  const audit = await evaluate(AUDIT);
  const metrics = (await send('Page.getLayoutMetrics')).result, size = metrics.cssContentSize || metrics.contentSize;
  const clip = { x: 0, y: 0, width, height: Math.min(Math.ceil(size.height), 7000), scale: 1 };
  const file = `${String(++count).padStart(2, '0')}-${name}.png`;
  if (shots) {
    const { result } = await send('Page.captureScreenshot', { format: 'png', captureBeyondViewport: true, clip });
    await writeFile(path.join(shots, file), Buffer.from(result.data, 'base64'));
  }
  report.push({ screen: name, file, ...audit, overflow: audit.scrollWidth > audit.innerWidth });
};
// 알림(토스트)이 맨 아래까지 내린 화면의 버튼·링크·입력과 겹치지 않는지, 그리고 두 줄 안에 들어가는지 본다. 겹친 요소의 수를 센다.
const toastOverlaps = [];
const toastCheck = async name => {
  const result = await evaluate(`(() => {
    const toast = document.getElementById('toast');
    toast.textContent = '한도에 도달: 반복 상한에 도달했습니다. 늘리면: 반복 상한 10회 → 20회 · 이 문장은 일부러 길게 써서 두 줄을 넘기는지 확인합니다 · 두 줄을 넘기면 잘려야 합니다';
    toast.className = 'actionable';
    toast.hidden = false;
    scrollTo(0, document.documentElement.scrollHeight);
    const t = toast.getBoundingClientRect(), line = parseFloat(getComputedStyle(toast).lineHeight), pad = parseFloat(getComputedStyle(toast).paddingTop) * 2;
    const hits = [];
    for (const el of document.querySelectorAll('button, a[href], input:not([type=hidden]), select, textarea, summary')) {
      if (el.closest('#toast') || !el.checkVisibility()) continue;
      const r = el.getBoundingClientRect();
      const overlaps = r.width && r.height && r.left < t.right && r.right > t.left && r.top < t.bottom && r.bottom > t.top;
      if (overlaps) hits.push((el.id || el.className || el.tagName) + ':' + el.textContent.trim().slice(0, 12));
    }
    toast.hidden = true;
    scrollTo(0, 0);
    return { hits, lines: Math.round((t.height - pad) / line), bottomGap: Math.round(innerHeight - t.bottom) };
  })()`);
  toastOverlaps.push({ screen: name, ...result });
};
const closeMenu = () => evaluate(`document.body.classList.remove('menu-open')`);
const DIALOGS = ['session-dialog', 'session-edit-dialog', 'folder-dialog', 'project-dialog', 'review-dialog', 'manual-dialog', 'force-remove-dialog',
  'reset-force-dialog', 'reset-join-dialog', 'reconcile-dialog', 'exit-dialog', 'journal-dialog', 'roles-dialog'];
try {
  await send('Page.navigate', { url: fx.origin + '/' });
  await sleep(1200);
  await shot('login-form');
  await send('Page.navigate', { url: fx.link });
  await sleep(2500);
  await shot('goals-list');
  await toastCheck('goals-list');
  await evaluate(`document.querySelector('#menu-toggle')?.click()`);
  await sleep(400);
  await shot('menu-open');
  await closeMenu();
  await click('[data-project]');
  await sleep(1000);
  await shot('project');
  await click('[data-run]');
  await sleep(1000);
  await evaluate(`document.querySelector('#run-detail')?.scrollIntoView()`);
  await shot('run-detail');
  await click('#back-goals');
  await sleep(500);
  await click('[data-project="unassigned"]');
  await sleep(800);
  await shot('unassigned');
  await click('#back-projects');
  await sleep(500);
  await click('[data-project]');
  await sleep(500);
  await click('#new-goal');
  await sleep(1200);
  await shot('create');
  for (const view of ['sessions', 'settings', 'devices', 'timetable']) {
    await closeMenu();
    if (view === 'timetable') {      // 시간표 탭은 없다: 홈의 시간표에서 넓게 보기로 연다
      await click('[data-view="home"]');
      await sleep(800);
      await shot('home');
      homeTimetable = await evaluate(`(() => { const card = document.querySelector('.home-tt'), lane = card?.querySelector('.tt-lane');
        if (!lane) return { present: false };
        const l = lane.getBoundingClientRect(), n = card.querySelector('.tt-now')?.getBoundingClientRect();
        return { present: true, laneInside: l.left >= 0 && l.right <= innerWidth, laneShare: Math.round(l.width / card.getBoundingClientRect().width * 100),
          nowInside: n ? n.left >= l.left - 1 && n.right <= l.right + 1 && n.right <= innerWidth : null,
          ticks: [...card.querySelectorAll('.tt-tick')].filter(t => t.checkVisibility()).map(t => t.textContent.trim()) }; })()`);
    }
    await click(`[data-view="${view}"]`);
    await sleep(1200);
    await shot(view);
    await toastCheck(view);
  }
  await click('[data-range="week"]');
  await sleep(800);
  await shot('timetable-week');
  fx.fake.setPrepared(false);
  await closeMenu();
  await click('[data-view="devices"]');
  await sleep(1500);
  await shot('devices-host-setup');      // 예약 서버가 꺼진 주관 기기: 원클릭 버튼과 주소 선택
  fx.fake.setPrepared(true);
  fx.seedDecisions();
  await send('Page.reload');
  await sleep(2500);
  await shot('home-with-decisions');      // 결정이 있어도 홈 첫 화면에는 카드 대신 종 버튼 배지만 보인다
  await click('#decision-bell');
  await sleep(500);
  await shot('decisions-sheet');
  await click('#sheet-close');
  await sleep(300);
  for (const id of DIALOGS) {
    await evaluate(`document.getElementById(${JSON.stringify(id)}).showModal()`);
    await sleep(300);
    await shot('dialog-' + id);
    await evaluate(`document.getElementById(${JSON.stringify(id)}).close()`);
  }
} finally {
  await fx.close();
}
const problems = fx.problems;
await writeFile(out, JSON.stringify({ viewport: [width, height], problems, report, toastOverlaps, homeTimetable }, null, 1));
const total = pick => report.filter(pick).length;
console.log(`viewport ${width}x${height}: screens ${report.length}, overflow ${total(r => r.overflow)}, `
  + `screens with small targets ${total(r => r.small.length)}, with wide elements ${total(r => r.wide.length)}, `
  + `small fonts ${total(r => r.fonts.length)}, problems ${problems.length}, toast overlaps ${toastOverlaps.reduce((n, t) => n + t.hits.length, 0)}, `
  + `toast over 2 lines ${toastOverlaps.filter(t => t.lines > 2).length}, home timetable ${JSON.stringify(homeTimetable)}`);
process.exit(0);
