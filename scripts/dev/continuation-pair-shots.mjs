// Pair UI in a disposable fixture. No model, SSH or GPU execution.
import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { openFixture, sleep } from './ui-fixture.mjs';
const repo = path.resolve(process.argv[2] || '.'), out = path.resolve(process.argv[3] || 'artifacts/continuation-ux');
await mkdir(out, { recursive: true });
const failures = [], shots = []; let checks = 0;
const expect = (name, ok) => { checks++; console.log(`${ok ? 'PASS' : 'FAIL'} ${name}`); if (!ok) failures.push(name); };
for (const [label, size] of [['desktop-1280', { width: 1280, height: 900 }], ['mobile-390', { width: 390, height: 844, mobile: true }], ['mobile-360', { width: 360, height: 800, mobile: true }]]) {
  const fx = await openFixture({ repo, ...size }), { engine, store, evaluate, send, click } = fx;
  try {
    fx.fake.settleRequests(); engine.dataDir = path.join(fx.dir, 'data');
    for (const run of store.all('runs')) store.purge('runs', run.id);
    for (const p of store.all('projects')) store.purge('projects', p.id);
    const setup = engine.startIntakeSetup({ requirement: '원격 Ubuntu / RTX 0000 환경의 다음 작업을 검토합니다.' });
    await send('Page.navigate', { url: fx.link }); await sleep(1200); await click(`[data-project="${setup.id}"]`); await sleep(300);
    await evaluate(`document.querySelector('[data-open-intake]')?.click()`); await sleep(250);
    expect(`${label} pair recommended by default`, await evaluate(`Boolean(document.querySelector('[data-setup-workmode="pair"][aria-pressed="true"]'))`));
    const shot = async name => {
      await evaluate(`document.getElementById('toast').hidden=true;window.scrollTo(0,0)`); await sleep(120);
      const layout = await evaluate(`({client:document.documentElement.clientWidth,scroll:document.documentElement.scrollWidth,width:innerWidth})`);
      expect(`${label} ${name} viewport`, layout.client === size.width && layout.scroll === size.width && layout.width === size.width);
      const result = await send('Page.captureScreenshot', { format: 'png', captureBeyondViewport: true });
      const png = Buffer.from(result.result.data, 'base64'), file = path.join(out, `${name}-${label}.png`);
      expect(`${label} ${name} PNG width`, png.readUInt32BE(16) === size.width * (size.mobile ? 2 : 1));
      await writeFile(file, png); shots.push(file); console.log('SHOT ' + file);
    };
    await shot('pair-setup-c2');
    store.purge('projects', setup.id);
    const work = path.join(fx.dir, 'work'); await mkdir(work, { recursive: true });
    const p = engine.createProject({ name: '예시 · Mac 총괄·실행 / Ubuntu·RTX 0000' });
    const coordinator = await engine.createSession({ provider: 'codex', cwd: work, mode: 'read-only', role: 'coordinator', name: 'Mac 총괄 · 예시' });
    const actor = await engine.createSession({ provider: 'claude', cwd: work, mode: 'workspace-write', role: 'actor', name: 'Mac 실행 · 예시' });
    for (const s of [coordinator, actor]) engine.markCreatedFor(s.id, p.id);
    p.roles = { preset: 'pair', leadSessionId: coordinator.id, lead: { provider: 'codex' }, worker: { provider: 'claude' } };
    p.intake = { status: 'confirmed', revision: 1, folder: work, requirement: '기존 근거 확인', lead: { sessionId: coordinator.id, provider: 'codex' },
      spec: { done: '기존 결과와 제약 확인', hardware: 'Mac 총괄·실행 / Ubuntu 원격 기기 / RTX 0000 GPU (상태 미확인)',
        constraints: '새 GPU 실험 금지', limits: '실험 14회 · 재시도 0회' }, sources: {}, questions: [], firstGoals: [], goalChoices: [] };
    store.put('projects', p);
    await engine.createRun({ sessionId: actor.id, reviewerId: coordinator.id, coordinatorId: coordinator.id, projectId: p.id,
      goal: '기존 근거 확인', criteria: [{ id: 'actor', type: 'actor', label: '수행 근거' }, { id: 'human', type: 'manual', label: '결과 판단' }] });
    await evaluate(`document.querySelector('[data-view="home"]').click()`); await sleep(250);
    await evaluate(`(async()=>{const{refresh}=await import('/core.js');await refresh()})()`); await click(`[data-project="${p.id}"]`); await sleep(250);
    await evaluate(`const d=document.querySelector('.remote-preparation details');d.open=true`);
    expect(`${label} exact two project sessions`, store.all('sessions').filter(s => s.createdFor === p.id).length === 2);
    expect(`${label} actual role and unknown GPU shown`,
      await evaluate(`(()=>{const t=document.querySelector('.remote-preparation').textContent;return t.includes('읽기 전용 검토·판단')&&t.includes('상태 미확인')&&!t.includes('준비됨')})()`));
    expect(`${label} restrictions visible`, await evaluate(`document.querySelector('.remote-preparation').textContent.includes('금지 또는 보류')`));
    expect(`${label} paused summary offers start action`,
      await evaluate(`document.querySelector('#work-summary').textContent.includes('목표 내용을 확인하고 시작')&&!!document.querySelector('#work-summary [data-run]')`));
    await shot('pair-remote-c2');
    await click('#work-summary [data-run]'); await sleep(150);
    expect(`${label} summary opens existing run start controls`, await evaluate(`document.querySelector('#run-detail')?.hidden===false&&!!document.querySelector('[data-run-action="resume"]')`));
    await click('[data-preparation-access]'); await sleep(150);
    expect(`${label} access link opens project permission fold`, await evaluate(`document.querySelector('#access-card details')?.open===true`));
    expect(`${label} no runtime exceptions`, !fx.problems.some(p => !p.startsWith('log:')));
  } finally { await fx.close(); }
}
await writeFile(path.join(out, 'checks-c2.json'), JSON.stringify({ checks, shots, failures }, null, 2));
console.log(`RESULT ${checks} checks, ${shots.length} screenshots, ${failures.length} failures`);
if (failures.length) process.exitCode = 1;
