// 외부 접속 설정 화면 증빙(WO-6b): 격리 fixture에서 4단계 마법사를 실제 클릭·입력으로 끝까지 진행하며 모바일(390x844)로 캡처하고
// 핵심 요소(입력칸 종류, 비밀번호가 화면에 남지 않음, 실행 버튼 없음, 가로 넘침 없음)를 확인한다. 모델은 부르지 않는다. 임시 데이터 폴더만 쓴다.
// 사용: node scripts/dev/external-shots.mjs [저장소 폴더=.] [출력 폴더=./external-shots]   실패가 있으면 종료 코드 1.
import { mkdir, writeFile, readFile, rm } from 'node:fs/promises';
import path from 'node:path';
import { openFixture, sleep } from './ui-fixture.mjs';

const repo = path.resolve(process.argv[2] || '.'), out = path.resolve(process.argv[3] || 'external-shots');
await mkdir(out, { recursive: true });
const failures = [];
const PASSWORD = 'correct horse battery staple';
const expect = (name, ok, detail = '') => {
  console.log(`${ok ? 'ok  ' : 'FAIL'} ${name}${ok || !detail ? '' : ` — ${detail}`}`);
  if (!ok) failures.push(name);
};
const run = async (label, size) => {
  console.log(`\n== ${label} ${size.width}x${size.height}`);
  const fx = await openFixture({ repo, ...size });
  const { evaluate, send, click, setValue } = fx;
  const shot = async name => {
    await clearToast();
    const { result } = await send('Page.captureScreenshot', { format: 'png', captureBeyondViewport: true });
    const file = path.join(out, `${name}-${label}.png`);
    await writeFile(file, Buffer.from(result.data, 'base64'));
    console.log(`     ${file}`);
  };
  const card = () => evaluate(`(() => { const c = document.getElementById('external-body');
    return { text: c.innerText, html: c.innerHTML, overflow: document.documentElement.scrollWidth > innerWidth || c.scrollWidth > c.clientWidth + 1,
      step: c.querySelector('[aria-current="step"]')?.textContent.trim() || null,
      actions: [...c.querySelectorAll('button')].map(b => b.textContent.trim()),
      error: c.querySelector('[data-ext-error]')?.hidden === false ? c.querySelector('[data-ext-error]').textContent : '' }; })()`);
  const wait = (ms = 900) => sleep(ms);
  const clearToast = () => evaluate(`document.getElementById('toast').hidden = true`);      // 고정 위치 토스트가 카드 위에 겹치지 않게 한다
  try {
    // fixture는 외부 접속이 이미 켜져 있다: 처음 켜는 흐름을 보기 위해 임시 폴더의 설정 파일을 지운다.
    for (const name of ['public.json', 'login.json']) await rm(path.join(fx.external.authDir, name), { force: true });
    await fx.external.refresh();
    await send('Page.navigate', { url: fx.link });
    await wait(2500);
    await click('[data-view="settings"]');
    await wait(1500);
    let c = await card();
    const bar = (c.html.match(/data-ext-step/g) || []).length;
    expect('first look: the wizard opens at step 1 with four step buttons, no horizontal overflow',
      /^1\./.test(c.step || '') && bar === 4 && !c.overflow, JSON.stringify([c.step, c.overflow]));
    const kinds = await evaluate(`(() => { const i = document.querySelector('[data-ext-origin]'); return [i.type, i.inputMode, i.autocomplete]; })()`);
    expect('step 1: the address input is plain text (url keyboard), autocomplete off', kinds.join() === 'text,url,off', kinds.join());
    await shot('1-address');
    // 잘못된 주소: 오류가 칸을 다시 그리지 않고 한 줄로 나온다
    await setValue('[data-ext-origin]', 'http://table.example.com');
    await click('form[data-ext-form="public"] button[type="submit"]');
    await wait();
    c = await card();
    expect('step 1: a bad address shows one error line and stays on step 1',
      /https:\/\/도메인/.test(c.error) && /^1\./.test(c.step), JSON.stringify([c.error, c.step]));
    await setValue('[data-ext-origin]', 'https://table.example.com');
    await click('form[data-ext-form="public"] button[type="submit"]');
    await wait();
    c = await card();
    expect('step 1 → 2 after one save (public.json written)', /^2\./.test(c.step || ''), c.step);
    await shot('2-user');
    const field = await evaluate(`(() => { const i = document.querySelector('[data-ext-password]'); return [i.type, i.autocomplete, i.value]; })()`);
    expect('step 2: the password input is type=password, autocomplete=new-password', field.slice(0, 2).join() === 'password,new-password', field.join());
    // 짧은 비밀번호: 실패해도 입력칸은 비어 있고 화면 어디에도 비밀번호가 없다
    await setValue('[data-ext-username]', 'owner');
    await setValue('[data-ext-password]', 'short-pw');
    await click('form[data-ext-form="user"] button[type="submit"]');
    await wait();
    c = await card();
    const after = await evaluate(`document.querySelector('[data-ext-password]').value`);
    expect('step 2: a too-short password is refused with a message, the input is emptied and not drawn again',
      /12자/.test(c.error) && after === '' && !c.html.includes('short-pw'), JSON.stringify([c.error, after]));
    await setValue('[data-ext-password]', PASSWORD);
    await click('form[data-ext-form="user"] button[type="submit"]');
    await wait(1400);
    c = await card();
    const html = await evaluate('document.documentElement.outerHTML');
    expect('step 2: the user is added (listed by name), the password is nowhere in the page', c.text.includes('owner') && !html.includes(PASSWORD));
    await shot('3-user-added');
    await click('[data-ext="delete"][data-user="owner"]');
    await wait(400);
    c = await card();
    expect('delete asks inline first, and the last user says outside login turns off',
      /외부 로그인이 꺼집니다/.test(c.text) && c.actions.includes('취소'), c.text.slice(0, 160));
    const row = await evaluate(`(() => { const li = document.querySelector('.ext-confirm'), r = li.getBoundingClientRect(), w = innerWidth;
      const whole = b => { const q = b.getBoundingClientRect(); return [b.textContent.trim(), q.left >= 0 && q.right <= w + 0.5 && q.width > 40]; };
      return { fits: r.left >= 0 && r.right <= w, buttons: [...li.querySelectorAll('button')].map(whole) }; })()`);
    expect('delete confirmation row stays inside the screen and both buttons are fully visible',
      row.fits && row.buttons.length === 2 && row.buttons.every(([, whole]) => whole), JSON.stringify(row));
    await shot('4-delete-confirm');
    await click('[data-ext="delete-no"]');
    await wait(400);
    // 단계 3: 준비 파일과 복사용 명령, 실행 버튼은 없다
    await click('[data-ext-step="3"]');
    await wait(400);
    await click('[data-ext="prepare"]');
    await wait(1200);
    c = await card();
    const commands = await evaluate(`[...document.querySelectorAll('.ext-commands code')].map(e => e.textContent)`);
    expect('step 3: commands are shown as code with a copy button each, and no button runs anything',
      commands.length === 3 && commands[0] === 'cloudflared tunnel create roundtable' && (c.html.match(/data-ext-copy/g) || []).length === 3
      && !c.actions.some(a => /실행/.test(a)), JSON.stringify(commands));
    expect('step 3: no horizontal overflow with long commands', !c.overflow);
    await shot('5-prepared');
    // 단계 4
    await click('[data-ext-step="4"]');
    await wait(500);
    c = await card();
    expect('step 4: the checklist shows address, user and tunnel; the phone address is shown',
      /공개 주소/.test(c.text) && /사용자/.test(c.text) && /터널/.test(c.text) && /table\.example\.com/.test(c.text), c.text.slice(0, 200));
    await shot('6-status');
    await click('[data-ext="close"]');
    await wait(500);
    c = await card();
    expect('closed: a summary with the address and user, a change button and an off button',
      /owner/.test(c.text) && c.actions.includes('설정 바꾸기') && c.actions.includes('끄기') && !c.overflow, JSON.stringify(c.actions));
    expect('closed: the address appears once (summary), the detailed diagnosis is folded, and the tunnel warning stays outside the fold',
      (c.text.match(/공개 주소/g) || []).length === 1 && !c.text.includes('자격 파일') && /roundtable 터널이 실행 중이 아닙니다/.test(c.text), c.text.slice(0, 260));
    await shot('7-summary');
    await click('details[data-adv="external-detail"] summary');
    await wait(300);
    c = await card();
    expect('the fold opens and shows the credential file, locks and recent attempts', c.text.includes('자격 파일') && c.text.includes('잠금') && !c.overflow);
    await shot('7b-summary-detail');
    await click('details[data-adv="external-detail"] summary');
    await wait(200);
    await click('[data-ext="turn-off"]');
    await wait(900);
    c = await card();
    expect('turning it off keeps the summary and offers to turn it on again', /끔/.test(c.text) && c.actions.includes('다시 켜기'), c.text.slice(0, 120));
    const files = await readFile(path.join(fx.external.authDir, 'public.json'), 'utf8');
    expect('the saved file keeps the address and only adds enabled:false', JSON.parse(files).enabled === false && JSON.parse(files).publicOrigins.length === 1);
    await shot('8-off');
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
}
console.log(failures.length ? `\n${failures.length}건 실패` : '\n모두 통과');
process.exit(failures.length ? 1 : 0);
