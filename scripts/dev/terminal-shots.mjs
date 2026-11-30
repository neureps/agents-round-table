// 터미널에서 열기 증빙(WO-12b): 에이전트 화면의 버튼, 연 뒤 「터미널 사용 중」과 돌려주기 버튼을 390/360/1280으로 캡처하고 가로 넘침을 확인한다.
// 실제 터미널 창은 열지 않는다(osascript 실행기는 가짜). 모델은 부르지 않는다.
// 사용: node scripts/dev/terminal-shots.mjs [저장소 폴더=.] [출력 폴더=./terminal-shots]   실패가 있으면 종료 코드 1.
import { mkdir, mkdtemp, realpath, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { openFixture, sleep } from './ui-fixture.mjs';

const repo = path.resolve(process.argv[2] || '.'), out = path.resolve(process.argv[3] || 'terminal-shots');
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
    const cwd = await realpath(await mkdtemp(path.join(os.tmpdir(), 'roundtable-term-shot-')));
    const session = await engine.createSession({ provider: 'claude', cwd, mode: 'workspace-write', name: 'claude-앨범' });
    Object.assign(session, { nativeId: '5b0c1a64-8d0d-4f2b-9f2e-00000000c0de', state: 'idle' });
    engine.store.put('sessions', session);
    engine.terminalPlatform = 'darwin';
    engine.terminalRunner = async () => ({ code: 0, stdout: '', stderr: '' });
    await send('Page.navigate', { url: fx.link });
    await sleep(2500);
    await click('[data-view="sessions"]');
    await sleep(900);
    const shot = async name => {
      await evaluate(`document.getElementById('toast').hidden = true`);
      const { result } = await send('Page.captureScreenshot', { format: 'png', captureBeyondViewport: true });
      const file = path.join(out, `${name}-${label}.png`);
      await writeFile(file, Buffer.from(result.data, 'base64'));
      console.log(`     ${file}`);
    };
    const info = () => evaluate(`({ open: !!document.querySelector('[data-terminal-open="${session.id}"]'),
      release: !!document.querySelector('[data-terminal-release="${session.id}"]'),
      overflow: document.documentElement.scrollWidth > innerWidth,
      small: [...document.querySelectorAll('[data-terminal-open="${session.id}"],[data-terminal-release="${session.id}"]')]
        .filter(b => b.getBoundingClientRect().height < 43).length,
      badge: [...document.querySelectorAll('#session-list .session-row')].find(r => r.textContent.includes('claude-앨범'))
        ?.querySelector('.badge')?.textContent })`);
    const before = await info();
    expect(`open button is shown ${label}`, before.open && !before.release, JSON.stringify(before));
    if (size.mobile) expect(`touch target is tall enough ${label}`, before.small === 0);
    await shot('sessions-before');
    await click(`[data-terminal-open="${session.id}"]`);
    await sleep(1500);
    const held = await info();
    expect(`after opening the state reads 터미널 사용 중 ${label}`, held.release && String(held.badge).includes('터미널 사용 중'), JSON.stringify(held));
    expect(`no overflow ${label}`, !held.overflow);
    await shot('sessions-terminal');
    await click(`[data-terminal-release="${session.id}"]`);      // 첫 누름은 「터미널의 CLI를 먼저 끄세요」 확인이다
    await sleep(500);
    const asked = await evaluate(`document.querySelector('[data-terminal-release="${session.id}"]').textContent`);
    expect(`giving back asks to quit the terminal CLI first ${label}`, /먼저 끄세요/.test(asked), asked);
    await shot('sessions-release-confirm');
    await click(`[data-terminal-release="${session.id}"]`);
    await sleep(1500);
    const back = await info();
    expect(`giving back shows the open button again ${label}`, back.open && !back.release, JSON.stringify(back));
  } finally {
    await fx.close();
  }
}
process.exit(failures.length ? 1 : 0);
