// 허용된 접근 카드 증빙(WO-11c): 격리 fixture에서 프로젝트 화면의 카드(허용·제안·지난 기록), 철회(두 번 누름), 직접 추가를 모바일(390x844, 360x780)로
// 실제 클릭을 하며 캡처하고 클릭 수(철회 1+확인 1, 추가 종류 선택 1+입력 1+추가 1), 가로 넘침, 터치 대상 44px를 확인한다. 모델은 부르지 않는다.
// 사용: node scripts/dev/grants-shots.mjs [저장소 폴더=.] [출력 폴더=./grants-shots]   실패가 있으면 종료 코드 1.
import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { openFixture, sleep } from './ui-fixture.mjs';

const repo = path.resolve(process.argv[2] || '.'), out = path.resolve(process.argv[3] || 'grants-shots');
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
  engine.dataDir = fx.dir;
  engine.sshConfigFile = path.join(fx.dir, 'no-ssh-config');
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
  const card = () => evaluate(`(() => { const root = document.getElementById('access-card');
    const visible = [...root.querySelectorAll('button, select, input')].filter(b => b.offsetParent && !b.closest('details:not([open]) > :not(summary)'));
    return { hidden: root.hidden, text: root.innerText, overflow: document.documentElement.scrollWidth > innerWidth || root.scrollWidth > root.clientWidth + 1,
      small: visible.filter(b => b.tagName === 'BUTTON' && b.getBoundingClientRect().height < 43).map(b => b.textContent.trim()) }; })()`);
  try {
    const project = engine.createProject({ name: 'Weave' });
    await engine.addAccessGrant(project.id, { kind: 'ssh', value: 'lab-box' });
    await engine.addAccessGrant(project.id, { kind: 'network' });
    await engine.proposeAccess(project.id, 'ssh gpu-box 에서 학습', 'goal-user');
    const old = await engine.addAccessGrant(project.id, { kind: 'ssh', value: 'old-box' });
    await engine.revokeAccessGrant(project.id, old.grantId);
    await send('Page.navigate', { url: fx.link });
    await sleep(2500);
    await click('[data-view="goals"]');
    await sleep(1000);
    await click(`[data-project="${project.id}"]`);
    await sleep(2500);
    let c = await card();
    expect('the card lists the two granted entries with who and when, one proposal waiting and the history fold',
      !c.hidden && /ssh lab-box/.test(c.text) && /네트워크 전체 접속/.test(c.text) && /허용 여부를 정하지 않은 항목 1건/.test(c.text) && /지난 기록\(1\)/.test(c.text),
      c.text.slice(0, 300));
    expect('card: no overflow, touch targets 44px', !c.overflow && !c.small.length, JSON.stringify([c.overflow, c.small]));
    await shot('1-card');
    clicks = 0;
    await press('[data-grant-revoke]');      // 철회 1
    const grantedNow = async () => (await engine.listAccessGrants(project.id)).filter(g => g.status === 'granted');
    expect('the first press only asks again (nothing is revoked yet)', (await grantedNow()).length === 2);
    await press('[data-grant-revoke]');      // 확인 1
    const left = await grantedNow(), after = await card();
    expect('the second press revokes one entry (2 clicks) and the card follows',
      clicks === 2 && left.length === 1 && !/ssh lab-box/.test(after.text), String(clicks));
    await shot('2-revoked');
    await evaluate(`document.querySelector('[data-adv="grant-add"]').open = true`);
    clicks = 0;
    await setValue('#grant-add-value', 'Gpu-Box');
    clicks += 1;
    await press('#grant-add-form button[type="submit"]');
    const added = (await engine.listAccessGrants(project.id)).find(g => g.value === 'Gpu-Box');
    expect('adding by hand: type the alias and press add (2 steps), stored as typed, granted',
      clicks === 2 && added?.status === 'granted' && added.source === 'manual', JSON.stringify(added));
    await evaluate(`document.querySelector('[data-adv="grant-add"]').open = true`);
    await setValue('#grant-add-kind', 'network');
    await sleep(300);
    const networkShown = await evaluate(`!document.getElementById('grant-add-warning').hidden && document.getElementById('grant-add-alias').hidden`);
    expect('choosing network shows the warning and hides the alias field', networkShown);
    c = await card();
    expect('after the changes: no overflow, touch targets 44px', !c.overflow && !c.small.length, JSON.stringify([c.overflow, c.small]));
    await shot('3-add');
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
