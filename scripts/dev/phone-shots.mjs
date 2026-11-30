// 휴대폰 폭 점검(출시 기준): 결정·승인·접근 카드, 결과 확인 창, 시작 준비, 프로젝트 대화를 390/360으로 찍고 가로 넘침·버튼 겹침·44px 미만·16px 미만 입력을 센다. 모델은 부르지 않는다.
// 사용법: node scripts/dev/phone-shots.mjs [저장소 폴더=.] [출력 폴더=./phone-shots]   실패가 있으면 종료 코드 1.
import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { openFixture, sleep } from './ui-fixture.mjs';
import { TOOL_METHOD } from '../../src/agents/approvals.js';

const repo = path.resolve(process.argv[2] || '.'), out = path.resolve(process.argv[3] || 'phone-shots');
await mkdir(out, { recursive: true });
const failures = [];
const AUDIT = `(() => {
  const scope = document.querySelector('dialog[open]') || document.getElementById('decision-sheet')?.closest(':not([hidden])') || document.body;
  const visible = el => { const r = el.getBoundingClientRect(); return r.width > 0 && r.height > 0 && el.checkVisibility({ visibilityProperty: true }); };
  const name = el => (el.id ? '#' + el.id : String(el.className || el.tagName).split(' ')[0]) + ':' + (el.innerText || el.value || el.getAttribute('aria-label') || el.type || '').trim().slice(0, 20);
  const controls = [...document.querySelectorAll('button, input:not([type=hidden]), select, textarea, summary')].filter(visible)
    .filter(el => { const r = el.getBoundingClientRect(), x = r.left + r.width / 2, y = r.top + r.height / 2; if (x < 0 || y < 0 || x > innerWidth || y > innerHeight) return false; const top = document.elementFromPoint(x, y); return top && (top === el || el.contains(top) || top.contains(el)); });
  const overlap = [];
  for (let i = 0; i < controls.length; i++) for (let j = i + 1; j < controls.length; j++) {
    const a = controls[i], b = controls[j]; if (a.contains(b) || b.contains(a)) continue; if ((a.id === 'sheet-close') !== (b.id === 'sheet-close')) continue; /* 고정 머리말 아래로 스크롤된 단추는 겹침이 아니다 */
    const p = a.getBoundingClientRect(), q = b.getBoundingClientRect();
    if (Math.min(p.right, q.right) - Math.max(p.left, q.left) > 2 && Math.min(p.bottom, q.bottom) - Math.max(p.top, q.top) > 2) overlap.push(name(a) + ' × ' + name(b));
  }
  const small = controls.filter(el => !el.matches('input[type=checkbox],input[type=radio]')).filter(el => { const r = el.getBoundingClientRect(); return r.height < 43.5 || r.width < 43.5; }).map(el => name(el) + ' ' + Math.round(el.getBoundingClientRect().width) + 'x' + Math.round(el.getBoundingClientRect().height));
  const fonts = controls.filter(el => el.matches('input:not([type=checkbox]):not([type=radio]),select,textarea') && parseFloat(getComputedStyle(el).fontSize) < 16).map(el => el.outerHTML.slice(0, 90));
  const wide = [...document.querySelectorAll('body *')].filter(el => visible(el) && el.getBoundingClientRect().right > innerWidth + 1 && !el.closest('.sidebar,.table-scroll,.tt-lane,.tt-timeline,pre')).slice(0, 5).map(name);
  return { overflow: document.documentElement.scrollWidth > innerWidth, overlap: overlap.slice(0, 5), small: [...new Set(small)].slice(0, 8), fonts: [...new Set(fonts)].slice(0, 4), wide };
})()`;
for (const [label, size] of [['390', { width: 390, height: 844, mobile: true }], ['360', { width: 360, height: 800, mobile: true }]]) {
  console.log(`\n== ${label}`);
  const fx = await openFixture({ repo, ...size });
  const { evaluate, send, click, engine } = fx;
  try {
    const base = engine.store.all('sessions')[0];
    const make = async (name, goal, criteria) => { const project = engine.createProject({ name }); const session = await engine.createSession({ provider: 'claude', cwd: base.cwd, mode: 'workspace-write', name: `Claude Code · ${name}`.slice(0, 40) }); const run = await engine.createRun({ sessionId: session.id, projectId: project.id, decisionFlow: false, goal, criteria }); return { project, run }; };
    const finish = (run, status, reason) => engine.store.put('runs', { ...engine.store.get('runs', run.id), status, reason, startedAt: Date.now() - 60000 });
    const a = await make('일별 기온 통계 CLI와 아주 긴 프로젝트 이름 확인용', '업로드 오류를 고치고 테스트를 붙인 뒤 결과를 정리하기', [{ label: '결과를 직접 확인합니다', type: 'manual' }]);
    finish(a.run, 'awaiting_user', '사용자 확인을 기다립니다.');
    const report = '결론: 업로드 오류를 고치고 테스트 15건을 통과시켰습니다. 남은 한계는 아주 긴 파일 이름(very-long-file-name-without-any-space-at-all-0123456789.csv)을 쓰는 경우입니다.\n다음 할 일: 사용자가 결과를 확인합니다.\n상태: 완료';
    engine.store.put('deliveries', { id: 'd-result', runId: a.run.id, projectId: a.project.id, sessionId: a.run.sessionId, kind: 'work', status: 'succeeded', version: 1, iteration: 0, createdAt: Date.now(), finishedAt: Date.now(), result: report });
    engine.store.put('runs', { ...engine.store.get('runs', a.run.id), lastDeliveryId: 'd-result' });
    const b = await make('접근이 필요한 프로젝트', '원격 저장소에 올리기', [{ label: 'proof', type: 'file', path: 'proof.txt' }]);
    finish(b.run, 'blocked', '권한이 없어 막혔습니다.');
    engine.recordAccessGap(b.project.id, engine.store.get('runs', b.run.id), 'phone-shot', [
      { kind: 'readFolder', value: `${base.cwd}/../a-very-long-reference-folder-name/with/many/nested/levels/data` },
      { kind: 'shell', value: 'workFolder' }, { kind: 'network', value: 'https://registry.example.com/some/very/long/path/to/package' },
      { kind: 'allowedCommand', value: '/usr/bin/shasum -a 256 <read>' }]);
    // 결함 108: 홈 「확인하기」 → 결정함의 그 카드 → 허용 버튼이 스크롤 없이 보여야 한다(같은 멈춤 두 건).
    const stops = [];
    for (const name of ['멈춤 첫째 프로젝트', '멈춤 둘째 프로젝트']) {
      const s = await make(name, '이미 만든 커밋을 원격에 올리기', [{ label: 'proof', type: 'file', path: 'proof.txt' }]);
      engine.store.put('runs', { ...engine.store.get('runs', s.run.id), status: 'stopped_hard', hardStop: { id: 'export', why: 'git push', key: 'cmd:git push origin master', phase: 'pre', at: Date.now() } });
      stops.push(s.run.id);
    }
    const c = await make('허가를 기다리는 프로젝트', '테스트를 돌리고 커밋하기', [{ label: 'proof', type: 'file', path: 'proof.txt' }]);
    engine.dataDir = fx.dir;
    engine.approvals.request({ runId: c.run.id, deliveryId: 'd-long', sessionId: c.run.sessionId, method: TOOL_METHOD, params: { tool: 'Bash', cwd: base.cwd, always: true,
      command: 'node --test --test-reporter=spec test/very-long-test-file-name-for-the-phone-layout.test.js && git add -A && git commit -m "업로드 오류 수정과 테스트 추가" && git diff --stat HEAD~1' } });
    engine.startIntakeSetup({ requirement: '작은 할 일 목록 CLI를 만들어 주세요. 추가, 목록, 완료 표시가 되면 됩니다.' });
    let n = 0;
    const shot = async name => {
      await evaluate(`document.getElementById('toast').hidden = true`);
      const audit = await evaluate(AUDIT);
      const file = `${label}-${String(++n).padStart(2, '0')}-${name}.png`;
      const { result } = await send('Page.captureScreenshot', { format: 'png' });
      await writeFile(path.join(out, file), Buffer.from(result.data, 'base64'));
      const bad = audit.overflow || audit.overlap.length || audit.small.length || audit.fonts.length || audit.wide.length;
      console.log(`${bad ? 'FAIL' : 'ok  '} ${file}${bad ? ' ' + JSON.stringify(audit) : ''}`);
      if (bad) failures.push(file);
    };
    const scrollTo = selector => evaluate(`document.querySelector(${JSON.stringify(selector)})?.scrollIntoView({ block: 'center' })`);
    await send('Page.navigate', { url: fx.link }); await sleep(2500);
    await click('[data-view="home"]'); await sleep(1500); await shot('home-todo');
    for (const runId of stops) {
      await evaluate(`(() => { const b = document.querySelector('[data-home-decision^="hardstop:${runId}:"]'); b?.scrollIntoView({ block: 'center' }); b?.click(); })()`); await sleep(900); await shot('hardstop-from-home');
      const seen = await evaluate(`(() => { const b = document.querySelector('#decision-alerts [data-decision-card^="hardstop:${runId}:"] [data-decision-option="allowonce"]'); if (!b) return false; const r = b.getBoundingClientRect(); return r.top >= 0 && r.bottom <= innerHeight && document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2) === b; })()`);
      if (!seen) failures.push(`${label} allow button not on the first screen after the home card`);
      console.log(`${seen ? 'ok  ' : 'FAIL'} allow button visible from the home card`);
      await evaluate(`document.getElementById('decision-sheet')?.querySelector('[data-sheet-close]')?.click()`); await sleep(500);
    }
    await click('#decision-bell'); await sleep(1500); await shot('decisions');
    await scrollTo('[data-decision-card^="approval:"]'); await sleep(300); await shot('approval-card');
    await scrollTo('[data-decision-option="always"]'); await click('[data-decision-option="always"]'); await sleep(300); await shot('approval-armed');
    const armed = await evaluate(`(() => { const b = document.querySelector('[data-decision-option="always"][data-armed="1"]'); return b ? { name: b.innerText, shown: getComputedStyle(b, '::after').content } : null; })()`);
    if (!armed || !armed.name.includes('항상 허용') || !armed.shown.includes('항상 허용')) failures.push(`${label} armed button lost its name: ${JSON.stringify(armed)}`);
    await scrollTo('[data-decision-card^="quietneed:"]'); await sleep(300); await shot('access-card');
    await scrollTo('[data-decision-card^="quietneed:"] [data-decision-option]'); await sleep(300); await shot('access-card-buttons');
    await scrollTo('[data-decision-card*="setup"]'); await sleep(300); await shot('intake-setup-card');
    await evaluate(`document.getElementById('decision-sheet')?.querySelector('[data-sheet-close]')?.click()`); await sleep(500);
    await click('[data-view="home"]'); await sleep(800);
    await scrollTo('[data-manual-decision]'); await evaluate(`document.querySelector('[data-manual-decision]').click()`); await sleep(2000);
    if (!await evaluate(`Boolean(document.querySelector('dialog[open]'))`)) failures.push(`${label} result dialog did not open`);
    await shot('result-confirm');
    await evaluate(`document.querySelectorAll('dialog[open]').forEach(d => d.close())`); await sleep(300);
    await click('[data-view="goals"]'); await sleep(800); await click('#back-projects'); await sleep(500);
    await click(`[data-project="${c.project.id}"]`); await sleep(2000); await shot('project-top');
    await scrollTo('#project-chat-panel textarea'); await sleep(500); await shot('project-chat');
  } finally {
    await fx.close();
  }
}
if (failures.length) { console.log(`\n${failures.join('\n')}\n${failures.length}개 장면에 확인할 것이 있습니다`); process.exit(1); }
console.log('\n모두 통과');
