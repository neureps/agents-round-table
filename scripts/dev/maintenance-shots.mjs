// 새 버전 확인·서버 로그 보기 화면 증빙(WO-8b): 격리 fixture + 임시 원격 저장소·임시 클론으로 모바일(390x844, 360x780)에서 실제 클릭을 하며
// 캡처하고 클릭 수, 가로 넘침, 비밀값이 화면에 없음, 업데이트 버튼이 없음을 확인한다. 모델은 부르지 않는다. 임시 폴더만 쓴다.
// 사용: node scripts/dev/maintenance-shots.mjs [저장소 폴더=.] [출력 폴더=./maintenance-shots]   실패가 있으면 종료 코드 1.
import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { spawnSync } from 'node:child_process';
import os from 'node:os';
import path from 'node:path';
import { openFixture, sleep } from './ui-fixture.mjs';

const repo = path.resolve(process.argv[2] || '.'), out = path.resolve(process.argv[3] || 'maintenance-shots');
await mkdir(out, { recursive: true });
const failures = [];
const expect = (name, ok, detail = '') => {
  console.log(`${ok ? 'ok  ' : 'FAIL'} ${name}${ok || !detail ? '' : ` — ${detail}`}`);
  if (!ok) failures.push(name);
};
const git = (cwd, ...args) => {
  const result = spawnSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.com', ...args], { cwd, encoding: 'utf8' });
  if (result.status !== 0) throw new Error(`git ${args.join(' ')}: ${result.stderr}`);
  return result.stdout.trim();
};
const SECRET = 'screenSecretToken424242';
const LOG = [
  'Agent Roundtable http://127.0.0.1:4317', `로그인(5분·1회): http://127.0.0.1:4317/#bootstrap=${SECRET}`,
  `{"event":"request.failed","message":"Authorization: Bearer ${SECRET}"}`, `Cookie: roundtable=${SECRET}`,
  ...Array.from({ length: 40 }, (_, i) => `{"event":"tick","n":${i},"agent":"codex-${i % 3}","path":"/api/goals"}`)
].join('\n') + '\n';

const run = async (label, size) => {
  console.log(`\n== ${label} ${size.width}x${size.height}`);
  const root = await realpath(await mkdtemp(path.join(os.tmpdir(), 'rt-maint-shots-')));
  const bare = path.join(root, 'origin.git'), seed = path.join(root, 'seed'), clone = path.join(root, 'clone');
  await mkdir(seed);
  git(root, 'init', '--bare', '-q', '-b', 'main', bare);
  git(seed, 'init', '-q', '-b', 'main');
  await writeFile(path.join(seed, 'a.txt'), '1\n');
  git(seed, 'add', '-A');
  git(seed, 'commit', '-q', '-m', 'one');
  git(seed, 'remote', 'add', 'origin', bare);
  git(seed, 'push', '-q', 'origin', 'main');
  git(root, 'clone', '-q', bare, clone);
  const fx = await openFixture({ repo, ...size, updateRoot: clone });
  const { evaluate, send, click } = fx;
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
  const card = () => evaluate(`(() => { const c = document.getElementById('maintenance-card');
    return { hidden: c.hidden, text: c.innerText, overflow: document.documentElement.scrollWidth > innerWidth || c.scrollWidth > c.clientWidth + 1,
      buttons: [...c.querySelectorAll('button')].map(b => b.textContent.trim()),
      small: [...c.querySelectorAll('button')].filter(b => { const r = b.getBoundingClientRect(); return r.height < 43; }).length }; })()`);
  try {
    await send('Page.navigate', { url: fx.link });
    await sleep(2500);
    await press('[data-view="settings"]');      // 클릭 1: 고급 설정
    let c = await card();
    expect('settings: the card is shown on the local address with the two read-only buttons',
      !c.hidden && c.buttons.join() === '새 버전 확인,로그 보기' && !c.overflow, JSON.stringify([c.hidden, c.buttons, c.overflow]));
    expect('touch targets are at least 44px high', c.small === 0, String(c.small));
    await shot('1-initial');
    clicks = 1;
    await press('[data-mt="check"]');      // 클릭 2: 새 버전 확인
    c = await card();
    expect('update check on a current clone: "최신", no command', /최신/.test(c.text) && !/roundtable-update/.test(c.text), c.text.slice(0, 160));
    expect('update check took 2 clicks from the dashboard', clicks === 2, String(clicks));
    await shot('2-current');
    await writeFile(path.join(seed, 'a.txt'), '2\n');
    git(seed, 'commit', '-q', '-am', 'two');
    git(seed, 'push', '-q', 'origin', 'main');
    await press('[data-mt="check"]');
    c = await card();
    expect('after a new commit: "새 버전" with a copyable command and the terminal notice, no overflow',
      /새 버전/.test(c.text) && /최신: [0-9a-f]{7}/.test(c.text) && /roundtable-update\.sh COMMIT_HASH/.test(c.text)
      && /두 리뷰/.test(c.text) && /터미널에서 직접/.test(c.text) && !c.overflow, c.text.slice(0, 260));
    expect('and still no button that updates or restarts', !c.buttons.some(b => /업데이트|당기|재시작|pull/.test(b)), c.buttons.join());
    await shot('3-behind');
    git(clone, 'remote', 'set-url', 'origin', path.join(root, 'gone.git'));
    await press('[data-mt="check"]');
    c = await card();
    expect('a dead remote shows "확인 못 함" and no command', /확인 못 함/.test(c.text) && !/roundtable-update/.test(c.text), c.text.slice(0, 200));
    await shot('4-unknown');
    // 로그: 없을 때 → 있을 때(비밀값 가림)
    clicks = 1;
    await press('[data-mt="logs"]');      // 클릭 2: 로그 보기
    c = await card();
    expect('no log file: the journalctl hint', /로그 파일 없음\(systemd면 journalctl --user -u <서비스>로 보세요\)/.test(c.text), c.text.slice(0, 200));
    await shot('5-log-missing');
    await writeFile(path.join(fx.dir, 'server.log'), LOG, { mode: 0o600 });
    await press('[data-mt="logs"]');
    c = await card();
    const page = await evaluate('document.body.innerText');
    expect('the log is shown and the secret value is nowhere on the page',
      /request\.failed/.test(c.text) && !page.includes(SECRET) && /\[redacted\]/.test(c.text),
      c.text.slice(0, 200));
    expect('the log box scrolls inside the card without page overflow', !c.overflow);
    await shot('6-log');
    await press('[data-mt="close-logs"]');
    c = await card();
    expect('close hides the log again', c.buttons.join() === '새 버전 확인,로그 보기' && !/request\.failed/.test(c.text));
    expect('no page errors', fx.problems.filter(p => !p.startsWith('log: Failed to load resource')).length === 0, fx.problems.join(' | '));
  } finally {
    await fx.close();
    await rm(root, { recursive: true, force: true });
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
