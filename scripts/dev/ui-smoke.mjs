// 화면 회귀 확인: 격리 fixture(ui-fixture.mjs)에서 여러 화면과 대화상자, 합류 패널 상태의 정규화된 글과 컨트롤 목록을 저장한다.
// 사용: node scripts/dev/ui-smoke.mjs <저장소 폴더> <출력 JSON>
// 상태: UI_PREP="localStorage.setItem('roundtable-mode','collaboration')"(협업 모드), UI_ADV=1(고급 설정을 모두 펼침), UI_WIDTH=390(너비).
// 기준선 JSON은 저장소에 두지 않는다. 변경 전 코드로 두 번, 변경 후 코드로 한 번 돌려 ui-compare.mjs로 비교한다.
import { writeFile } from 'node:fs/promises';
import path from 'node:path';
import { openFixture, sleep } from './ui-fixture.mjs';

const repo = path.resolve(process.argv[2] || '.'), out = process.argv[3];
if (!out) throw new Error('사용: node scripts/dev/ui-smoke.mjs <저장소 폴더> <출력 JSON>');
const fx = await openFixture({ repo, width: Number(process.env.UI_WIDTH || 1280) });
const { evaluate, setValue, on, send } = fx;
// 눌러야 할 대상이 없으면 조용히 넘어가지 않고 바로 실패한다(구조가 바뀌어 캡처가 검증되지 않는 일을 막는다).
const click = async selector => {
  const result = await fx.click(selector);
  if (result === 'missing') throw new Error(`클릭 대상이 없습니다: ${selector}`);
  return result;
};
const snapshot = {};

