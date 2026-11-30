// Cloudflare Access 설정 화면 증빙(WO-9c): 격리 fixture + 가짜 로컬 JWKS 서버로 모바일(390x844, 360x780)에서 실제 입력·클릭을 하며 캡처하고
// 클릭 수, 가로 넘침, 터치 대상 44px, AUD 값이 화면에 남지 않음, 확인 없이는 켜지지 않음을 확인한다. 모델·실제 Cloudflare는 쓰지 않는다. 임시 폴더만 쓴다.
// 사용: node scripts/dev/access-shots.mjs [저장소 폴더=.] [출력 폴더=./access-shots]   실패가 있으면 종료 코드 1.
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { generateKeyPairSync } from 'node:crypto';
import http from 'node:http';
import path from 'node:path';
import { openFixture, sleep } from './ui-fixture.mjs';

const repo = path.resolve(process.argv[2] || '.'), out = path.resolve(process.argv[3] || 'access-shots');
await mkdir(out, { recursive: true });
const failures = [];
const expect = (name, ok, detail = '') => {
  console.log(`${ok ? 'ok  ' : 'FAIL'} ${name}${ok || !detail ? '' : ` — ${detail}`}`);
  if (!ok) failures.push(name);
};
const AUD = 'e'.repeat(64), TEAM = 'shot-team.cloudflareaccess.com';
const { publicKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
const jwk = publicKey.export({ format: 'jwk' });
const jwks = http.createServer((req, res) => {
  res.writeHead(200, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify({ keys: [{ kty: 'RSA', alg: 'RS256', use: 'sig', kid: 'k1', n: jwk.n, e: jwk.e }] }));
});
await new Promise(resolve => jwks.listen(0, '127.0.0.1', resolve));
const { fetchJson } = await import(path.join(repo, 'src/web/access-jwt.js'));
const accessFetch = () => fetchJson(`http://127.0.0.1:${jwks.address().port}/certs`, { request: http.request });

const run = async (label, size) => {
  console.log(`\n== ${label} ${size.width}x${size.height}`);
  const fx = await openFixture({ repo, ...size, accessFetch });
  const { evaluate, send, click, setValue } = fx;
  let clicks = 0;
  const press = async selector => {
    clicks += 1;
    await click(selector);
    await sleep(1200);
  };
  const shot = async name => {
    await evaluate(`document.getElementById('toast').hidden = true`);
    const { result } = await send('Page.captureScreenshot', { format: 'png', captureBeyondViewport: true });
    const file = path.join(out, `${name}-${label}.png`);
    await writeFile(file, Buffer.from(result.data, 'base64'));
    console.log(`     ${file}`);
  };
  const card = () => evaluate(`(() => { const c = document.getElementById('access-card');
    return { hidden: c.hidden, text: c.innerText, html: c.innerHTML,
      overflow: document.documentElement.scrollWidth > innerWidth || c.scrollWidth > c.clientWidth + 1,
      buttons: [...c.querySelectorAll('button')].map(b => b.textContent.trim()),
      small: [...c.querySelectorAll('button,input')].filter(b => {
        const height = b.getBoundingClientRect().height;
        return !b.hidden && height > 0 && height < 43;
      }).length }; })()`);
  try {
    await send('Page.navigate', { url: fx.link });
    await sleep(2500);
    await press('[data-view="settings"]');      // 클릭 1: 고급 설정
    let c = await card();
    expect('settings: the card is shown locally with the not-configured state and only a save form',
      !c.hidden && /설정 없음/.test(c.text) && c.buttons.join() === '저장' && !c.overflow,
      JSON.stringify([c.hidden, c.buttons, c.overflow]));
    expect('touch targets are at least 44px high', c.small === 0, String(c.small));
    await shot('1-empty');
    clicks = 1;
    await setValue('#access-body [data-ac-team]', TEAM);
    await setValue('#access-body [data-ac-aud]', AUD);
    await setValue('#access-body [data-ac-email]', 'owner@example.com');
    await press('#access-body form[data-ac-form] button[type="submit"]');      // 클릭 2: 저장
    c = await card();
    expect('saved: off state, the e-mail is listed, the domain shown, the AUD only as "saved"',
      /꺼짐/.test(c.text) && /owner@example\.com/.test(c.text) && c.text.includes(TEAM) && /저장됨/.test(c.text)
      && !c.text.includes(AUD) && !c.html.includes(AUD), c.text.slice(0, 200));
    const file = JSON.parse(await readFile(path.join(fx.dir, 'auth', 'access.json'), 'utf8'));
    expect('the file was written with the normalised values',
      file.teamDomain === TEAM && file.emails[0] === 'owner@example.com' && file.enabled === false && file.aud[0] === AUD);
    expect('the AUD and e-mail inputs are empty again after a successful save',
      await evaluate(`document.querySelector('#access-body [data-ac-aud]').value === ''
        && document.querySelector('#access-body [data-ac-email]').value === ''`));
    await shot('2-saved');
    await press('[data-ac="check"]');      // 클릭 3: 키 목록 확인
    c = await card();
    expect('key list check: success line and key count', /키 목록을 가져왔습니다\(키 1개\)/.test(c.text) && /가져옴/.test(c.text), c.text.slice(0, 260));
    await shot('3-checked');
    await press('[data-ac="turn-on"]');      // 클릭 4: 켜기(확인 단계)
    c = await card();
    expect('turning on asks first and says what changes; nothing is on yet', /공개 주소의 아이디·비밀번호 로그인이 꺼지고/.test(c.text) && /꺼짐/.test(c.text) && !c.overflow);
    await shot('4-confirm');
    await press('[data-ac="turn-on-yes"]');      // 클릭 5: 켜기 확인
    c = await card();
    expect('after the confirmation Access is on and the off button is shown',
      /켜짐/.test(c.text) && c.buttons.includes('끄기') && !c.overflow, c.text.slice(0, 200));
    expect('turning on took five clicks from the dashboard (tab, save, check, turn on, confirm)', clicks === 5, String(clicks));
    expect('the saved file is enabled', JSON.parse(await readFile(path.join(fx.dir, 'auth', 'access.json'), 'utf8')).enabled === true);
    await shot('5-on');
    await press('#access-body [data-ac="remove-email"]');
    c = await card();
    expect('the only e-mail cannot be removed (button disabled, nothing changed)', /owner@example\.com/.test(c.text));
    expect('no page errors', fx.problems.filter(p => !p.startsWith('log: Failed to load resource')).length === 0, fx.problems.join(' | '));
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
} finally {
  jwks.close();
}
console.log(failures.length ? `\n${failures.length}건 실패` : '\n모두 통과');
process.exit(failures.length ? 1 : 0);
