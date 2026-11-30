import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { ALLOWED_EXTENSIONS, fileProblem, fmtSize, renderAttachControls, renderAttachErrors, renderAttachList, renderAttachPanel, renderHomeAttach }
  from '../public/views/render-attachments.js';
import { renderIntakeCard, specTable } from '../public/views/render-intake.js';
import { renderIntakePage } from '../public/views/render-intake-page.js';
import { projectViewSource } from './helpers/project-source.js';
import { t } from '../public/i18n/index.js';

// WO-10h 화면 조각(순수 함수): 홈 첨부 영역·접수 페이지 목록·사양 검토의 출처 표시.
const record = (over = {}) => ({ id: 'a1', n: 1, name: 'backlog.md', size: 2048, kind: 'upload', preview: '# 할 일 앞부분', ...over });

test('the list shows name, size and kind; a link is marked as an external link with its host; previews fold; everything is escaped; no address is ever drawn',
  () => {
  const html = renderAttachList([record(),
    record({ id: 'a2', name: '<b>x</b>.md', kind: 'link', host: 'example.com', size: 5, preview: undefined, url: 'https://example.com/private/token123' }),
    record({ id: 'a3', kind: 'path', name: 'plan.txt' })]);
  assert.match(html, /<strong>backlog\.md<\/strong> <span class="hint">2KB<\/span> <span class="hint">올린 파일<\/span>/);
  assert.match(html, /<span class="attach-ext">외부 링크\(example\.com\)<\/span>/);
  assert.match(html, /<span class="hint">이 기기의 파일<\/span>/);
  assert.match(html, /<details class="advanced-fold"><summary>앞부분 보기<\/summary><pre class="prewrap"># 할 일 앞부분<\/pre>/);
  assert.equal(html.includes('<b>x'), false, 'names are escaped');
  assert.equal(html.includes('token123') || html.includes('/private/'), false, 'the full address is not drawn');
  assert.match(html, /data-attach-remove="a2">빼기<\/button>/);
  assert.match(renderAttachList([]), /첨부가 없습니다/);
  assert.equal(renderAttachList([record()], { removeAttr: '' }).includes('빼기'), false, 'no remove button when locked');
  assert.deepEqual([fmtSize(5), fmtSize(2048), fmtSize(1.5 * 1024 * 1024)], ['5B', '2KB', '1.5MB']);
});

test('the controls: files (several, with the allowed extensions), a link, and a path with the confirmation only on this device\'s screen', () => {
  const local = renderAttachControls('page', { local: true });
  assert.match(local, /<input type="file" multiple data-attach-file="page" accept="\.md,\.txt,\.json,\.yaml,\.yml,\.csv,\.log,[^"]*" disabled>/, 'off until the confirmation is checked');
  assert.doesNotMatch(local, /link/i, 'no link input or button');assert.match(local, /data-attach-path-add="page" disabled>경로로 첨부/);assert.match(local, /체크해야 첨부됩니다/);
  assert.match(local, /data-attach-path-input="page"/);
  assert.match(local, /data-browse="\[data-attach-path-input='page'\]">찾기/);
  assert.match(local, /<input type="checkbox" data-attach-confirm="page" data-attach-path-confirm="page"> 이 파일의 내용이 모델에게 보내집니다/);
  const on = renderAttachControls('page', { local: true, confirmed: true });assert.doesNotMatch(on, /data-attach-(file|path-add)="page"[^>]*disabled/);assert.match(on, /data-attach-confirm-note role="status" hidden/);
  const pub = renderAttachControls('page', { local: false });
  assert.equal(/data-attach-path-(input|add)/.test(pub), false, 'no path input on the public address');
  assert.match(pub, /data-attach-file="page"/);
  assert.match(renderAttachControls('home', { busy: true }), /data-attach-file="home"[^>]*disabled/);assert.match(renderAttachControls('home', { busy: true, confirmed: true }), /data-attach-file="home"[^>]*disabled/, 'busy still disables');
  assert.deepEqual(ALLOWED_EXTENSIONS.slice(0, 7), ['.md', '.txt', '.json', '.yaml', '.yml', '.csv', '.log']);
  for (const ext of ['.mjs', '.js', '.ts', '.py', '.sh', '.toml']) assert.ok(ALLOWED_EXTENSIONS.includes(ext), ext);
});

test('the client-side file check refuses a wrong extension and a file over 1MB, and passes allowed ones', () => {
  assert.match(fileProblem('a.exe', 5), /첨부할 수 있는 파일은/);
  assert.match(fileProblem('noext', 5), /첨부할 수 있는 파일은/);
  assert.match(fileProblem('big.md', 1024 * 1024 + 1), /1MB까지/);
  assert.equal(fileProblem('ok.MD', 1024 * 1024), null);
  assert.equal(fileProblem('data.yaml', 10), null);
});

test('failed attachments are listed with their reasons and a dismiss button, and the panel says what is sent and what it costs', () => {
  const errors = [{ name: 'bad.exe', reason: '첨부할 수 있는 파일은 …', at: 1, key: 'k1' }, { name: '<i>x</i>', reason: '요청이 너무 많습니다.', at: 2 }];
  const html = renderAttachErrors(errors);
  assert.match(html, /bad\.exe — 첨부하지 않음: 첨부할 수 있는 파일은/);
  assert.match(html, /data-attach-dismiss="k1">지우기/);
  assert.doesNotMatch(html, /시작할 수 없습니다/);
  assert.equal(html.includes('<i>x'), false);
  const waiting = renderAttachErrors([{ name: 'w.md', reason: '확인 전', pending: true }]);
  assert.match(waiting, /올리지 못한 첨부 1개/);
  assert.match(waiting, /시작할 수 없습니다\. 다시 올리거나 이 자료를 제외하고 계속하세요/);
  assert.match(waiting, /<button type="button" data-attach-dismiss="">이 자료를 제외하고 계속<\/button>/);
  assert.equal(renderAttachErrors([]), '');
  const panel = renderAttachPanel({ attachments: [record()], attachmentErrors: errors }, { local: true, editable: true });
  assert.match(panel, /<h2>첨부 자료 1개<\/h2>/);
  assert.match(panel, /총괄 모델에게 보내집니다/);
  assert.match(panel, /자료당 24,000자·전체 60,000자/);
  assert.match(panel, /data-attach-file="page"/);
  const locked = renderAttachPanel({ attachments: [record()] }, { editable: false });
  assert.match(locked, /지금은 첨부를 바꿀 수 없습니다/);
  assert.equal(locked.includes('data-attach-file') || locked.includes('data-attach-remove'), false);
  const home = renderHomeAttach([{ key: 'k1', name: 'a.md', size: 3, kind: 'upload' }], { local: true });
  assert.match(home, /data-attach-pending-remove="k1">빼기/);
  assert.match(home, /data-attach-file="home"/);
});

test('the spec review says where each value came from: requirement, answer, set at intake, an attachment, and for a link the external host in the warning ' +
  'style', () => {
  const intake = { spec: { outcome: 'a', scope_in: 'b', scope_out: 'c', done: 'd', workMode: '혼자', constraints: 'e' }, sources: {
    outcome: { kind: 'quote', quote: 'a' }, scope_in: { kind: 'quote', quote: 'b', attachment: 1, attachmentName: 'backlog.md' },
    scope_out: { kind: 'answer', questionId: 'q' }, done: { kind: 'quote', quote: 'd', attachment: 2, attachmentName: 'example.com', host: 'example.com' },
    workMode: { kind: 'setup' }, constraints: { kind: 'quote', quote: 'e', attachment: 1, attachmentName: 'backlog.md', lost: true } } };
  const html = specTable(intake);
  assert.match(html, /<th scope="row">결과<\/th><td>a<\/td><td class="hint">요구사항 인용<\/td>/);
  assert.match(html, /<td>b<\/td><td class="hint">첨부에서 인용\(backlog\.md\)<\/td>/);
  assert.match(html, /<td>c<\/td><td class="hint">내 답<\/td>/);
  assert.match(html, /<td>d<\/td><td class="hint">첨부에서 인용\(example\.com\) <span class="attach-ext">외부 링크\(example\.com\)에서 인용<\/span>/);
  assert.match(html, /<td>혼자<\/td><td class="hint">접수에서 정함<\/td>/);
  assert.match(html, /<tr class="lost-source">[^]*출처 사라짐/, 'a lost attachment source is flagged');
  const card = renderIntakeCard({ id: 'p', name: 'P', intake: { status: 'confirmed', round: 1, requirement: 'r', questions: [], spec: {}, sources: {},
    goalChoices: [],
    firstGoals: [{ title: '첨부에서 나온 목표', fromAttachment: { n: 1, name: 'x<b>.md' } }, { title: '일반 목표' }] } });
  assert.match(card, /첨부에서 나온 목표 <span class="pill">후보<\/span> <span class="attach-ext">첨부 자료에서 나옴\(x&lt;b&gt;\.md\)<\/span>/);
  assert.equal(card.includes('<b>.md'), false);
});

test('the intake page shows the attachment panel (editable while setting up, waiting or stopped, locked otherwise) and the glue wires uploads, pending ' +
  'list and failures', async () => {
  const base = { id: 'p', name: 'P', intake: { status: 'setup', round: 0, requirement: 'r', questions: [], spec: {}, sources: {}, attachments: [record()],
    attachmentErrors: [] } };
  assert.match(renderIntakePage(base, { local: true }), /data-attach-file="page"/);
  const asking = { ...base, intake: { ...base.intake, status: 'asking' } };
  assert.match(renderIntakePage(asking), /지금은 첨부를 바꿀 수 없습니다/);
  const failed = { ...base, intake: { ...base.intake, status: 'failed', error: 'x', failure: { reason: 'x', denials: [] },
    attachmentErrors: [{ name: 'a.exe', reason: '거절' }] } };
  assert.match(renderIntakePage(failed), /첨부하지 않음: 거절/);
  const glue = await readFile(new URL('../public/views/attachments.js', import.meta.url), 'utf8');
  assert.match(glue, /\/intake\/attachments`, bodyOf\(item\)\)/, 'pending items are uploaded after the project exists');
  assert.match(glue, /t\('chat\.attach\.uploadFailed', failures\.length,/);
  assert.match(t('chat.attach.uploadFailed', 2, 'a'), /^올리지 못한 첨부 2개: a/);
  const home = await readFile(new URL('../public/views/home.js', import.meta.url), 'utf8'), project = await projectViewSource();
  assert.match(home, /await uploadPending\(project\.id\)/);
  assert.match(project, /await uploadPending\(project\.id\)/);
});

test('disabled attach controls look disabled (including the file input), sit in a gate that catches presses, and carry the 「체크해야 첨부됩니다」 note beside each control', async () => {
  const { readFile } = await import('node:fs/promises');
  const html = renderAttachControls('home', { local: true }), css = await readFile(new URL('../public/style.css', import.meta.url), 'utf8'), code = await readFile(new URL('../public/views/attachments.js', import.meta.url), 'utf8');
  assert.equal((html.match(/data-attach-gate/g) || []).length, 2, 'the file input and the path button sit in a gate');
  assert.ok((html.match(/data-attach-confirm-note/g) || []).length >= 3, 'under the checkbox and beside the file and path controls');
  assert.match(css, /\.attach-controls :is\(button,input\[type="file"\]\):disabled\{opacity:\.45;cursor:not-allowed\}/);assert.match(css, /::file-selector-button\{opacity:\.45/);assert.match(css, /pointer-events:none/);
  assert.match(code, /export function flashAttachConfirm/);assert.match(code, /data-attach-gate/);assert.match(code, /attach-confirm-flash/);
  for (const scope of ['home', 'page']) assert.match(renderAttachControls(scope, { local: false }), /data-attach-confirm="/, `${scope}: the same component`);
  const confirmedHtml = renderAttachControls('home', { local: true, confirmed: true });assert.equal((confirmedHtml.match(/data-attach-confirm-note hidden/g) || []).length + (confirmedHtml.match(/data-attach-confirm-note role="status" hidden/g) || []).length, (confirmedHtml.match(/data-attach-confirm-note/g) || []).length, 'checked: every note is hidden');
});

test('S7: the confirmation state is kept per scope (home, new project, the intake page of one project id) and survives a redraw until the person unchecks it', async () => {
  const { readFile } = await import('node:fs/promises');
  const code = await readFile(new URL('../public/views/attachments.js', import.meta.url), 'utf8'), page = await readFile(new URL('../public/views/intake-page.js', import.meta.url), 'utf8');
  assert.match(code, /export const attachConfirmKey/);assert.match(code, /ui\.attachConfirm\[attachConfirmKey\(box\.dataset\.attachConfirm\)\] = box\.checked/);assert.match(code, /confirmed: ui\.attachConfirm\[attachConfirmKey\(box\.dataset\.homeAttach\)\] === true/);
  assert.match(page, /attachConfirmed: ui\.attachConfirm\?\.\[`page:\$\{ui\.intakeProject\}`\] === true/);
  const { renderAttachPanel } = await import('../public/views/render-attachments.js');
  assert.match(renderAttachPanel({ attachments: [] }, { local: true, editable: true, confirmed: true }), /data-attach-confirm="page" data-attach-path-confirm="page" checked/);
  assert.doesNotMatch(renderAttachPanel({ attachments: [] }, { local: true, editable: true, confirmed: false }), /data-attach-confirm="page"[^>]* checked/);
  const { renderIntakePage } = await import('../public/views/render-intake-page.js');
  const intake = { status: 'setup', round: 0, questions: [], spec: {}, sources: {}, attachments: [] };
  assert.match(renderIntakePage({ id: 'p', name: 'A', intake }, { items: [], attachConfirmed: true }), /data-attach-confirm="page"[^>]* checked/);
});

test('real flow per scope (home, new-project dialog, intake page): check -> attach -> a second attach keeps the check, because the redraw gets the stored state', async () => {
  const { renderHomeAttach, renderAttachPanel } = await import('../public/views/render-attachments.js');
  const checked = html => /data-attach-confirm="[^"]+" data-attach-path-confirm="[^"]+" checked/.test(html);
  for (const scope of ['home', 'dialog']) {
    const state = {};      // 화면의 ui.attachConfirm: 체크할 때 저장하고 다시 그릴 때 읽는다
    const draw = pending => renderHomeAttach(pending, { local: true, scope, confirmed: state[scope] === true });
    assert.equal(checked(draw([])), false, `${scope}: starts unchecked`);
    state[scope] = true;                                                  // 체크
    const first = draw([{ key: 'a', kind: 'path', name: 'RESPONSIBILITIES.md', size: 0 }]);   // 경로 첨부 뒤 다시 그림
    assert.equal(checked(first), true, `${scope}: still checked after the first path attach`);
    assert.match(first, /data-attach-path-add="[^"]+"(?![^>]*disabled)/);
    assert.equal(checked(draw([{ key: 'a', kind: 'path', name: 'a.md', size: 0 }, { key: 'b', kind: 'path', name: 'b.py', size: 0 }])), true, `${scope}: and after the second`);
  }
  assert.equal(checked(renderAttachPanel({ attachments: [] }, { local: true, editable: true, confirmed: true })), true, 'page');
  assert.match(renderHomeAttach([{ key: 'a', kind: 'path', name: 'R.md', size: 0 }, { key: 'b', kind: 'link', name: 'x.org', size: 0, host: 'x.org' }, { key: 'c', kind: 'upload', name: 'u.md', size: 2048 }], { local: true }), /시작할 때 읽음[\s\S]*시작할 때 읽음[\s\S]*2KB/, 'unknown sizes say so instead of 0B');
  assert.doesNotMatch(renderHomeAttach([{ key: 'a', kind: 'path', name: 'R.md', size: 0 }], { local: true }), /0B/);
});

test('A/B6/B7/B8: no link input anywhere, the public screen says path attach is for this device only, an unchecked size reads 「시작할 때 읽음」 and a checked one shows the real size, a changed original shows a notice with a re-attach button only while attachments can change', async () => {
  const { readFile } = await import('node:fs/promises');
  const pub = renderAttachControls('page', { local: false });
  assert.match(pub, /이 기기 앞에서만 경로 첨부가 됩니다/);assert.doesNotMatch(pub, /data-attach-path-(input|add)/);assert.doesNotMatch(renderAttachControls('home', { local: true }), /링크/);
  const { renderHomeAttach, renderAttachPanel } = await import('../public/views/render-attachments.js');
  assert.match(renderHomeAttach([{ key: 'a', kind: 'path', name: 'R.md', size: 0 }], { local: true }), /시작할 때 읽음/);
  assert.match(renderHomeAttach([{ key: 'a', kind: 'path', name: 'R.md', size: 17998 }], { local: true }), /17\.6KB/);
  const intake = { attachments: [{ id: 'a1', name: 'notes.md', size: 10, kind: 'path' }] };
  const editable = renderAttachPanel(intake, { local: true, editable: true, changes: { a1: true } }), locked = renderAttachPanel(intake, { local: true, editable: false, changes: { a1: true } });
  assert.match(editable, /원본이 바뀌었습니다[\s\S]*data-attach-refresh="a1">다시 첨부/);assert.match(locked, /원본이 바뀌었습니다/);assert.doesNotMatch(locked, /data-attach-refresh/);
  assert.doesNotMatch(renderAttachPanel(intake, { local: true, editable: true, changes: { a1: false } }), /원본이 바뀌었습니다/);
  const code = await readFile(new URL('../public/views/attachments.js', import.meta.url), 'utf8');
  assert.match(code, /api\('\/attachments\/check-path', \{ path \}\)/);assert.doesNotMatch(code, /attachLink/);assert.match(code, /checkAttachChanges/);
});
