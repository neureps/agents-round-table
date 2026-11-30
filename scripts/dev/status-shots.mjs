// 상태 배지 증빙: 격리 fixture에 여러 상태의 목표와 접수 중 프로젝트를 만들어 프로젝트 화면·홈을 390/360/1280으로 캡처한다. 모델은 부르지 않는다.
// 사용: node scripts/dev/status-shots.mjs [저장소 폴더=.] [출력 폴더=./status-shots]   가로 넘침이나 배지 누락이 있으면 종료 코드 1.
import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { openFixture, sleep } from './ui-fixture.mjs';

const repo = path.resolve(process.argv[2] || '.'), out = path.resolve(process.argv[3] || 'status-shots');
await mkdir(out, { recursive: true });
const failures = [];
const expect = (name, ok, detail = '') => {
  console.log(`${ok ? 'ok  ' : 'FAIL'} ${name}${ok || !detail ? '' : ` — ${detail}`}`);
  if (!ok) failures.push(name);
};
const goal = (engine, projectId, sessionId, over) => {
  const run = { id: `r-${Math.random().toString(36).slice(2, 8)}`, version: 1, goal: '목표', projectId, sessionId, criteria: [], iteration: 1, messages: 0,
    limits: { iterations: 10, durationMs: 3600000, noProgress: 2,
      messages: 30 }, createdAt: Date.now(), startedAt: Date.now() - 60000, status: 'waiting_result',
    reason: '', cwd: '/tmp', ...over };
  engine.store.put('runs', run);
  return run;
};
for (const [label, size] of [['desktop-1280', { width: 1280, height: 800 }], ['mobile-390', { width: 390, height: 844 }], ['mobile-360',
  { width: 360, height: 780 }]]) {
  console.log(`\n== ${label}`);
  const fx = await openFixture({ repo, ...size });
  const { evaluate, send, click, engine } = fx;
  try {
    const session = engine.store.all('sessions')[0];
    const sid = session?.id ?? 'none';
    const running = engine.createProject({ name: '실행 중 프로젝트' }), mixed = engine.createProject({ name: '여러 상태' });
    const intake = engine.createProject({ name: '접수 중' });
    intake.intake = { status: 'asking', questions: [], round: 1, spec: {}, sources: {}, requirement: '앨범 앱' };
    engine.store.put('projects', intake);
    const a = goal(engine, running.id, sid, { goal: '업로드 오류 고치기', status: 'waiting_result' });
    engine.store.put('deliveries', { id: 'dl-1', runId: a.id, sessionId: sid, status: 'running', kind: 'work', createdAt: Date.now(), attempts: [] });
    goal(engine, mixed.id, sid, { goal: '시작 전 목표', status: 'paused', startedAt: null, reason: '검토 후 시작하세요.' });
    goal(engine, mixed.id, sid, { goal: '상한 도달 목표', status: 'limit_reached', reason: '시간 상한에 도달했습니다.' });
    goal(engine, mixed.id, sid, { goal: '완료한 목표', status: 'completed' });
    await send('Page.navigate', { url: fx.link });
    await sleep(2500);
    const shot = async name => {
      await evaluate(`document.getElementById('toast').hidden = true`);
      const { result } = await send('Page.captureScreenshot', { format: 'png', captureBeyondViewport: true });
      const file = path.join(out, `${name}-${label}.png`);
      await writeFile(file, Buffer.from(result.data, 'base64'));
      console.log(`     ${file}`);
    };
    const info = () => evaluate(`({ overflow: document.documentElement.scrollWidth > innerWidth,
      badges: [...document.querySelectorAll('.status-badge')].filter(b => b.offsetParent).map(b => b.innerText.replace(/\\n/g, ' | ')),
      top: document.getElementById('project-status')?.innerText || '' })`);
    await shot('home');
    const home = await info();
    expect(`home badge ${label}`, home.badges.some(t => t.includes('실행 중')), JSON.stringify(home.badges));
    expect(`home no overflow ${label}`, !home.overflow);
    for (const [project, want] of [[running, '실행 중'], [mixed, '멈춤'], [intake, '총괄이 질문 준비 중']]) {
      await click('[data-view="goals"]');
      await sleep(500);
      const back = await evaluate(`!document.getElementById('back-projects').hidden`);
      if (back) await click('#back-projects');
      await sleep(500);
      await click(`[data-project="${project.id}"]`);
      await sleep(900);
      const seen = await info();
      expect(`${project.name} top badge ${label}`, seen.top.includes(want), seen.top);
      expect(`${project.name} no overflow ${label}`, !seen.overflow);
      await shot(`project-${project.id.slice(0, 4)}`);
      const buttons = await evaluate(`({ stop: !document.getElementById('stop-project').hidden, del: !document.getElementById('delete-project').hidden })`);
      if (project === running) expect(`running project shows 중지, not 지우기 ${label}`, buttons.stop && !buttons.del, JSON.stringify(buttons));
      if (project === mixed) {
        expect(`idle project shows 지우기 ${label}`, buttons.del && !buttons.stop, JSON.stringify(buttons));
        await click('#delete-project');
        await sleep(900);
        const text = await evaluate(`document.getElementById('delete-project').textContent`);
        expect(`delete asks once more ${label}`, text.includes('한 번 더'), text + ' / toast: ' + await evaluate(`document.getElementById('toast').textContent`));
        expect(`armed delete does not overflow ${label}`, !(await info()).overflow);
        await shot(`delete-armed-${project.id.slice(0, 4)}`);
      }
    }
  } finally {
    await fx.close();
  }
}
process.exit(failures.length ? 1 : 0);
