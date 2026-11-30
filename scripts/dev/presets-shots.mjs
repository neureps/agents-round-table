// 협업 역할 프리셋 화면 증빙(WO-7b): 격리 fixture에서 협업 방식으로 바꾸고 목표 시작 화면의 프리셋(혼자 / 실행 + 리뷰 / 총괄 + 실행 + 리뷰)을
// 실제 클릭으로 고르며 모바일(390x844)로 캡처하고 보내는 요청 내용과 클릭 수를 확인한다. 모델은 부르지 않는다(시작 요청은 페이지 안에서 가로챈다).
// 사용: node scripts/dev/presets-shots.mjs [저장소 폴더=.] [출력 폴더=./presets-shots]   실패가 있으면 종료 코드 1.
import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { openFixture, sleep } from './ui-fixture.mjs';

const repo = path.resolve(process.argv[2] || '.'), out = path.resolve(process.argv[3] || 'presets-shots');
await mkdir(out, { recursive: true });
const failures = [];
const expect = (name, ok, detail = '') => {
  console.log(`${ok ? 'ok  ' : 'FAIL'} ${name}${ok || !detail ? '' : ` — ${detail}`}`);
  if (!ok) failures.push(name);
};
const run = async (label, size) => {
  console.log(`\n== ${label} ${size.width}x${size.height}`);
  const fx = await openFixture({ repo, ...size });
  const { evaluate, send, click, setValue } = fx;
  let clicks = 0;
  const tap = async selector => {
    clicks++;
    const result = await click(selector);
    if (result === 'missing') throw new Error(`누를 곳이 없습니다: ${selector}`);
    await sleep(350);
  };
  const shot = async name => {
    await evaluate(`document.getElementById('toast').hidden = true`);
    const { result } = await send('Page.captureScreenshot', { format: 'png', captureBeyondViewport: true });
    const file = path.join(out, `${name}-${label}.png`);
    await writeFile(file, Buffer.from(result.data, 'base64'));
    console.log(`     ${file}`);
  };
  const info = () => evaluate(`(() => {
    const o = document.getElementById('quick-options');
    const pressed = a => [...o.querySelectorAll('[data-' + a + '][aria-pressed="true"]')].map(b => b.textContent.trim());
    const small = [...o.querySelectorAll('button')].filter(b => b.checkVisibility() && b.getBoundingClientRect().height < 44).length;
    return {
      presets: [...o.querySelectorAll('[data-qs-preset]')].map(b => b.textContent.trim()), preset: pressed('qs-preset')[0],
      reviewer: pressed('qs-reviewer')[0] || null, worker: pressed('qs-worker')[0] || null,
      hasWorkerRow: !!o.querySelector('[data-qs-worker]'), text: o.innerText, start: !document.getElementById('quick-start').disabled,
      overflow: document.documentElement.scrollWidth > innerWidth, small,
      presetsVisible: o.querySelector('[data-qs-preset]')?.checkVisibility() === true
    }; })()`);
  try {
    await send('Page.navigate', { url: fx.link });
    await sleep(2500);
    // 시작 요청은 가로채서 내용만 본다
    await evaluate(`window.__bodies = []; const real = window.fetch; window.fetch = (url, init) => { if (String(url).endsWith('/api/goals/quick')) {
      window.__bodies.push(JSON.parse(init.body)); return Promise.resolve(new Response(JSON.stringify({ run: { id: 'r1' }, project: { id: 'p1' },
        started: false, reason: '시험', notes: [] }),
        { status: 200, headers: { 'Content-Type': 'application/json' } })); } return real(url, init); }; 0`);
    const openCreate = async () => {      // 프로젝트 화면에서 "새 목표"로 들어간다(클릭 수에 넣지 않는다: 어느 방식에서나 같은 길이다)
      await click('[data-view="goals"]');
      await sleep(700);
      if (await evaluate(`!!document.getElementById('back-projects') && !document.getElementById('back-projects').hidden`)) await click('#back-projects');
      await sleep(400);
      await click('[data-project]');
      await sleep(600);
      await click('#new-goal');
      await sleep(1500);
    };
    await openCreate();
    let s = await info();
    expect('general mode: the roles row is hidden, so the quick start is exactly as before', s.presetsVisible === false);
    await setValue('#quick-text', '로그인 오류 문구를 고쳐 주세요');
    await evaluate(`document.getElementById('quick-start').click()`);
    await sleep(600);
    let body = JSON.parse(await evaluate('JSON.stringify(window.__bodies.at(-1))'));
    expect('general mode: the request has no preset (solo)', body.preset === undefined && body.workerIds === undefined
      && body.reviewerProvider === undefined, JSON.stringify(body));
    // 협업 방식: 토글 1 + 프리셋 1 + 시작 1 (문장 입력 1회는 따로 센다)
    clicks = 0;
    await tap('#mode-toggle [data-mode="collaboration"]');
    await openCreate();
    s = await info();
    expect('collaboration: three preset buttons, solo selected by default, no reviewer or executor row yet',
      s.presets.join('|') === '혼자|실행 + 리뷰|총괄 + 실행 + 리뷰' && s.preset === '혼자' && !s.reviewer && !s.hasWorkerRow && s.presetsVisible, JSON.stringify(s.presets));
    await shot('1-solo');
    await tap('[data-qs-preset="review"]');
    s = await info();
    expect('review: the reviewer row appears with a provider that differs from the working agent, and start is allowed', s.preset === '실행 + 리뷰'
      && !!s.reviewer && s.start && !s.hasWorkerRow, JSON.stringify([s.reviewer, s.start]));
    expect('review: no horizontal overflow and every visible button is at least 44px tall', !s.overflow && s.small === 0,
      JSON.stringify([s.overflow, s.small]));
    await shot('2-review');
    await tap('#quick-start');
    body = JSON.parse(await evaluate('JSON.stringify(window.__bodies.at(-1))'));
    expect('review: the request carries preset review and the reviewer provider', body.preset === 'review' && typeof body.reviewerProvider === 'string'
      && body.workerIds === undefined, JSON.stringify(body));
    expect('a collaboration goal starts with 1 text entry and 3 clicks (mode, preset, start)', clicks === 3, String(clicks));
    // 총괄+실행: 후보가 없으면 안내하고 시작할 수 없다
    const staleStatus = await evaluate(`document.getElementById('quick-status').textContent`);
    await tap('[data-qs-preset="lead"]');
    s = await info();
    const clearedStatus = await evaluate(`document.getElementById('quick-status').textContent`);
    expect('the result note of the last attempt is gone as soon as an input (the preset) changes',
      /아직 시작하지 못했습니다/.test(staleStatus) && clearedStatus === '', JSON.stringify([staleStatus, clearedStatus]));
    expect('lead without a candidate: the hint tells how to connect a Codex app agent, and start is not allowed',
      /Codex 앱 에이전트가 없습니다/.test(s.text) && s.start === false && s.hasWorkerRow === false, s.text.slice(0, 160));
    await shot('3-lead-no-worker');
    // 후보가 생기면(다시 열 때) 첫 후보가 고른 상태로 나온다
    const [first] = fx.store.all('sessions');
    const made = await fx.engine.createSession({ provider: 'codex', cwd: first.cwd, mode: 'read-only', name: 'app-worker', role: 'actor' });
    Object.assign(made, { interface: 'app', transport: 'managed', nativeId: 'native-app-worker', connection: 'desktop', state: 'idle' });
    fx.store.put('sessions', made);
    await openCreate();
    s = await info();
    expect('lead with a candidate: the executor row lists it and the first one is chosen, start is allowed', s.hasWorkerRow && s.worker === 'app-worker'
      && s.start, JSON.stringify([s.worker, s.start]));
    await shot('4-lead');
    await evaluate(`document.getElementById('quick-start').click()`);
    await sleep(600);
    body = JSON.parse(await evaluate('JSON.stringify(window.__bodies.at(-1))'));
    expect('lead: the request carries exactly one executor id', body.preset === 'lead' && Array.isArray(body.workerIds) && body.workerIds.length === 1,
      JSON.stringify(body));
    // 앱 서버로 연결된 Codex 세션이 먼저 후보여도 총괄로는 건너뛴다: 막지 않고 경고도 없다(canLead는 맡을 수 있는 후보가 있거나 새로 만들 수 있으면 true)
    const appServer = await fx.engine.createSession({ provider: 'codex', cwd: first.cwd, mode: 'workspace-write', name: 'app-server-codex', role: 'actor' });
    fx.store.put('sessions', { ...fx.engine.session(appServer.id), connection: 'app-server', state: 'idle' });
    await openCreate();
    await tap('[data-qs-preset="lead"]');
    s = await info();
    expect('lead with an app-server session among the candidates: it is skipped as the lead, so no warning and start is allowed',
      !/총괄을 맡을 수 없습니다/.test(s.text) && s.start === true && !s.overflow, s.text.slice(0, 200));
    await shot('5-lead-skips-app-server');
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
