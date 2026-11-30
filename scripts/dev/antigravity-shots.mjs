// Antigravity 화면 확인 자료(모델 호출 없음): 새 에이전트(사용 가능한 에이전트) 목록, 접수의 총괄·실행·리뷰 고르기, 에이전트 상세를 1280과 390 폭으로 찍는다.
// 사용: node scripts/dev/antigravity-shots.mjs [저장소 폴더=.] [출력 폴더]
import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { openFixture, sleep } from './ui-fixture.mjs';

const repo = path.resolve(process.argv[2] || '.'), out = path.resolve(process.argv[3] || 'antigravity-shots');
await mkdir(out, { recursive: true });
const listing = [], problemsByLabel = {};
for (const [label, size] of [['1280x860', { width: 1280, height: 860 }], ['390x844', { width: 390, height: 844, mobile: true }]]) {
  const fx = await openFixture({ repo, ...size });
  const { send, evaluate, click, engine, store, problems } = fx;
  const shot = async (name, description, beyond = false) => {
    await evaluate(`document.getElementById('toast') && (document.getElementById('toast').hidden = true)`);
    const { result } = await send('Page.captureScreenshot', { format: 'png', captureBeyondViewport: beyond });
    const file = `${name}-${label}.png`;
    await writeFile(path.join(out, file), Buffer.from(result.data, 'base64'));
    listing.push([file, description]);
  };
  try {
    const agy = await engine.createSession({ provider: 'antigravity', cwd: fx.dir, mode: 'workspace-write', role: 'actor', name: 'agy-worker', model: 'gemini-4-hydrogen-medium' });
    agy.state = 'idle';agy.nativeId = '4e236955-d2cd-4b27-ab81-871e25117a80';store.put('sessions', agy);
    await send('Page.navigate', { url: fx.link });await sleep(2500);
    // 1. 에이전트 화면: 사용 가능한 에이전트(Gemini 없음, Antigravity 있음)와 새 에이전트 역할
    await click('[data-view="sessions"]');await sleep(900);
    await evaluate(`document.querySelector('#view-sessions details.advanced-fold, #view-sessions details')?.setAttribute('open','')`);await sleep(600);
    await evaluate(`(document.querySelector('[data-detect]')||document.querySelector('#connect-form'))?.scrollIntoView({block:'start'})`);await sleep(500);
    await shot('new-agent-actor', '에이전트 화면 · 고급 설정의 사용 가능한 에이전트와 새 자동 실행 CLI 에이전트: Antigravity가 있고 Gemini는 없다(실행 역할의 사후 감지 안내 포함)');
    await evaluate(`document.querySelector('[data-quick-role="reviewer"]')?.click()`);await sleep(500);
    await shot('new-agent-reviewer', '새 에이전트 역할을 리뷰로 바꾸면 Antigravity의 사용 버튼이 잠기고 「읽기 전용 역할은 아직 지원하지 않음」이 보인다');
    // 2. 에이전트 상세
    await evaluate(`(()=>{const d=document.querySelector('#session-dialog[open], dialog[open]');d?.querySelector('[data-close], button[aria-label="닫기"]')?.click();d?.close?.()})()`);await sleep(400);
    await evaluate(`document.querySelector('#view-sessions')?.scrollIntoView()`);await sleep(300);
    const detail = await evaluate(`(()=>{const b=[...document.querySelectorAll('[data-session-detail]')].find(x=>x.closest('[data-agent-row]')?.textContent.includes('agy-worker'));if(!b)return 'missing';b.click();return 'opened'})()`);
    await sleep(900);
    await shot('agent-detail', `에이전트 상세(${detail}): Antigravity 실행 에이전트, 모델 gemini-4-hydrogen-medium`);
    // 3. 접수 역할 고르기
    await evaluate(`document.querySelector('#session-detail-dialog [data-close], dialog[open] [data-close], dialog[open] button[type="button"]')?.click()`);await sleep(300);
    const project = engine.startIntakeSetup({ requirement: '검색 화면을 만든다(가짜 데이터)', requestId: '11111111-1111-4111-8111-111111111111' });
    await send('Page.navigate', { url: fx.origin + '/' });await sleep(2200);
    await click('#decision-bell');await sleep(1200);
    await evaluate(`[...document.querySelectorAll('button')].find(b=>b.textContent.trim()==='총괄과 폴더 고르기')?.click()`);await sleep(1800);
    const kind = await evaluate(`(()=>{const b=document.querySelector('[data-setup-kind="new"]');if(!b)return 'no-new-button';b.click();return 'new'})()`);
    await sleep(900);
    await evaluate(`document.querySelector('[data-setup]')?.scrollIntoView({block:'start'})`);await sleep(500);
    await evaluate(`(()=>{const x=document.querySelector('[data-setup-field="provider"]');if(x){x.setAttribute('size','4');x.style.height='9em';}})()`);await sleep(300);      // 목록을 펼쳐 보이게(찍기용)
    await shot('intake-lead-picker', `접수 · 총괄 고르기(${kind}): 공급자 목록에 Antigravity가 「읽기 전용 역할은 아직 지원하지 않음」으로 잠겨 있고 Gemini는 없다`);
    await evaluate(`(()=>{const s=document.querySelector('[data-setup-field="provider"]');if(s){s.value='codex';s.dispatchEvent(new Event('change',{bubbles:true}));}})()`);await sleep(600);
    await evaluate(`document.querySelector('[data-setup-field="provider"]')?.removeAttribute('size')`);
    await evaluate(`document.querySelector('[data-setup-workmode="lead"]')?.click()`);await sleep(800);
    await evaluate(`document.querySelectorAll('[data-setup-role-field="provider"]').forEach(select => { select.setAttribute('size', '4');select.style.height = '9em'; })`);await sleep(400);
    await evaluate(`document.querySelector('[data-setup-roles-box]')?.scrollIntoView({block:'center'})`);await sleep(500);
    await shot('intake-roles', '접수 · 실행과 리뷰 고르기: 실행에서는 Antigravity를 고를 수 있고 리뷰에서는 잠긴다');
    problemsByLabel[label] = [...problems];
  } finally { await fx.close(); }
}
await writeFile(path.join(out, 'LISTING.md'), listing.map(([a, b]) => `- ${a} — ${b}`).join('\n') + '\n');
console.log(JSON.stringify({ listing, problemsByLabel }, null, 1));
