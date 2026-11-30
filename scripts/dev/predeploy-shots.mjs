// 배포 전 화면 확인 자료(모델 호출 없음): 격리 fixture(임시 데이터 폴더, 무작위 포트의 서버, 헤드리스 Chrome)에서 대화 창·결정함·자동 진행 예산을 1440×900과 390×844(라이트)로 찍고,
// 공개 세션(public 흉내)으로 홈·프로젝트·결정함·대화 창을 390 폭으로 찍어 콘솔 오류를 모은다.
// 사용: node scripts/dev/predeploy-shots.mjs [저장소 폴더=.] [출력 폴더]
import { mkdir, writeFile } from 'node:fs/promises';
import http from 'node:http';
import path from 'node:path';
import { openFixture, sleep } from './ui-fixture.mjs';

const repo = path.resolve(process.argv[2] || '.'), out = path.resolve(process.argv[3] || 'predeploy-shots');
await mkdir(out, { recursive: true });
const { id } = await import(path.join(repo, 'src/core/util.js'));
const { newAutopilot } = await import(path.join(repo, 'src/goals/autopilot/common.js'));
const { renderBundleText } = await import(path.join(repo, 'src/goals/chat/proactive.js'));
const listing = [], report = { consoleErrors: {} };

function seedProject(fx) {
  const { engine, store } = fx;
  const lead = store.all('sessions')[0], project = store.all('projects')[0];
  lead.provider = 'claude';lead.model = 'claude-opus-5-5';store.put('sessions', lead);      // 용량 줄 확인용: Claude는 값이 있고 나머지는 확인 불가
  engine.recordCapacity('claude', { windows: [{ type: 'seven_day', label: '주간', used: 0.37, resetsAt: Date.now() + 3 * 86400000, status: 'allowed' }] });
  project.intake = { status: 'confirmed', revision: 1, planApprovalRequired: true, folder: lead.cwd, lead: { sessionId: lead.id, provider: lead.provider }, spec: { outcome: '검색 화면을 만든다(가짜 데이터)' }, sources: {}, questions: [],
    firstGoals: [{ title: '검색 입력 만들기', description: '점검용' }, { title: '결과 목록 만들기', description: '점검용' }], goalChoices: [{ id: id(), index: 0, status: 'proposed' }, { id: id(), index: 1, status: 'proposed' }] };
  project.roles = { preset: 'lead', lead: { provider: lead.provider }, worker: { provider: lead.provider }, leadSessionId: lead.id, workerSessionId: lead.id };
  project.paused = true;
  project.autopilot = project.autopilot?.budget ? project.autopilot : newAutopilot('auto', Date.now());
  store.put('projects', project);
  const now = Date.now();
  const rows = [
    ['user_chat', '1번 보류하고 2번은 b로 해 줘', '1번과 2번을 정리했습니다. 2번은 접근 허용이라 아래 카드의 「적용」을 눌러 주세요.'],
    ['user_chat', '지난 결정 요약해 줘', '계획 승인은 보류됐고 접근 허용 한 건이 남았습니다.']];
  const deliveries = rows.map(([kind, user, answer], i) => {
    const d = { id: id(), kind, projectId: project.id, runId: null, version: 0, sessionId: lead.id, instance: lead.instance, targetRole: 'coordinator', status: 'succeeded', evaluated: true, createdAt: now - 600000 + i * 120000,
      finishedAt: now - 590000 + i * 120000, attempts: [], result: answer, inReplyTo: null, userText: user, actor: { role: 'user', channel: 'local' }, body: '' };
    store.put('deliveries', d);
    engine.recordStream(d.id, { type: 'user', text: user, targetRole: 'coordinator' });
    engine.recordStream(d.id, { type: 'text', text: answer });
    engine.recordStream(d.id, { type: 'tool', tool: 'Bash', target: 'git status --short' });engine.recordStream(d.id, { type: 'tool_result', text: ' M src/app.js', code: 0 });      // 본인 확인을 거친 화면(이 기기·Access 세션)은 명령과 출력을 그대로 본다
    engine.recordStream(d.id, { type: 'final', summary: null, text: answer, exactText: true });
    return d;
  });
  const states = [['pending_click', '「접근 허용 요청」에서 「a) 네트워크 전체 허용」 선택', null, true], ['applied', '「계획 승인」에서 「b) 나중에」 선택', null, false], ['refused', '이미 닫힌 항목에 답하려 함', '그 결정 항목은 지금 열려 있지 않습니다(이미 처리됐거나 바뀌었습니다).', false]];
  states.forEach(([status, summary, reason, needsClick], n) => store.put('meta', { id: `chat-action:${deliveries[0].id}:${n}`, kind: 'chat-action', projectId: project.id, deliveryId: deliveries[0].id, n, type: 'decision',
    summary, userText: rows[0][1], at: now, actor: { role: 'user', channel: 'local' }, status, reason, needsClick, args: { itemId: 'x', option: 'later' } }));
  const items = [{ n: 1, id: `intake:${project.id}:plan`, kind: 'intakeplan', title: '검색 화면 계획', detail: '첫 목표 2개를 승인하면 시작합니다', recommendation: 'later', options: [{ id: 'approve', label: '이 계획으로 진행', text: false }, { id: 'later', label: '나중에', text: false }] },
    { n: 2, id: 'access:demo', kind: 'access', title: '네트워크 접근 허용', detail: '패키지 설치에 필요합니다', recommendation: null, options: [{ id: 'grant', label: '허용', text: false }, { id: 'deny', label: '거절', text: false }] }];
  const parts = { headline: '리뷰가 사용자께 묶어서 확인하라고 했습니다.', stateLine: `${project.name}: 일시정지 · 결정 2건이 기다립니다.`, deferredLine: '미룬 후보: 결과 목록 만들기', footer: '추천대로 하면 1번 b)가 적용됩니다. 「제안대로」 또는 「1번 b」처럼 번호와 글자로 답해 주세요.' };
  const enriched = { summary: '두 건이 사용자의 확인을 기다립니다.', items: [{ n: 1, background: '사양은 확정됐고 계획만 승인되지 않아 멈춰 있습니다(decisions.md 근거).', evidence: ['data/projects/demo/decisions.md'], why: '계획을 먼저 보면 두 번째 목표 순서를 조정할 수 있습니다.' },
    { n: 2, background: '의존성 설치가 막혀 있어 네트워크 접근이 필요합니다.', evidence: ['package.json'], why: '' }] };
  store.put('meta', { id: `chat-bundle:${project.id}:demo:${now}`, kind: 'chat-bundle', projectId: project.id, digest: 'demo', at: now - 900000, status: 'open', trigger: 'review', items, parts, enriched, enrich: 'done', text: renderBundleText(parts, items, enriched) });
  return project;
}

