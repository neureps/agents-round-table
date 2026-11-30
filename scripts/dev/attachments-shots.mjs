// 접수 첨부 화면 증빙(WO-10h): 새 프로젝트 대화상자의 첨부 영역(링크 추가·빼기), 접수 페이지의 첨부 목록(파일·외부 링크·이 기기의 파일·실패 알림)과 빼기·알림 닫기,
// 사양 검토의 출처 표시를 390/360/1280으로 캡처하고 가로 넘침·터치 대상 44px를 확인한다. 링크는 서버의 가짜 가져오기를 쓴다(네트워크·모델 호출 없음).
// 사용법: node scripts/dev/attachments-shots.mjs [저장소 폴더=.] [출력 폴더=./attachments-shots]   실패가 있으면 종료 코드 1.
import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { openFixture, sleep } from './ui-fixture.mjs';

const repo = path.resolve(process.argv[2] || '.'), out = path.resolve(process.argv[3] || 'attachments-shots');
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
    const mobile = Boolean(size.mobile);
    const shot = async name => {
      await evaluate(`document.getElementById('toast').hidden = true`);
      const { result } = await send('Page.captureScreenshot', { format: 'png', captureBeyondViewport: true });
      const file = path.join(out, `${name}-${label}.png`);
      await writeFile(file, Buffer.from(result.data, 'base64'));
      console.log(`     ${file}`);
    };
    const probe = selector => evaluate(`(() => { const root = document.querySelector(${JSON.stringify(selector)}) || document.body;
      const small = [...root.querySelectorAll('button, input[type=checkbox]')].filter(b => ${mobile} && b.checkVisibility()
        && (b.type === 'checkbox' ? b.closest('label') ?? b : b).getBoundingClientRect().height < 43).map(b => b.textContent.trim() || b.type);
      return { text: root.innerText, overflow: document.documentElement.scrollWidth > innerWidth || root.scrollWidth > root.clientWidth + 1, small }; })()`);
    engine.dataDir = fx.dir;
    engine.fetchLink = async () => ({ text: '링크 문서 본문', host: 'example.com', finalUrl: 'https://example.com/docs/backlog.md' });
    await send('Page.navigate', { url: fx.link });
    await sleep(2500);
    // 1) 새 프로젝트 대화상자: 링크를 하나 들고 있다가 빼 본다
    await evaluate(`document.getElementById('project-dialog').showModal()`);
    await sleep(300);
    await evaluate(`document.querySelector('#project-dialog [data-adv="dialog-attach"]').open = true`);
    await setValue('#project-dialog [data-attach-link-input="dialog"]', 'https://example.com/docs/backlog.md');
    await evaluate(`document.querySelector('#project-dialog [data-attach-link-add="dialog"]').click()`);      // 좁은 화면에서는 스크롤 밖일 수 있어 직접 누른다
    await sleep(400);
    let s = await probe('#project-dialog');
    expect(`the dialog holds the link as pending with the external-link mark ${label}`, /example\.com/.test(s.text) && /외부 링크\(example\.com\)/.test(s.text)
      && /총괄 모델에게 보내집니다/.test(s.text), s.text.slice(0, 200));
    expect(`dialog: no overflow, touch targets ${label}`, !s.overflow && !s.small.length, JSON.stringify([s.overflow, s.small]));
    await shot('1-dialog-pending');
    await evaluate(`document.querySelector('#project-dialog [data-attach-pending-remove]').click()`);
    await sleep(300);
    s = await probe('#project-dialog');
    expect(`removing the pending item empties the list ${label}`, /첨부가 없습니다/.test(s.text));
    await evaluate(`document.getElementById('project-dialog').close()`);
    // 2) 접수 페이지: 서버 레코드(파일·링크·이 기기의 파일)와 실패 알림
    const project = engine.startIntakeSetup({ requirement: '사진 앨범 앱의 업로드 오류를 고쳐 주세요.' });
    await engine.addAttachment(project.id, { name: 'backlog.md', text: '# 백로그\n- 업로드 오류 재현\n- 큰 사진 처리' });
    await engine.addAttachment(project.id, { url: 'https://example.com/docs/backlog' });
    await engine.addAttachment(project.id, { name: 'bad.exe', text: 'x' }).catch(() => {});
    await send('Page.navigate', { url: fx.link });
    await sleep(2500);
    await evaluate(`location.hash = '#project/${project.id}/intake'`);
    await sleep(1800);
    s = await probe('.attach-card');
    expect(`the page lists the file and the external link, and the failure alert ${label}`, /backlog\.md/.test(s.text) && /외부 링크\(example\.com\)/.test(s.text)
      && /올리지 못한 첨부 1개/.test(s.text)
      && /bad\.exe/.test(s.text) && /알림 닫기/.test(s.text), s.text.slice(0, 260));
    expect(`attachment panel: no overflow, touch targets ${label}`, !s.overflow && !s.small.length, JSON.stringify([s.overflow, s.small]));
    await shot('2-page-list');
    await click('[data-attach-dismiss]');
    await sleep(1500);
    s = await probe('.attach-card');
    expect(`dismissing the alert clears it ${label}`, !/올리지 못한 첨부/.test(s.text));
    await click('[data-attach-remove]');
    await sleep(1500);
    s = await probe('.attach-card');
    expect(`removing an attachment drops it from the list ${label}`, !/backlog\.md/.test(s.text) || !/<strong>backlog\.md/.test(s.text)
      && (engine.store.get('projects', project.id).intake.attachments || []).length === 1,
      String((engine.store.get('projects', project.id).intake.attachments || []).length));
    await shot('3-after-remove');
    // 3) 사양 검토의 출처 표시
    const saved = engine.store.get('projects', project.id);
    Object.assign(saved.intake, { status: 'review', spec: { scope_in: '큰 사진 처리', outcome: '업로드가 된다' },
      sources: { scope_in: { kind: 'quote', quote: '큰 사진 처리', attachment: 2, attachmentName: 'example.com', host: 'example.com' }, outcome: { kind: 'quote',
        quote: 'x' } } });
    engine.store.put('projects', saved);
    await send('Page.navigate', { url: fx.link });
    await sleep(2500);
    await evaluate(`location.hash = '#project/${project.id}/intake'`);
    await sleep(1800);
    s = await probe('#intake-page');
    expect(`the spec review marks the value that came from a link ${label}`, /첨부에서 인용\(example\.com\)/.test(s.text)
      && /외부 링크\(example\.com\)에서 인용/.test(s.text), s.text.slice(0, 200));
    expect(`spec review: no overflow ${label}`, !s.overflow);
    await shot('4-spec-source');
  } finally {
    await fx.close();
  }
}
if (failures.length) {
  console.log(`\n${failures.length}개 실패`);
  process.exit(1);
}
console.log('\n모두 통과');
