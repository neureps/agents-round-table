// 참여 기기 화면 증빙(WO-5 ②b): 격리 fixture에서 처음 쓰는 기기·주관 기기·참여 기기(목록 있음/없음/참가 후) 화면을 모바일(390x844)로 캡처하고
// 핵심 요소와 클릭 수를 확인한다. 모델은 부르지 않는다. 연결·참가 요청은 페이지 안의 fetch를 가로채 순서와 내용만 확인한다.
// 사용: node scripts/dev/devices-shots.mjs [저장소 폴더=.] [출력 폴더=./devices-shots]   실패가 있으면 종료 코드 1.
import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { openFixture, sleep } from './ui-fixture.mjs';

const repo = path.resolve(process.argv[2] || '.'), out = path.resolve(process.argv[3] || 'devices-shots');
await mkdir(out, { recursive: true });
const { fingerprint8 } = await import(path.join(repo, 'src/devices/discovery.js'));
const FP = 'ab'.repeat(32);      // 가로챈 probe가 돌려주는 인증서 지문
const failures = [];
const expect = (name, ok, detail = '') => {
  console.log(`${ok ? 'ok  ' : 'FAIL'} ${name}${ok || !detail ? '' : ` — ${detail}`}`);
  if (!ok) failures.push(name);
};
const run = async (label, size) => {
  console.log(`\n== ${label} ${size.width}x${size.height}`);
  const fx = await openFixture({ repo, ...size });
  const { evaluate, send, click } = fx;
  const shot = async name => {
    const { result } = await send('Page.captureScreenshot', { format: 'png', captureBeyondViewport: true });
    const file = path.join(out, `${name}-${label}.png`);
    await writeFile(file, Buffer.from(result.data, 'base64'));
    console.log(`     ${file}`);
  };
  const open = async () => {
    await send('Page.navigate', { url: fx.link });
    await sleep(2500);
    await click('[data-view="devices"]');
    await sleep(1800);
  };
  const info = () => evaluate(`(() => { const shown = id => { const el = document.getElementById(id); return !!el && !el.hidden; };
    return { choice: shown('devices-choice'), identity: shown('devices-identity'), reservations: shown('devices-reservations'), client: shown('devices-client'),
      host: shown('devices-host'), observation: shown('advanced-observation'), lead: document.getElementById('devices-lead').textContent,
      buttons: [...document.querySelectorAll('#devices-choice button')].map(b => b.textContent.trim()),
      found: [...document.querySelectorAll('[data-found]')].map(b => b.dataset.found),
      connect: document.querySelector('[data-join-action="connect-found"]')?.disabled,
      manualOpen: document.querySelector('[data-adv="join-manual"]')?.open === true, overflow: document.documentElement.scrollWidth > innerWidth,
      gpuChecked: [...document.querySelectorAll('[data-share-local]:checked')].length,
      nameInput: !!document.querySelector('#join-name:not([type=hidden])') }; })()`);
  try {
    fx.fake.settleRequests();
    fx.fake.use('idle');
    fx.fake.setPrepared(false);
    fx.controller.configure({ enabled: false });
    fx.fake.setDiscovered([{ address: '192.168.0.7', port: 4321, name: '작업실 Mac', fingerprint8: 'abcd1234', source: 'mdns' },
      { address: '100.101.0.9', port: 4321, name: null, fingerprint8: '1234abcd', source: 'tailscale' }]);
    await open();
    let s = await info();
    const alone = s.choice && !s.identity && !s.reservations && !s.client && !s.host && !s.observation;
    expect('first use: only the two choice buttons (and a short text); nothing else of the screen',
      alone && s.buttons.join('|') === '이 기기를 주관 기기로|다른 주관 기기에 참가', JSON.stringify(s));
    expect('first use: no horizontal overflow', !s.overflow);
    await shot('1-first-use');
    // 참여 기기 경로
    await click('[data-devices-choose="participant"]');
    await sleep(1800);
    s = await info();
    expect('participant: the discovery list comes first, the manual form is folded, host side is gone',
      s.client && !s.host && !s.reservations && s.found.length === 2 && !s.manualOpen, JSON.stringify(s));
    expect('participant: the detected GPU is shared by default', s.gpuChecked >= 1, String(s.gpuChecked));
    const prefilled = await evaluate(`document.getElementById('join-name').value`);
    const platform = await evaluate(`import('/ui.js').then(m => m.ui.state.platform.os)`);
    const expected = platform === 'darwin' ? '이 Mac' : '이 PC';
    expect('participant: the device name is asked once, prefilled for this platform', s.nameInput && prefilled === expected, `${prefilled} / ${expected}`);
    const shown = await evaluate(`[...document.querySelectorAll('[data-share-local]')].map(el => [el.checked, el.checkVisibility()])`);
    expect('participant: the hardware to share is visible between the list and the connect button, the GPU checked by default',
      shown.length > 0 && shown.every(([, visible]) => visible) && shown.some(([checked]) => checked), JSON.stringify(shown));
    const place = await evaluate(`(() => { const top = selector => document.querySelector(selector).getBoundingClientRect().top;
      return top('[data-found]') < top('.share-fieldset') && top('.share-fieldset') < top('[data-join-action="connect-found"]'); })()`);
    expect('participant: order is list, hardware to share, connect button', place === true);
    expect('participant: connect is disabled until one is chosen', s.connect === true);
    await shot('3-participant-list');
    // 연결: 클릭 2(목록에서 고르기, 연결). 전송은 가로채서 순서와 내용을 본다.
    await evaluate(`window.__calls = []; const real = window.fetch; window.fetch = (url, init) => { const path = String(url);
      if (/\\/api\\/join\\/(probe|start)$/.test(path)) { window.__calls.push([path.split('/').pop(), JSON.parse(init.body)]);
        const reply = path.endsWith('probe') ? { fingerprint: '${'ab'.repeat(32)}' } : { phase: 'waiting' };
        return Promise.resolve(new Response(JSON.stringify(reply), { status: 200, headers: { 'Content-Type': 'application/json' } })); }
      return real(url, init); }; 0`);
    await click('[data-found="192.168.0.7:4321"]');
    await sleep(500);
    expect('participant: choosing enables connect', (await info()).connect === false);
    await click('[data-join-action="connect-found"]');
    await sleep(900);
    const calls = JSON.parse(await evaluate('JSON.stringify(window.__calls)'));
    expect('participant: 2 clicks → probe, then (identification mismatch stops it)',
      calls.length === 1 && calls[0][0] === 'probe' && calls[0][1].url === 'https://192.168.0.7:4321', JSON.stringify(calls));
    const toast = await evaluate(`document.getElementById('toast').textContent`);
    expect('participant: a certificate that does not match the advertised identification is refused with a message', toast.includes('다른 인증서'));
    // 식별 표시가 맞는 주관 기기: GPU 체크를 풀고 연결하면 보내는 shared에 GPU가 없고, 다시 찾아 그대로 연결하면 GPU가 들어간다.
    const found = [{ address: '192.168.0.7', port: 4321, name: '작업실 Mac', fingerprint8: fingerprint8(FP), source: 'mdns' }];
    fx.fake.setDiscovered(found);
    await click('[data-join-action="rediscover"]');
    await sleep(1800);
    await evaluate('window.__calls.length = 0');
    await click('[data-found="192.168.0.7:4321"]');
    await sleep(500);
    await evaluate(`document.querySelector('[data-share-local]').click()`);      // 사용자가 GPU 체크를 푼다
    await sleep(200);
    const stillOff = await evaluate(`document.querySelector('[data-share-local]').checked === false`);
    expect('connect: the unchecked GPU stays unchecked after the list is redrawn', stillOff);
    await click('[data-join-action="connect-found"]');
    await sleep(900);
    let sent = JSON.parse(await evaluate('JSON.stringify(window.__calls)'));
    expect('connect: probe then start, and the start body shares nothing when the GPU was unchecked',
      sent.length === 2 && sent[0][0] === 'probe' && sent[1][0] === 'start' && Array.isArray(sent[1][1].shared) && sent[1][1].shared.length === 0
      && sent[1][1].fingerprint === FP && sent[1][1].url === 'https://192.168.0.7:4321' && sent[1][1].name.length > 0, JSON.stringify(sent));
    await click('[data-join-action="rediscover"]');
    await sleep(1800);
    await evaluate('window.__calls.length = 0');
    await click('[data-found="192.168.0.7:4321"]');
    await click('[data-join-action="connect-found"]');
    await sleep(900);
    sent = JSON.parse(await evaluate('JSON.stringify(window.__calls)'));
    expect('connect: untouched, the detected GPU is shared (it was visible and checked)',
      sent.length === 2 && sent[1][0] === 'start' && sent[1][1].shared.length === 1, JSON.stringify(sent));
    // 실패 경로: 찾은 것이 없으면 수동 입력이 열린다
    fx.fake.setDiscovered([]);
    await click('[data-join-action="rediscover"]');
    await sleep(1800);
    s = await info();
    expect('discovery failure: the manual form opens with a hint', s.found.length === 0 && s.manualOpen, JSON.stringify(s));
    await shot('4-participant-none-found');
    // 주관 기기 경로: 처음 화면으로 되돌린 뒤(참여 기기 선택 해제) 버튼 한 번
    await evaluate(`(async () => { const m = await import('/ui.js'); m.ui.devicesChosen = null; })()`);
    fx.fake.use('idle');
    await send('Page.reload');
    await sleep(2500);
    await click('[data-view="devices"]');
    await sleep(1500);
    fx.fake.addRequest();      // 참가 받기가 켜져 있고 요청 한 건이 승인을 기다리는 상태
    await click('[data-join-action="host-setup"]');
    await sleep(1800);
    s = await info();
    expect('host: one click turns it on; the host panel and reservations are shown, the participant form is gone',
      s.host && s.reservations && !s.client && !s.choice, JSON.stringify(s));
    const card = await evaluate(`(() => { const host = document.getElementById('devices-host'), text = host.innerText;
      const order = [...host.querySelectorAll('h2')].map(h => h.textContent.trim());
      const after = document.getElementById('devices-reservations').compareDocumentPosition(host) & Node.DOCUMENT_POSITION_PRECEDING;
      return { hex: /[0-9a-f]{64}/i.test(text), text, order, reservationsAfterHost: Boolean(after),
        requests: host.querySelectorAll('[data-request]').length }; })()`);
    expect('host: no 64-character fingerprint on the card (it is folded once), the name and a short identification mark are there',
      !card.hex && /식별 표시 [0-9a-f]{8}/.test(card.text) && /참가 받는 중/.test(card.text), card.text.slice(0, 200));
    const inOrder = card.order.slice(0, 3).join('|') === '주관 기기|참가 요청|합류한 참여 기기';
    expect('host: order is host card, join requests (one waiting), joined devices, then reservations',
      inOrder && card.requests === 1 && card.reservationsAfterHost, JSON.stringify(card.order));
    await shot('2-host');
    // 참여 기기 참가 후
    fx.fake.use('joined');
    await send('Page.reload');
    await sleep(2500);
    await click('[data-view="devices"]');
    await sleep(1800);
    s = await info();
    expect('joined: only the participant side (state, reconnect, leave)', s.client && !s.host && !s.reservations && !s.choice, JSON.stringify(s));
    await shot('5-participant-joined');
    expect('no page errors', fx.problems.filter(p => !p.startsWith('log: Failed to load resource')).length === 0, fx.problems.join(' | '));
  } finally {
    await fx.close();
  }
};
try {
  await run('mobile-390', { width: 390, height: 844, mobile: true });
} catch (error) {
  failures.push(String(error.stack || error));
  console.error(error);
}
console.log(failures.length ? `\n${failures.length}건 실패` : '\n모두 통과');
process.exit(failures.length ? 1 : 0);
