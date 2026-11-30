// 접수 첨부 화면 조각(순수 함수: DOM·네트워크 없음). 홈 접수 상자(브라우저가 들고 있다가 프로젝트가 생기면 올린다)와 접수 페이지(서버 레코드)가 같이 쓴다.
// 모든 글은 이스케이프한다. 공개 화면의 레코드에는 주소·미리보기가 없다(있으면 보이고 없으면 그리지 않는다).
import { ATTACH_EXTENSIONS } from '../shared/attach-extensions.js';
import { esc } from '../shared/esc.js';
import { t } from '../i18n/index.js';
export const ALLOWED_EXTENSIONS = [...ATTACH_EXTENSIONS];
export const MAX_FILE_BYTES = 1024 * 1024;
export const fmtSize = bytes => (bytes < 1024 ? `${bytes}B` : bytes < 1024 * 1024 ? `${Math.round(bytes / 102.4) / 10}KB`
  : `${Math.round(bytes / 104857.6) / 10}MB`);

// 한 줄: 이름·크기·종류. 링크는 외부 링크 표시(경고색)와 호스트, 이 기기의 파일은 그 사실을 적는다.
function kindLabel(item) {
  if (item.kind === 'link') return `<span class="attach-ext">${t('attach.link', esc(item.host || ''))}</span>`;
  return `<span class="hint">${item.kind === 'path' ? t('attach.local') : t('attach.uploaded')}</span>`;
}
export function renderAttachList(items, { removeAttr = 'data-attach-remove', idKey = 'id', changes = {}, canRefresh = false, lockedReason = t('attach.locked.confirmed') } = {}) {
  if (!items?.length) return `<p class="hint">${t('attach.none')}</p>`;
  return `<ul class="attach-list">${items.map(item => `<li class="attach-line"><div><strong>${esc(item.name)}</strong> `
    + `<span class="hint">${item.size > 0 ? esc(fmtSize(item.size)) : t('attach.readLater')}</span> ${kindLabel(item)}`      // 프로젝트가 생기기 전 대기 목록의 경로·링크는 시작할 때 읽으므로 그때까지 크기를 모른다(0B로 보이지 않게)
    + `${item.preview ? `<details class="advanced-fold"><summary>${t('attach.preview')}</summary><pre class="prewrap">${esc(item.preview)}</pre></details>` : ''}</div>`
    + `${changes[item.id] === true ? `<p class="hint" role="status"><span class="pill warn">${t('attach.changed')}</span>${canRefresh ? ` <button type="button" data-attach-refresh="${esc(item.id)}">${t('attach.again')}</button>` : ` (${esc(lockedReason)})`}</p>` : ''}`
    + `${removeAttr ? `<button type="button" class="quiet" ${removeAttr}="${esc(item[idKey])}">${t('attach.remove')}</button>` : ''}</li>`).join('')}</ul>`;
}
export function renderAttachErrors(errors) {
  if (!errors?.length) return '';
  const refused = errors.filter(e => !e.pending), waiting = errors.filter(e => e.pending);
  // 거절된 자료: 올라간 적이 없다. 이유와 지우기만 보이고 시작을 막지 않는다.
  const refusedBox = refused.length ? `<ul class="attach-refused" role="status">${refused.map(e => `<li>${esc(e.name)} — ${t('attach.refused', esc(e.reason))} `
    + `<button type="button" class="quiet" data-attach-dismiss="${esc(String(e.key ?? e.at ?? ''))}">${t('attach.refused.remove')}</button></li>`).join('')}</ul>` : '';
  const waitingBox = waiting.length ? `<div class="warning-box" role="alert"><strong>${t('attach.errors.title', waiting.length)}</strong><ul>${waiting.map(e => `<li>${esc(e.name)}: ${esc(e.reason)}</li>`).join('')}</ul>`
    + `<p class="hint">${t('attach.errors.hint')}</p><button type="button" data-attach-dismiss="">${t('attach.errors.skip')}</button></div>` : '';
  return refusedBox + waitingBox;
}
// 추가 입력: 파일(여러 개), 링크, 이 기기의 경로(로컬 화면만, 내용이 모델에게 보내진다는 확인 체크). scope: home | page.
export function renderAttachControls(scope, { local = false, busy = false, confirmed = false } = {}) {
  // 첨부는 파일 올리기와 이 기기의 파일 경로 두 가지뿐이다(링크 첨부는 없앴다).
  // 첨부 내용이 모델에게 보내진다는 확인을 먼저 체크해야 켜진다. 꺼진 컨트롤은 같은 비활성 모양이고, 누르거나 파일을 끌어 놓으면 체크박스로 안내한다(attachments.js).
  const off = busy || !confirmed ? ' disabled' : '';
  const note = `<span class="hint attach-gate-note" data-attach-confirm-note${confirmed ? ' hidden' : ''}>${t('attach.gate')}</span>`;
  const gate = inner => `<span class="attach-gate" data-attach-gate>${inner}${note}</span>`;
  const path = local ? `<div class="attach-path"><label>${t('attach.path.label')}<span class="input-action"><input data-attach-path-input="${scope}" autocomplete="off" `
    + `placeholder="${t('attach.path.placeholder')}" aria-label="${t('attach.path.aria')}"><button type="button" data-browse="[data-attach-path-input='${scope}']">${t('attach.path.browse')}</button></span></label>`
    + `${gate(`<button type="button" data-attach-path-add="${scope}"${off}>${t('attach.path.add')}</button>`)}</div>`
    : `<p class="hint attach-path-local">${t('attach.path.localOnly')}</p>`;
  return `<div class="attach-controls" data-attach-drop="${esc(scope)}"><label class="attach-confirm"><input type="checkbox" data-attach-confirm="${scope}" data-attach-path-confirm="${scope}"${confirmed ? ' checked' : ''}> ${t('attach.consent')}</label>`
    + `<p class="hint attach-confirm-note" data-attach-confirm-note role="status"${confirmed ? ' hidden' : ''}>${t('attach.consent.need')}</p>`
    + `<p class="hint">${t('attach.drop')}</p><label>${t('attach.upload')} <span class="attach-file-info">(${ALLOWED_EXTENSIONS.join(' ')}, ${t('attach.perFile')})</span>${gate(`<input type="file" multiple data-attach-file="${scope}" `
    + `accept="${ALLOWED_EXTENSIONS.join(',')}"${off}>`)}</label>${path}</div>`;
}
// 홈 접수 상자의 접는 첨부 영역(프로젝트가 생기기 전): pending = [{ key, name, size, kind, host? }]
export function renderHomeAttach(pending, { local = false, busy = false, scope = 'home', confirmed = false } = {}) {
  const list = renderAttachList(pending, { removeAttr: 'data-attach-pending-remove', idKey: 'key' });
  return `<p class="hint">${esc(t('attach.note'))}</p>${list}${renderAttachControls(scope, { local, busy, confirmed })}`;
}
// 접수 페이지의 첨부 패널. editable: 지금 바꿀 수 있는 단계(setup·질문 대기·멈춤)인가.
export function renderAttachPanel(intake, { local = false, editable = false, busy = false, review = false, confirmed = false, changes = {} } = {}) {
  const items = intake?.attachments || [], errors = [...(intake?.attachmentErrors || [])];
  for (const upload of intake?.attachmentUploads || []) if (['pending', 'failed'].includes(upload.status))
    errors.push({ name: upload.name, reason: t('attach.pending'), pending: true });
  return `<section class="card attach-card" aria-label="${t('attach.panel.label')}"><h2>${t('attach.panel.title', items.length)}</h2><p class="hint">${esc(t('attach.note'))}</p>${review ? `<p class="hint" role="status">${t('attach.panel.review', t('intake.spec.fix'))}</p>` : ''}`
    + `${renderAttachErrors(errors)}${renderAttachList(items, { removeAttr: editable ? 'data-attach-remove' : '', changes, canRefresh: editable, lockedReason: intake?.status === 'asking' ? t('attach.locked.asking') : t('attach.locked.confirmed') })}`
    + `${editable ? renderAttachControls('page', { local, busy, confirmed }) : `<p class="hint">${t('attach.panel.locked')}</p>`}</section>`;
}
// 파일 선택 검사(브라우저 쪽 1차 검사, 서버가 다시 검사한다). 반환: 거절 이유 또는 null.
export function fileProblem(name, size) {
  const lower = String(name || '').toLowerCase(), dot = lower.lastIndexOf('.');
  if (dot <= 0 || !ALLOWED_EXTENSIONS.includes(lower.slice(dot))) return t('attach.file.type', name, ALLOWED_EXTENSIONS.join(' '));
  if (size > MAX_FILE_BYTES) return t('attach.file.size', name);
  return null;
}
