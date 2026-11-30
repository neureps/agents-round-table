// 역할 바꾸기 화면 증빙(WO-10e): 격리 fixture에서 프로젝트 화면의 버튼 → 대화상자 → 요청 → 진행 한 줄·목표 상세 인계 접힘을 모바일(390x844, 360x780)로
// 실제 클릭·선택을 하며 캡처하고 클릭 수(버튼 1 + 값 고르기 ≤3 + 바꾸기 1), 가로 넘침, 터치 대상 44px, 기본값 선택을 확인한다. 모델은 부르지 않는다. 임시 폴더만 쓴다.
// 사용: node scripts/dev/roles-shots.mjs [저장소 폴더=.] [출력 폴더=./roles-shots]   실패가 있으면 종료 코드 1.
import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { openFixture, sleep } from './ui-fixture.mjs';

const repo = path.resolve(process.argv[2] || '.'), out = path.resolve(process.argv[3] || 'roles-shots');
await mkdir(out, { recursive: true });
const failures = [];
const expect = (name, ok, detail = '') => {
  console.log(`${ok ? 'ok  ' : 'FAIL'} ${name}${ok || !detail ? '' : ` — ${detail}`}`);
  if (!ok) failures.push(name);
};

const run = async (label, size) => {
  console.log(`\n== ${label} ${size.width}x${size.height}`);
  const fx = await openFixture({ repo, ...size });
  const { evaluate, send, click, setValue, engine } = fx;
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
  try {
    engine.adapters.diagnose = async ({ provider }) => ({ provider, canTest: true, checks: ['installed', 'cwd', 'login', 'auth', 'trust']
      .map(id => ({ id, status: 'ready', ...(id === 'installed' ? { detail: '1.0' } : {}) })) });
    const project = engine.createProject({ name: 'Album' });
    const session = await engine.createSession({ provider: 'codex', cwd: fx.dir, mode: 'workspace-write', role: 'actor', name: 'codex-main' });
    const goal = await engine.createRun({ sessionId: session.id, projectId: project.id, decisionFlow: false, goal: '업로드 오류 고치기',
      criteria: [{ label: 'proof', type: 'file', path: 'proof.txt' }] });
    engine.change(goal.id, 'pause');
    await send('Page.navigate', { url: fx.link });
    await sleep(2500);
    await click('[data-view="goals"]');
    await sleep(1200);
    await click(`[data-project="${project.id}"]`);
    await sleep(1200);
    const screen = () => evaluate(`(() => ({ button: !document.getElementById('change-roles').hidden,
      overflow: document.documentElement.scrollWidth > innerWidth,
      dialog: document.getElementById('roles-dialog').open, body: document.getElementById('roles-body').innerText,
      submitDisabled: document.getElementById('roles-submit').disabled,
      small: [...document.querySelectorAll('#roles-dialog select, #roles-dialog input, #roles-dialog button, #change-roles')]
        .filter(el => { const r = el.getBoundingClientRect(); return r.height > 0 && r.height < 43; }).length,
      panel: document.getElementById('role-change-panel').innerText, status: document.getElementById('roles-status').textContent }))()`);
    let c = await screen();
    expect('project screen: the "역할 바꾸기" button is shown and nothing overflows', c.button && !c.overflow, JSON.stringify(c));
    await shot('1-project');
    clicks = 0;
    await press('#change-roles');      // 클릭 1
    c = await screen();
    expect('dialog: every role starts at "그대로" and the submit button is off until something is chosen',
      c.dialog && c.submitDisabled && /그대로/.test(c.body) && !c.small, JSON.stringify(c));
    await shot('2-dialog');
    await setValue('#roles-body [data-role="lead"][data-field="provider"]', 'claude');      // 값 고르기 1
    clicks += 1;
    await sleep(300);
    c = await screen();
    const model = await evaluate(`(() => { const m = document.querySelector('#roles-body [data-field="model"]');
      return m?.selectedOptions?.[0]?.text || m?.value || ''; })()`);
    expect('choosing Claude shows the model and effort with the defaults filled in, and the submit button is on',
      /opus/i.test(model) && !c.submitDisabled && !c.small,
      JSON.stringify(c));
    await setValue('#roles-body [data-role="note"]', 'Claude로 이어서 진행');
    await shot('3-chosen');
    await press('#roles-submit');      // 클릭 2
    await sleep(1500);
    const done = await evaluate(`(() => ({ open: document.getElementById('roles-dialog').open,
      status: document.getElementById('roles-status').textContent, panel: document.getElementById('role-change-panel').innerText }))()`);
    expect('after the request the dialog closes and the panel says what happened', !done.open && /역할 바꾸기를 마쳤습니다/.test(done.panel), JSON.stringify(done));
    expect('changing a role took 2 clicks plus 1 choice (≤ 1 + 3 + 1 in the plan)', clicks <= 5, String(clicks));
    const changed = engine.run(goal.id);
    expect('the goal now uses a Claude lead and kept its work', engine.session(changed.sessionId).provider === 'claude' && changed.version === 1);
    await shot('4-done');
    await press(`[data-run="${goal.id}"]`);
    const fold = await evaluate(`(() => { const d = document.querySelector('#run-detail .handoff-fold');
      return d ? { text: d.innerText, overflow: document.documentElement.scrollWidth > innerWidth } : null; })()`);
    expect('the goal detail has the hand-over fold with who to whom',
      fold && /인계 · Codex\/공급자 기본 → Claude\/opus/.test(fold.text) && !fold.overflow, JSON.stringify(fold));
    await evaluate(`document.querySelector('#run-detail .handoff-fold').open = true`);
    await shot('5-handoff');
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
