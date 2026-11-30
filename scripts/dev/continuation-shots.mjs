// WO-17 A: 실제 앱을 격리 fixture에서 조작한다. 모든 모델/자원 상태는 가짜이며 외부 실행은 하지 않는다.
import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { openFixture, sleep } from './ui-fixture.mjs';
const repo = path.resolve(process.argv[2] || '.'), out = path.resolve(process.argv[3] || 'artifacts/continuation-ux');
await mkdir(out, { recursive: true });
const sample = '# 판정 품질 점검 — 예시 백로그\n완료: 기존 14건 판독과 코드 검토.\n보류: 새 실험. 현재 GPU 사용 금지.\n다음: 근거와 파일 버전을 확인하고 목표를 함께 정한다.\n실험 재개 시 별도 승인, 최대 14회, 재시도 0회.\n';
const samplePath = path.join(out, 'example-backlog.md');
await writeFile(samplePath, sample);
const failures = [], shots = [];
let checks = 0;
const expect = (name, ok, detail = '') => {
  checks++;
  console.log(`${ok ? 'PASS' : 'FAIL'} ${name}${ok ? '' : ` ${detail}`}`);
  if (!ok) failures.push(name);
};
for (const [label, size] of [['desktop-1280', { width: 1280, height: 900 }], ['mobile-390', { width: 390, height: 844, mobile: true }],
  ['mobile-360', { width: 360, height: 780, mobile: true }]]) {
  const fx = await openFixture({ repo, ...size });
  const { store, engine, evaluate, send, setValue, click } = fx;
  try {
    engine.dataDir = fx.dir;
    fx.controller.scheduler.change(state => {
      for (const resource of state.resources) if (resource.kind === 'gpu') { resource.nodeId='ubuntu-example';resource.name='Ubuntu GPU · 예시'; }
    });
    fx.fake.settleRequests();
    const project = store.all('projects')[0], run = store.all('runs').find(r => r.projectId === project.id);
    for (const r of store.all('runs')) if (r.id !== run.id) store.purge('runs', r.id);
    project.name = '예시 · 판정 품질 점검 이어가기';
    project.intake = { status: 'confirmed', requirement: '기존 판독과 검토 근거를 확인하고, 보류된 실험의 다음 목표를 정합니다. GPU는 사용하지 않습니다.',
      spec: { outcome: '근거와 제약이 확인된 다음 작업 계획' }, sources: {}, questions: [], firstGoals: [], goalChoices: [], folder: fx.dir };
    store.put('projects', project);
    Object.assign(run, { status: 'waiting_result', goal: '예시 · 기존 검토 근거 확인', reason: '실행 담당이 문서를 확인하는 예시입니다.',
      startedAt: Date.now() - 120000, workerId: store.all('sessions')[1].id, iteration: 1 });
    store.put('runs', run);
    for (const [i, session] of store.all('sessions').entries()) {
      session.name = ['Mac 총괄 · 예시', 'Mac 실행 · 예시', '리뷰 · 예시'][i];
      session.state = i === 1 ? 'working' : 'idle';
      session.interface = i === 0 ? 'app' : 'cli';
      store.put('sessions', session);
    }
    store.put('deliveries', { id: 'example-reading', runId: run.id, sessionId: run.workerId, status: 'running', kind: 'work', createdAt: Date.now(),
      body: '예시: 문서 근거 확인. 실제 GPU/모델 실행 없음.' });
    const shot = async name => {
      await evaluate(`document.getElementById('toast').hidden=true; window.scrollTo(0,0)`);
      const result = await send('Page.captureScreenshot', { format: 'png', captureBeyondViewport: true });
      const file = path.join(out, `${name}-v2-${label}.png`);
      await writeFile(file, Buffer.from(result.result.data, 'base64'));
      shots.push(file);
      console.log(`SHOT ${file}`);
    };
    const layout = async name => {
      const result = await evaluate(`({overflow:document.documentElement.scrollWidth>innerWidth, width:innerWidth,
        small:[...document.querySelectorAll('.view:not([hidden]) button,.view:not([hidden]) summary')]
          .filter(e=>e.checkVisibility()&&e.getBoundingClientRect().height<43).map(e=>e.textContent.trim().slice(0,30))})`);
      expect(`${label} ${name} no overflow`, !result.overflow, JSON.stringify(result));
      expect(`${label} ${name} touch targets`, !size.mobile || !result.small.length, JSON.stringify(result.small));
    };
    await send('Page.navigate', { url: fx.link });
    await sleep(1800);
    expect(`${label} home entry visible during active work`, await evaluate(`!document.getElementById('home-quick').hidden`));
    expect(`${label} one project card`, await evaluate(`document.querySelectorAll('#home-runs [data-project]').length===1`));
    await click('[data-adv="home-attach"]>summary');
    const doc = await send('DOM.getDocument');
    const field = await send('DOM.querySelector', { nodeId: doc.result.root.nodeId, selector: '#home-quick [data-attach-file]' });
    await send('DOM.setFileInputFiles', { nodeId: field.result.nodeId, files: [samplePath] });
    await sleep(300);
    expect(`${label} attachment-only CTA enabled`, await evaluate(`document.getElementById('home-quick-text').value===''&&!document.getElementById('home-quick-start').disabled`));
    // 첨부 상세를 접어도 선택 자료가 요약에 남고 CTA가 보인다.
    await click('[data-adv="home-attach"]>summary');
    expect(`${label} collapsed attachment shows selected name`, await evaluate(`document.querySelector('[data-adv="home-attach"]>summary').textContent.includes('example-backlog.md')`));
    await shot('home');
    await layout('home');
    const before = store.all('projects').length;
    await click('#home-quick-start');
    await sleep(1600);
    const created = store.all('projects').find(p => p.id !== project.id);
    expect(`${label} attachment-only creates one setup project`, Boolean(created) && store.all('projects').length === before + 1);
    expect(`${label} server kept generic request and uploaded source`, created?.intake.requirement.includes('첨부를 바탕으로')
      && created.intake.attachments?.length === 1 && created.intake.attachmentUploads.every(u => u.status === 'uploaded'));
    await setValue('[data-setup-field="provider"]', 'codex');
    await sleep(200);
    await setValue('[data-setup-field="folder"]', '/예시/작업-폴더');
    await sleep(250);
    const old = await evaluate(`document.querySelector('[data-setup-field="folder"]').value`);
    await evaluate(`(async()=>{const {refresh}=await import('/core.js');await refresh()})()`);
    expect(`${label} setup input survives state refresh`, await evaluate(`document.querySelector('[data-setup-field="folder"]').value===${JSON.stringify(old)}`));
    await shot('setup');
    await layout('setup');
    await engine.prepareAttachments(created.id, { uploads: [{ id: 'pending-page-upload', name: '추가근거-예시.md' }] });
    await evaluate(`(async()=>{const {refresh}=await import('/core.js');await refresh()})()`);
    expect(`${label} pending upload disables setup`,
      await evaluate(`document.querySelector('[data-setup]').dataset.setupUploadBlocked==='true'&&document.querySelector('[data-setup-start]').disabled`));
    await click('[data-attach-dismiss]');
    await sleep(300);
    expect(`${label} explicit exclusion resolves pending upload`, store.get('projects',created.id).intake.attachmentUploads.at(-1).status==='excluded');
    await send('Page.reload');
    await sleep(1200);
    expect(`${label} reload keeps one project and its uploaded file`, store.all('projects').length === before + 1
      && store.get('projects', created.id).intake.attachments.length === 1);
    await evaluate(`document.querySelector('[data-open-project]').click()`);
    await sleep(500);
    await evaluate(`document.querySelector('#back-projects').click()`);
    await sleep(250);
    await click(`[data-project="${project.id}"]`);
    await sleep(700);
    expect(`${label} project summary and evidence available`, await evaluate(`!!document.querySelector('#work-summary [data-open-activity]')`));
    expect(`${label} details folded by default`, await evaluate(`!document.getElementById('work-details').open`));
    expect(`${label} truthful app observation limit`, await evaluate(`document.getElementById('work-summary').innerText.includes('회신을 읽은 뒤')`));
    await shot('running');
    await layout('running');
    await click('#work-details>summary');
    await evaluate(`(async()=>{const {ui}=await import('/ui.js');ui.eventSource.onerror()})()`);
    expect(`${label} SSE error marks summary and header`,
      await evaluate(`document.getElementById('work-summary').innerText.includes('연결 확인 필요')&&document.getElementById('connection-status').textContent.includes('재연결')`));
    await evaluate(`(async()=>{const {ui}=await import('/ui.js');ui.eventSource.onopen();const {refresh}=await import('/core.js');await refresh()})()`);
    expect(`${label} details opens`, await evaluate(`document.getElementById('work-details').open`));
    expect(`${label} unique IDs`, await evaluate(`(()=>{const ids=[...document.querySelectorAll('[id]')].map(e=>e.id);return ids.length===new Set(ids).size})()`));
    expect(`${label} no runtime exceptions`, !fx.problems.some(p => !p.startsWith('log:')), JSON.stringify(fx.problems));
    expect(`${label} only known bootstrap/auth and favicon responses`,
      fx.httpResponses.every(r=>(r.status===401&&r.path==='/api/auth')||(r.status===404&&r.path==='/favicon.ico')),JSON.stringify(fx.httpResponses));
  } finally { await fx.close(); }
}
await writeFile(path.join(out, 'checks-v2.json'), JSON.stringify({ checks, failures, shots }, null, 2));
console.log(`RESULT ${shots.length} screenshots, ${failures.length} failures`);
process.exitCode = failures.length ? 1 : 0;