// 시각·날짜·UUID·경로·포트처럼 실행마다 달라지는 값은 같은 글자로 바꿔 두 번의 결과를 비교할 수 있게 한다.
const NOISE = [
  [/\b\d{1,2}:\d{2}(:\d{2})?\b/g, 'T'], [/\d{4}[-./]\d{1,2}[-./]\d{1,2}\.?/g, 'D'], [/\b\d{1,2}\/\d{1,2}\b/g, 'D'],
  [/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/g, 'UUID'], [/[0-9a-f]{32,}/g, 'HEX'], [/\b[0-9a-f]{8}\b/g, 'H8'],
  [/\d+\s*(초|분|시간|일)\s*(전|뒤)/g, 'N$2'], [/(오전|오후)/g, 'AP'], [/:\d{4,5}\b/g, ':PORT'],
  [/\/(var|private|tmp)\/[^\s"'<]+/g, '/PATH'], [/rt-smoke-[A-Za-z0-9]+/g, 'rt-smoke-X']
];
const normalize = text => NOISE.reduce((value, [pattern, to]) => value.replace(pattern, to), String(text));

// 컨트롤 목록: 태그·종류·id(없으면 data 이름=값, 글자)를 키로 삼는다. 같은 키가 또 나오면 가장 가까운 id 조상(@조상)과 그 안의 #순번을 붙여
// 하나도 합쳐지지 않게 하고, 컨트롤이 다른 영역으로 옮겨져도 알아챈다. 값이 UUID처럼 실행마다 달라지는 data는 이름만 쓰고,
// 화면 분류용 표식(tier·adv)은 키에서 뺀다. 보임(V)·숨김(h)·접힘(F)을 붙인다. 접힌 항목도 DOM에 있어야 한다.
const CONTROLS = `(selector)=>{const root=document.querySelector(selector);if(!root)return null;const list=[],total={},seen={};
  const entries=[...root.querySelectorAll('button,input,select,textarea,a[href],summary')].map(el=>{
    const pairs=Object.entries(el.dataset||{}).filter(([k])=>!['tier','adv'].includes(k)).sort();
    const data=pairs.map(([k,v])=>(/^[0-9a-f-]{8,}$/i.test(v)||v.length>20?k:k+'='+v)).join('+');
    const own=['BUTTON','A','SUMMARY'].includes(el.tagName);
    const label=(own?el.textContent:(el.closest('label')?.textContent||el.placeholder||el.getAttribute('aria-label')||''))
      .trim().replace(/\\s+/g,' ').slice(0,24);
    const base=el.tagName.toLowerCase()+(el.type?'/'+el.type:'')+':'+(el.id||data||label);
    total[base]=(total[base]||0)+1;
    return {el,base,anchor:el.parentElement?.closest('[id]')?.id||'-'};});
  for(const {el,base,anchor} of entries){
    const key=total[base]>1?base+'@'+anchor:base;
    seen[key]=(seen[key]||0)+1;
    list.push({key:seen[key]>1?key+'#'+seen[key]:key,
      visible:el.checkVisibility?el.checkVisibility():true,folded:Boolean(el.closest('details:not([open])'))});}
  return list;}`;
const OPEN_ALL = `document.querySelectorAll('.advanced-fold').forEach(d=>{d.open=true;})`;
const text = selector => evaluate(`(()=>{const el=${on(selector)};return el?el.innerText:'MISSING';})()`);
const htmlLength = selector => evaluate(`(()=>{const el=${on(selector)};return el?el.innerHTML.replace(/\\s+/g,' ').length:-1;})()`);
const take = async (name, selector) => {
  if (process.env.UI_ADV) {
    await evaluate(OPEN_ALL);
    await sleep(150);
  }
  const controls = await evaluate(`(${CONTROLS})(${JSON.stringify(selector)})`);
  snapshot[name] = {
    text: normalize(await text(selector)), htmlLength: await htmlLength(selector),
    controls: controls ? controls.map(c => `${c.key}|${c.visible ? 'V' : 'h'}${c.folded ? 'F' : ''}`) : null
  };
};
const closeDialog = id => evaluate(`(()=>{const d=${on('#' + id)};if(d?.open)d.close();return Boolean(d);})()`);
const goto = async (url, wait) => {
  await send('Page.navigate', { url });
  await sleep(wait);
};

try {
  await goto(fx.origin + '/', 1200);
  await take('login-form', '#login');
  await goto(fx.link, 2500);
  if (process.env.UI_PREP) {
    await evaluate(process.env.UI_PREP);
    await send('Page.reload');
    await sleep(2500);
  }
  await take('goals-list', '#view-goals');
  await click('#new-project');
  await sleep(500);
  await take('dialog-project', '#project-dialog');
  await closeDialog('project-dialog');
  await click('[data-project]');
  await sleep(1000);
  await take('project', '#view-goals');
  await click('[data-run]');
  await sleep(1000);
  await take('run-detail', '#view-goals');
  await click('#back-goals');
  await sleep(500);
  await click('#back-projects');      // 목표 목록에서 프로젝트 목록으로(fixture의 두 목표는 같은 프로젝트라 미분류 목록은 없다)
  await sleep(500);
  await click('[data-project]');
  await sleep(800);
  await click('#new-goal');
  await sleep(800);
  await take('create-general', '#view-create');
  await setValue('#work-mode', 'collaboration');
  await sleep(500);
  await take('create-collab', '#view-create');
  await setValue('#work-mode', 'general');
  await sleep(300);
  for (const view of ['sessions', 'settings', 'devices', 'timetable']) {
    if (view === 'timetable') {      // 시간표 탭은 없다: 홈의 시간표에서 넓게 보기로 연다
      await click('[data-view="home"]');
      await sleep(800);
      await take('view-home', '#view-home');
    }
    await click(`[data-view="${view}"]`);
    await sleep(1200);
    await take('view-' + view, `#view-${view}`);
  }
  await click('[data-range="week"]');
  await sleep(800);
  await take('timetable-week', '#view-timetable');
  await click('[data-view="sessions"]');
  await sleep(800);
  await click('#new-session');
  await sleep(500);
  await take('dialog-session', '#session-dialog');
  await click('#browse-session');
  await sleep(800);
  await take('dialog-folder', '#folder-dialog');
  await closeDialog('folder-dialog');
  await closeDialog('session-dialog');
  for (const name of ['idle', 'waiting', 'hostdev', 'joined']) {
    fx.fake.use(name);
    await click('[data-view="goals"]');
    await sleep(400);
    await click('[data-view="devices"]');
    await sleep(1500);
    await take('devices-' + name, '#view-devices');
  }
  await click('[data-view="goals"]');
  await sleep(600);
  await take('attention', 'body');
  // 목표 등록을 끝까지 해 보고 확인 대화상자를 캡처한다(idle-codex만 목표가 없다).
  await click('[data-project]');
  await sleep(600);
  await click('#new-goal');
  await sleep(600);
  await evaluate(`(()=>{const d=${on('#goal-detail')};if(d)d.open=true;return Boolean(d);})()`);      // 상세 목표 만들기는 고급 설정 안에 있다
  await setValue('#goal', 'Smoke created goal');
  await setValue('#task-description', 'created by smoke');
  await evaluate(`(()=>{const s=${on('#existing-session')};const o=[...s.options].find(o=>/idle-codex/.test(o.textContent));`
    + `if(o){s.value=o.value;s.dispatchEvent(new Event('change',{bubbles:true}));}return Boolean(o);})()`);
  await evaluate(`(()=>{const b=[...document.querySelectorAll('#view-create button[type=submit]')].find(x=>x.checkVisibility());b.click();return 1;})()`);
  await sleep(1800);
  await take('dialog-review', '#review-dialog');
  await closeDialog('review-dialog');
  // 사용 가능한 에이전트 목록에서 한 번 눌러 만들면 홈으로 돌아오고 카드가 갱신된다.
  await click('[data-view="sessions"]');
  await sleep(1200);
  await click('[data-quick="codex"]');
  await sleep(1800);
  await take('quick-created-home', '#view-goals');
  // 목표 빠른 시작: 문장 하나와 시작 버튼 하나(기본 선택)로 프로젝트·에이전트 결정, 등록, 시작까지 한다.
  await click('[data-view="goals"]');      // 프로젝트 탭 → 프로젝트 → 새 목표(빠른 시작 화면)
  await sleep(600);
  await click('[data-project]');
  await sleep(600);
  await click('#new-goal');
  await sleep(1500);
  await take('create-quick', '#view-create');
  await setValue('#quick-text', 'Quick smoke goal');
  await sleep(300);
  await click('#quick-start');
  await sleep(2500);
  await take('quick-started-run', '#view-goals');
  // 주관 기기 원클릭: 예약 서버가 아직 꺼진 주관 기기의 화면(주소 후보 라디오, 원클릭 버튼, 고급 접기 안의 수동 입력)
  fx.fake.use('idle');
  fx.fake.setPrepared(false);
  await click('[data-view="devices"]');
  await sleep(1500);
  await take('devices-host-unprepared', '#view-devices');
  fx.fake.setPrepared(true);
  // 결정함: 막힘·한도 도달 목표와 합류 요청이 있는 상태(마지막에 채워 앞 화면에 영향을 주지 않는다).
  fx.seedDecisions();
  await send('Page.reload');
  await sleep(2500);
  await take('home-with-decisions', '#view-home');      // 결정이 있으면 홈에 한 줄 배너가 나온다(결정 카드는 종 버튼 시트에 있다)
  await click('#decision-bell');
  await sleep(400);
  await take('decisions-inbox', '#decision-sheet');      // 시트가 열린 상태: 결정 카드와 알림 토글
  snapshot.sidebar = normalize(await text('.sidebar'));
  snapshot.title = await evaluate('document.title');
  snapshot.hidden = await evaluate(`[...document.querySelectorAll('.view')].map(v=>v.id+':'+v.hidden).join(',')`);
  snapshot.problems = fx.problems;
} finally {
  await fx.close();
}
await writeFile(out, JSON.stringify(snapshot, null, 1));
console.log('saved', out, 'captures:', Object.values(snapshot).filter(v => v?.controls !== undefined).length, 'problems:', fx.problems.length || 'none');
process.exit(0);
