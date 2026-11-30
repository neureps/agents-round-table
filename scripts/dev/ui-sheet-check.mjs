// 결정함 시트(종 버튼) 동작 확인: 격리 fixture에서 헤드리스 Chrome으로 모바일(390x844)과 데스크톱(1280x900)을 모두 본다.
// 사용: node scripts/dev/ui-sheet-check.mjs [저장소 폴더=.]   실패가 하나라도 있으면 종료 코드 1.
import path from 'node:path';
import { openFixture, sleep } from './ui-fixture.mjs';

const repo = path.resolve(process.argv[2] || '.');
const failures = [];
const expect = (name, ok, detail = '') => {
  console.log(`${ok ? 'ok  ' : 'FAIL'} ${name}${ok || !detail ? '' : ` — ${detail}`}`);
  if (!ok) failures.push(name);
};
const run = async (label, size) => {
  console.log(`\n== ${label} ${size.width}x${size.height}`);
  const fx = await openFixture({ repo, ...size });
  const { evaluate, click, send } = fx;
  const geometry = () => evaluate(`(() => { const r = document.querySelector('.sheet-panel').getBoundingClientRect(); return { top: r.top, bottom: r.bottom, left: r.left, right: r.right,
    width: r.width, height: r.height, vw: innerWidth, vh: innerHeight, scrollable: document.querySelector('.sheet-panel').scrollHeight >= document.querySelector('.sheet-panel').clientHeight,
    bodyOverflow: getComputedStyle(document.body).overflow }; })()`);
  const state = () => evaluate(`({ hidden: document.getElementById('decision-sheet').hidden, expanded: document.getElementById('decision-bell').getAttribute('aria-expanded'),
    cards: [...document.querySelectorAll('[data-decision-card]')].length, label: document.getElementById('decision-bell').getAttribute('aria-label'),
    badge: document.querySelector('.bell-badge').hidden ? '' : document.querySelector('.bell-badge').textContent, empty: document.getElementById('sheet-empty').hidden ? '' : document.getElementById('sheet-empty').textContent })`);
  try {
    await send('Page.navigate', { url: fx.link });
    await sleep(2500);
    let s = await state();
    expect('the bell shows the pending join request as 1 and names it for assistive tech', s.badge === '1' && s.label === '결정 1건', JSON.stringify(s));
    expect('the sheet starts closed', s.hidden === true && s.expanded === 'false');
    const bell = await evaluate(`(() => { const r = document.getElementById('decision-bell').getBoundingClientRect(); return [r.width, r.height]; })()`);
    expect('the bell is a 44px touch target', bell[0] >= 43.5 && bell[1] >= 43.5, JSON.stringify(bell));
    fx.seedDecisions();
    await send('Page.reload');
    await sleep(2500);
    s = await state();
    expect('three decisions: the badge says 3', s.badge === '3' && s.label === '결정 3건', JSON.stringify(s));
    const outside = await evaluate(`[...document.querySelectorAll('[data-decision-card]')].filter(el => !el.closest('#decision-sheet')).length`);
    expect('no decision card is in the page body (the home screen shows a one-line banner)', outside === 0);
    const firstCard = await evaluate(`(() => { const el = document.querySelector('.home-banner'); return el ? el.getBoundingClientRect().top : null; })()`);
    expect('the home banner is visible near the top', firstCard !== null && firstCard < size.height * 0.6, String(firstCard));
    await click('#decision-bell');
    await sleep(300);
    s = await state();
    expect('the bell opens the sheet with the 3 cards', s.hidden === false && s.expanded === 'true' && s.cards === 3, JSON.stringify(s));
    const g = await geometry();
    if (size.mobile) {
      expect('mobile: a bottom sheet, 85% of the height, full width', Math.abs(g.bottom - g.vh) < 2 && Math.abs(g.height - g.vh * 0.85) < 3 && g.width >= g.vw - 1, JSON.stringify(g));
    } else {
      expect('desktop: a panel under the bell, at most 440px wide and 70% high', g.width <= 441 && g.height <= g.vh * 0.7 + 1 && g.top < 80, JSON.stringify(g));
    }
    expect('the page behind does not scroll while the sheet is open', g.bodyOverflow === 'hidden', g.bodyOverflow);
    const key = (type, shift = false) => send('Input.dispatchKeyEvent', { type, key: 'Tab', code: 'Tab', windowsVirtualKeyCode: 9, modifiers: shift ? 8 : 0 });
    const escaped = [];
    for (let i = 0; i < 24; i++) {
      await key('rawKeyDown', i % 8 === 7);
      await key('keyUp', i % 8 === 7);
      const inside = await evaluate(`!!document.activeElement.closest('#decision-sheet')`);
      if (!inside) escaped.push(i);
    }
    expect('Tab and Shift+Tab never leave the open sheet', escaped.length === 0, `left the sheet at presses ${escaped.join(',')}`);
    const inert = await evaluate(`({ main: document.querySelector('main').inert, side: document.querySelector('aside.sidebar').inert })`);
    expect('while open, the page behind (top bar, body, sidebar) is inert', inert.main === true && inert.side === true, JSON.stringify(inert));
    await evaluate(`document.querySelector('.sheet-backdrop').click()`);
    await sleep(200);
    s = await state();
    expect('tapping the backdrop closes it', s.hidden === true && s.expanded === 'false');
    const freed = await evaluate(`({ main: document.querySelector('main').inert, side: document.querySelector('aside.sidebar').inert })`);
    expect('closing releases the inert page', freed.main === false && freed.side === false, JSON.stringify(freed));
    await click('#decision-bell');
    await sleep(200);
    await evaluate(`document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' }))`);
    await sleep(200);
    expect('Escape closes it', (await state()).hidden === true);
    await click('#decision-bell');
    await sleep(200);
    await click('#sheet-close');
    await sleep(200);
    expect('the close button closes it', (await state()).hidden === true);
    await click('[data-open-decisions]');
    await sleep(300);
    expect('"결정 대기 N건" on the home banner opens the same sheet', (await state()).hidden === false);
    await click('#sheet-close');
    const limitId = await evaluate(`[...document.querySelectorAll('[data-decision-card]')].map(el => el.dataset.decisionCard).find(id => id.startsWith('limit:'))`);
    await evaluate(`location.hash = '#decision=' + ${JSON.stringify(fx.push.focusToken(limitId))}`);      // 알림 링크에는 결정 ID가 아니라 서버의 토큰이 들어 있다
    await sleep(700);
    const focused = await evaluate(`({ open: !document.getElementById('decision-sheet').hidden, focused: document.querySelector('.decision-alerts .card.focused')?.dataset.decisionCard, hash: location.hash })`);
    expect('a push link (#decision=<token>) opens the sheet, the server resolves it, the card is highlighted, the hash is cleared',
      focused.open && focused.focused === limitId && focused.hash === '', JSON.stringify(focused));
    // 모두 처리하기: 막힘은 종료를 두 번 눌러 확인, 한도는 늘리기, 합류는 승인
    const press = selector => evaluate(`(() => { const el = document.querySelector(${JSON.stringify(selector)}); if (!el) return 'missing'; el.click(); return 'clicked'; })()`);
    expect('stop asks for a second press', (await press('[data-decision-option="stop"]')) === 'clicked' && (await evaluate(`document.querySelector('[data-decision-option="stop"]')?.dataset.armed`)) === '1');
    await press('[data-decision-option="stop"]');
    await sleep(900);
    await press('[data-decision-option="extend"]');
    await sleep(900);
    s = await state();
    expect('answered cards leave in place and the sheet stays open', s.hidden === false && s.cards === 1 && s.badge === '1', JSON.stringify(s));
    await press('[data-decision-option="approve"]');
    await sleep(900);
    s = await state();
    expect('after the last decision it says everything is done', s.empty === '모두 처리했습니다.' && s.hidden === false && s.badge === '', JSON.stringify(s));
    await sleep(2300);
    expect('and closes itself 2 seconds later', (await state()).hidden === true);
    expect('no script errors', fx.problems.filter(p => p.startsWith('exception:')).length === 0, fx.problems.join(' | '));
  } finally {
    await fx.close();
  }
};
await run('mobile', { width: 390, height: 844, mobile: true });
await run('desktop', { width: 1280, height: 900 });
console.log(failures.length ? `\n${failures.length} FAILED: ${failures.join('; ')}` : '\nall sheet checks passed');
process.exit(failures.length ? 1 : 0);
