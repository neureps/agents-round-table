// 멈춘 접수의 화면 증빙: 실제 이유·다음 할 일·거절된 도구·가린 회신·요구사항 고치기·제목 고치기를 390/360/1280으로 캡처하고 가로 넘침을 확인한다. 모델은 부르지 않는다.
// 사용법: node scripts/dev/intake-failure-shots.mjs [저장소 폴더=.] [출력 폴더=./intake-failure-shots]   실패가 있으면 종료 코드 1.
import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { openFixture, sleep } from './ui-fixture.mjs';

const repo = path.resolve(process.argv[2] || '.'), out = path.resolve(process.argv[3] || 'intake-failure-shots');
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
  const { evaluate, send, click, engine } = fx;
  try {
    const session = engine.store.all('sessions')[0];
    const project = engine.createProject({ name: '업로드 관련 세부 내용은 여기서 가져와' });
    const reason = '총괄이 파일을 읽으려다 거절됐고(Read project-notes.md) 쓸 수 있는 회신이 없습니다.';
    project.intake = { status: 'failed', requirement: '업로드 관련 세부 내용은 여기서 가져와. ~/Project/project-notes.md', folder: '/tmp', round: 1,
      lead: { provider: 'claude', model: 'opus', effort: 'medium',
        sessionId: session?.id ?? 'x' }, spec: {}, sources: {}, firstGoals: [], questions: [], error: reason,
      failure: { status: 'refused', reason, hint: '그 파일을 작업 폴더 안으로 복사하거나(첨부 기능이 생기면 첨부로 넣어) 요구사항에 내용을 적은 뒤 다시 시도하세요.',
        excerpt: '```json\n{"fields":{"scope_in":{"value":"…"}}}', denials: [{ tool: 'Read', target: 'project-notes.md' }],
        lead: { provider: 'claude', model: 'opus', effort: 'medium' } },
      notices: [{ round: 1, at: 1, text: '총괄이 a.md을(를) 읽으려다 거절돼 그 내용 없이 질문을 만들었습니다.' }] };
    engine.store.put('projects', project);
    await send('Page.navigate', { url: `${fx.link}` });
    await sleep(2500);
    await evaluate(`location.hash = '#project/${project.id}/intake'`);
    await sleep(1200);
    const shot = async name => {
      await evaluate(`document.getElementById('toast').hidden = true`);
      const { result } = await send('Page.captureScreenshot', { format: 'png', captureBeyondViewport: true });
      const file = path.join(out, `${name}-${label}.png`);
      await writeFile(file, Buffer.from(result.data, 'base64'));
      console.log(`     ${file}`);
    };
    const info = () => evaluate(`({ overflow: document.documentElement.scrollWidth > innerWidth, text: document.getElementById('intake-page')?.innerText ` +
      `|| '' })`);
    const first = await info();
    expect(`the reason is on the page ${label}`, first.text.includes('쓸 수 있는 회신이 없습니다') && first.text.includes('다음 할 일') && first.text.includes('총괄 회신 보기'));
    expect(`the denied tool and the lead are shown ${label}`, first.text.includes('거절된 도구: Read project-notes.md') && first.text.includes('claude / opus'));
    expect(`no overflow ${label}`, !first.overflow);
    await shot('failed');
    await click('[data-requirement-edit]');
    await sleep(500);
    await evaluate(`(() => { const el = document.querySelector('[data-requirement-text]'); el.value = '내용을 여기에 적었습니다. 작업 폴더로 문서를 옮겼습니다.'; ` +
      `el.dispatchEvent(new Event('input', { bubbles: true })); })()`);
    const editing = await info();
    expect(`the requirement editor with retry shows ${label}`, editing.text.includes('저장하고 다시 시도') && !editing.overflow);
    await shot('requirement-edit');
    await click('[data-requirement-cancel]');
    await sleep(400);
    await click('[data-title-edit]');
    await sleep(400);
    const title = await evaluate(`!!document.querySelector('[data-title-input]')`);
    expect(`the title editor opens ${label}`, title);
    await shot('title-edit');
  } finally {
    await fx.close();
  }
}
process.exit(failures.length ? 1 : 0);