async function openProject(fx, project) {
  const { click, evaluate } = fx;
  await click('[data-view="goals"]');await sleep(600);
  if (await evaluate(`!document.getElementById('back-projects').hidden`)) { await click('#back-projects');await sleep(500); }
  await click(`[data-project="${project.id}"]`);await sleep(1800);
}

for (const [label, size] of process.env.ONLY === 'public' ? [] : [['1440x900', { width: 1440, height: 900 }], ['390x844', { width: 390, height: 844, mobile: true }]]) {
  const fx = await openFixture({ repo, ...size });
  const { send, evaluate, click, problems } = fx;
  const shot = async (name, description, beyond = true) => {
    await evaluate(`document.getElementById('toast') && (document.getElementById('toast').hidden = true)`);
    const { result } = await send('Page.captureScreenshot', { format: 'png', captureBeyondViewport: beyond });
    const file = `${name}-${label}.png`;
    await writeFile(path.join(out, file), Buffer.from(result.data, 'base64'));
    listing.push([file, description]);
  };
  const shotEl = async (name, description, selector, pad = 12) => {
    await evaluate(`document.getElementById('toast') && (document.getElementById('toast').hidden = true)`);
    const rect = await evaluate(`(()=>{const el=document.querySelector(${JSON.stringify(selector)});if(!el)return null;const r=el.getBoundingClientRect();return {x:r.left+scrollX,y:r.top+scrollY,width:r.width,height:r.height}})()`);
    if (!rect) { listing.push([`${name}-${label}.png`, `${description} — 요소를 찾지 못해 건너뜀(${selector})`]);return; }
    const clip = { x: Math.max(0, rect.x - pad), y: Math.max(0, rect.y - pad), width: rect.width + pad * 2, height: rect.height + pad * 2, scale: 1 };
    const { result } = await send('Page.captureScreenshot', { format: 'png', captureBeyondViewport: true, clip });
    const file = `${name}-${label}.png`;
    await writeFile(path.join(out, file), Buffer.from(result.data, 'base64'));
    listing.push([file, description]);
  };
  try {
    const project = seedProject(fx);
    fx.seedDecisions();
    await send('Page.navigate', { url: fx.link });await sleep(2500);
    await openProject(fx, project);
    // 대화 글칸은 높이 상한이 있어 스크롤된다: 맨 위(묶음 카드)와 맨 아래를 화면에 보이는 그대로 각각 찍는다
    await evaluate(`document.querySelector('[data-chat-feed-box]')?.scrollTo(0, 0)`);await sleep(400);
    report[`chat-dom-${label}`] = await evaluate(`({ bundles: document.querySelectorAll('[data-chat-bundle]').length, actions: document.querySelectorAll('[data-chat-actions]').length, buttons: document.querySelectorAll('[data-chat-action-apply]').length, rows: [...document.querySelectorAll('[data-chat-row]')].map(r => r.dataset.chatRow.slice(0, 14)) })`);
    await evaluate(`document.getElementById('project-chat-panel')?.scrollIntoView({block:'start'})`);await sleep(500);
    await shot('chat', '프로젝트 대화 창(글칸 맨 위): 「총괄이 먼저 보냄」 묶음 카드(배경·근거 파일·추천 이유 채움)', false);
    await evaluate(`document.querySelector('[data-chat-actions]')?.scrollIntoView({block:'center'})`);await sleep(400);
    await evaluate(`document.querySelectorAll('.chat-tool details').forEach(d => d.open = true)`);await sleep(300);
    await evaluate(`document.querySelector('.chat-tool')?.scrollIntoView({block:'center'})`);await sleep(400);
    await shot('chat-tool-detail', '프로젝트 대화 창: 실행 상세를 펼친 모습(명령과 마스킹된 출력, 본인 확인을 거친 화면)', false);
    await evaluate(`document.querySelector('.roundtable-seats-inner')?.scrollIntoView({block:'center'})`);await sleep(300);
    await shotEl('seats', '역할 카드: 상태·하는 일·남은 용량(값 없는 공급자는 확인 불가)과 남은 시간 카드', '.roundtable-seats-inner');
    await shot('chat-actions', '프로젝트 대화 창: 지시 카드 세 상태(확인 필요+적용/취소, 적용함, 적용하지 못함)', false);
    await evaluate(`(()=>{const f=document.querySelector('[data-chat-feed-box]');if(f)f.scrollTop=f.scrollHeight;})()`);await sleep(400);
    await shot('chat-end', '프로젝트 대화 창(글칸 맨 아래) 입력칸 쪽', false);
    await click('[data-chat-tab="decisions"]');await sleep(700);
    await evaluate(`document.getElementById('project-chat-panel')?.scrollIntoView({block:'start'})`);await sleep(400);
    await shot('chat-decisions-only', '대화 창의 「결정만 보기」 탭(대화 글은 빠지고 묶음 카드와 지시 카드만)', false);
    // 결정함 패널: 글칸이 필요한 선택지를 눌러 글칸을 연다
    await click('#decision-bell');await sleep(1200);      // 결정함은 종 버튼의 시트다
    const opened = await evaluate(`(()=>{const b=document.querySelector('[data-decision-option][data-text="required"]');if(!b)return 'no-required-option';b.click();const card=b.closest('[data-decision-card]');if(card)card.setAttribute('data-shot','1');return 'opened'})()`);
    await sleep(600);
    report[`decisions-dom-${label}`] = await evaluate(`({ cards: document.querySelectorAll('[data-decision-card]').length, view: document.querySelector('.view:not([hidden])')?.id || null, visibleTextareas: [...document.querySelectorAll('[data-decision-text]')].filter(t => t.offsetParent).length })`);
    await evaluate(`document.querySelector('[data-shot]')?.scrollIntoView({block:'center'})`);await sleep(400);
    await shotEl('decisions', `결정함 패널(${opened}): 결정 카드의 글칸을 연 상태`, '#decision-sheet .sheet-panel', 0);
    await click('[data-sheet-close]');await sleep(500);      // 결정함 시트를 닫는다
    // 자동 진행과 한도: 예산 바꾸기
    await openProject(fx, project);
    const fold = await evaluate(`(()=>{const outer=[...document.querySelectorAll('details > summary')].find(s=>s.textContent.includes('자동 진행과 한도'));if(outer&&!outer.parentElement.open)outer.click();const s=document.querySelector('details[data-k="auto-budget-fold"] > summary');if(!s)return 'missing';s.click();return 'opened'})()`);
    await sleep(600);
    await evaluate(`(()=>{const l=document.querySelector('[data-auto-budget-line]');const box=l?.closest('.card, details.advanced-fold, section')||l?.parentElement;if(box){box.setAttribute('data-shot-ap','1');box.scrollIntoView({block:'center'});}})()`);await sleep(400);
    await shot('autopilot-budget', `자동 진행과 한도: 「예산 바꾸기」 펼친 상태(${fold}), 화면에 보이는 그대로`, false);
    report.consoleErrors[`local-${label}`] = [...problems];
    report[`localHttp-${label}`] = fx.httpResponses.map(r => `${r.status} ${r.path}`);
  } finally { await fx.close(); }
}
// 공개 세션(public 흉내): 요청의 Host·Origin을 공개 주소로 바꿔 보내 서버가 외부 주소 요청으로 보게 하고, 비밀번호로 로그인한다. 390 폭만.
{
  const fx = await openFixture({ repo, width: 390, height: 844, mobile: true, publicHost: 'table.localhost' });      // *.localhost는 Chrome이 보안 맥락으로 본다(Secure 쿠키가 http에서도 된다)
  const { send, evaluate, click, problems } = fx;
  const project = seedProject(fx);fx.seedDecisions();
  // Chrome은 Host·Origin을 바꿔 보낼 수 없으므로(Unsafe header), 작은 역프록시가 대신 바꿔 서버에 전달한다: 서버는 공개 주소(table.localhost) 요청으로 본다.
  const target = new URL(fx.origin);
  const proxy = http.createServer((req, res) => {
    const headers = { ...req.headers, host: 'table.localhost' };
    if (headers.origin) headers.origin = 'https://table.localhost';
    const upstream = http.request({ host: target.hostname, port: target.port, method: req.method, path: req.url, headers }, up => { res.writeHead(up.statusCode, up.headers);up.pipe(res); });
    upstream.on('error', () => { res.statusCode = 502;res.end(); });
    req.pipe(upstream);
  });
  await new Promise(resolve => proxy.listen(0, '127.0.0.1', resolve));
  const proxyOrigin = `http://table.localhost:${proxy.address().port}`;
  const shot = async (name, description, beyond = false) => {
    await evaluate(`document.getElementById('toast') && (document.getElementById('toast').hidden = true)`);
    const { result } = await send('Page.captureScreenshot', { format: 'png', captureBeyondViewport: beyond });
    const file = `public-${name}-390x844.png`;
    await writeFile(path.join(out, file), Buffer.from(result.data, 'base64'));
    listing.push([file, description]);
  };
  try {
    await send('Page.navigate', { url: proxyOrigin + '/' });await sleep(2500);
    await shot('login', '공개 세션: 로그인 화면(공개 주소 흉내)');
    await evaluate(`(()=>{const u=document.getElementById('login-username'),p=document.getElementById('login-password');if(!u||!p)return 'no-form';u.value='owner';p.value='smoke-check-passphrase-1';document.getElementById('login-form').requestSubmit();return 'submitted'})()`);
    await sleep(3500);
    report.publicSession = await evaluate(`({ title: document.title, loginVisible: !document.getElementById('login')?.hidden, workspace: !document.getElementById('workspace')?.hidden })`);
    await shot('home', '공개 세션: 홈');
    await openProject(fx, project);
    await shot('project', '공개 세션: 프로젝트 화면(위에서부터 보이는 그대로)');
    await evaluate(`document.getElementById('project-chat-panel')?.scrollIntoView({block:'start'})`);await sleep(900);
    await evaluate(`document.querySelector('[data-chat-feed-box]')?.scrollTo(0, 0)`);await sleep(300);
    await shot('chat', '공개 세션: 대화 창(글칸 맨 위, 묶음 카드)');
    await evaluate(`document.querySelector('[data-chat-actions]')?.scrollIntoView({block:'center'})`);await sleep(400);
    await shot('chat-actions', '공개 세션: 지시 카드 세 상태');
    await evaluate(`(()=>{const f=document.querySelector('[data-chat-feed-box]');if(f)f.scrollTop=f.scrollHeight;})()`);await sleep(400);
    await shot('chat-end', '공개 세션: 대화 창(글칸 맨 아래, 지시 카드 세 상태와 입력칸)');
    await click('#decision-bell');await sleep(1200);
    await shot('decisions', '공개 세션: 결정함 시트', false);
    report.consoleErrors['public-390x844'] = [...problems];
    report.publicHttp = fx.httpResponses.slice(0, 30);
  } finally { proxy.close();await fx.close(); }
}
await writeFile(path.join(out, 'LISTING.json'), JSON.stringify({ listing, report }, null, 1));
console.log(JSON.stringify({ listing, report }, null, 1));
