// 승인 피로 줄이기 증빙(WO-12d): 같은 전달의 허가 요청 3건이 결정함에 카드 하나로 묶이고(선택 허용·모두 허용·모두 거절, 요청별 항상 허용), 허용된 접근 카드의
// 「자동 허용 명령」(항목 끄기·직접 추가)이 동작하는 모습을 390/360/1280으로 캡처하고 가로 넘침과 터치 대상 44px를 확인한다. 모델은 부르지 않는다.
// 사용법: node scripts/dev/approval-shots.mjs [저장소 폴더=.] [출력 폴더=./approval-shots]   실패가 있으면 종료 코드 1.
import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { openFixture, sleep } from './ui-fixture.mjs';
import { TOOL_METHOD } from '../../src/agents/approvals.js';

const repo = path.resolve(process.argv[2] || '.'), out = path.resolve(process.argv[3] || 'approval-shots');
await mkdir(out, { recursive: true });
const failures = [];
const expect = (name, ok, detail = '') => {
  console.log(`${ok ? 'ok  ' : 'FAIL'} ${name}${ok || !detail ? '' : ` — ${detail}`}`);
  if (!ok) failures.push(name);
};
const sizes = [['desktop-1280', { width: 1280, height: 800 }], ['mobile-390', { width: 390, height: 844, mobile: true }], ['mobile-360',
  { width: 360, height: 780, mobile: true }]];
for (const [label, size] of sizes) {
  console.log(`\n== ${label}`);
  const fx = await openFixture({ repo, ...size });
  const { evaluate, send, click, setValue, engine } = fx;
  try {
    const base = engine.store.all('sessions')[0];
    const session = await engine.createSession({ provider: 'claude', cwd: base.cwd, mode: 'workspace-write', name: '실행 담당' });
    engine.dataDir = fx.dir;
    const project = engine.createProject({ name: 'Weave' });
    const run = await engine.createRun({ sessionId: session.id, projectId: project.id, decisionFlow: false, goal: '업로드 오류 고치기',
      criteria: [{ label: 'proof', type: 'file', path: 'proof.txt' }] });
    const ask = (command, tool = 'Bash') => engine.approvals.request({ runId: run.id, deliveryId: 'd-shot', sessionId: session.id, method: TOOL_METHOD,
      params: { tool, command, cwd: session.cwd, always: tool === 'Bash' } });
    const requests = [ask('npm run build -- --mode production'), ask('{"content":"…","file_path":"src/upload.js"}', 'Write'), ask('ls -la src')];
    const shot = async name => {
      await evaluate(`document.getElementById('toast').hidden = true`);
      const { result } = await send('Page.captureScreenshot', { format: 'png', captureBeyondViewport: true });
      const file = path.join(out, `${name}-${label}.png`);
      await writeFile(file, Buffer.from(result.data, 'base64'));
      console.log(`     ${file}`);
    };
    await send('Page.navigate', { url: fx.link });
    await sleep(2500);
    await click('#decision-bell');
    await sleep(1200);
    const sheet = () => evaluate(`(() => { const mobile = innerWidth < 721, root = document.getElementById('decision-sheet') || document.body;
      const cards = [...document.querySelectorAll('[data-decision-card^="approvalgroup:"]')];
      const small = [...document.querySelectorAll('[data-decision-card^="approvalgroup:"] button')].filter(b => mobile && b.offsetParent
        && b.getBoundingClientRect().height < 43).map(b => b.textContent.trim());
      return { cards: cards.length, text: cards.map(c => c.innerText).join('\\n'), overflow: document.documentElement.scrollWidth > innerWidth, small,
        root: !!root }; })()`);
    const first = await sheet();
    expect(`three requests of one delivery are one card ${label}`, first.cards === 1 && /실행 허가 3건/.test(first.text),
      JSON.stringify([first.cards, first.text.slice(0, 120)]));
    expect(`all commands and the three buttons show ${label}`, /npm run build/.test(first.text) && /ls -la src/.test(first.text)
      && /선택 허용/.test(first.text) && /모두 허용/.test(first.text) && /모두 거절/.test(first.text));
    expect(`no overflow, touch targets 44px ${label}`, !first.overflow && !first.small.length, JSON.stringify([first.overflow, first.small]));
    await shot('1-group');
    await click('[data-group-pick]');
    await sleep(200);
    await click('[data-decision-option="accept_selected"]');
    await sleep(1500);
    const settled = await Promise.race([Promise.all(requests.map(r => r.answer)), sleep(1500).then(() => null)]);
    expect(`select-allow accepts the picked one (1 pick + 1 click) and declines the rest ${label}`,
      JSON.stringify(settled) === JSON.stringify(['accept', 'decline', 'decline']), JSON.stringify(settled));
    const after = await sheet();
    expect(`the card is gone afterwards ${label}`, after.cards === 0, String(after.cards));
    await shot('2-answered');
    await evaluate(`document.getElementById('decision-sheet')?.querySelector('[data-sheet-close]')?.click()`);
    await click('[data-view="goals"]');
    await sleep(1000);
    await click(`[data-project="${project.id}"]`);
    await sleep(2500);
    await evaluate(`document.querySelector('[data-adv="safe-cmds"]').open = true`);
    await sleep(300);
    const card = () => evaluate(`(() => { const mobile = innerWidth < 721, root = document.getElementById('access-card');
      const small = [...root.querySelectorAll('button')].filter(b => mobile && b.offsetParent
        && b.getBoundingClientRect().height < 43).map(b => b.textContent.trim());
      const wide = [...root.querySelectorAll('.safe-group, .safe-item, .safe-item .hint')].filter(e => e.getBoundingClientRect().right > innerWidth
        + 0.5).length;
      return { wide, text: root.innerText, overflow: document.documentElement.scrollWidth > innerWidth || root.scrollWidth > root.clientWidth + 1,
        small }; })()`);
    let c = await card();
    expect(`the safe-command section lists the default set and is on ${label}`, /자동 허용 명령 · 켜짐/.test(c.text) && /git status/.test(c.text)
      && /mkdir/.test(c.text));
    expect(`safe section: no overflow, touch targets ${label}`, !c.overflow && !c.small.length, JSON.stringify([c.overflow, c.small]));
    expect(`no safe-command group or label sticks out of the screen ${label}`, c.wide === 0, String(c.wide));
    await shot('3-safe-section');
    await evaluate(`document.querySelector('[data-safe-item="cat"]').click()`);
    await sleep(800);
    await setValue('#safe-add-value', 'make lint');
    await evaluate(`document.getElementById('safe-add-form').requestSubmit()`);
    await sleep(1200);
    const view = await engine.safeCommands(project.id);
    expect(`unchecking an item and adding a prefix are saved ${label}`, view.groups.flatMap(g => g.items).find(i => i.id === 'cat').on === false
      && view.extra[0]?.value === 'make lint', JSON.stringify(view.extra));
    c = await card();
    expect(`the added prefix is listed with a remove button ${label}`, /make lint/.test(c.text) && /빼기/.test(c.text));
    await shot('4-safe-changed');
  } finally {
    await fx.close();
  }
}
if (failures.length) {
  console.log(`\n${failures.length}개 실패`);
  process.exit(1);
}
console.log('\n모두 통과');
