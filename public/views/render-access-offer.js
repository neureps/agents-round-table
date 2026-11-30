// 「에이전트에게 허용할 것」 목록(「필요한 접근」 카드와 같은 항목). 순수 함수: HTML만 만든다.
// 계획 승인·새 목표 칸(form): 버튼 없이 체크만 하고 「이 계획으로 진행」·「시작」을 누를 때 함께 허용한다. 자율 정책 화면: 「고른 접근 허용」 버튼.
import { esc } from '../shared/esc.js';
import { t } from '../i18n/index.js';

// 항목의 이름(번호·digest는 문장이 바뀌면 달라진다): 사용자가 바꾼 체크를 다시 그릴 때 이 이름으로 찾는다.
const itemId = (projectId, p) => JSON.stringify([projectId, p.what, p.value]);
const rows = (offer, projectId, off, chosen) => offer.pick.map(p => `<li class="approval-group-row"><label><input type="checkbox" data-access-pick="${esc(p.index)}" data-k="accesspick:${esc(projectId)}:${esc(offer.digest.slice(0, 8))}:${esc(p.index)}"${chosen ? ` data-access-id="${esc(itemId(projectId, p))}"` : ''}${chosen?.get(itemId(projectId, p)) ?? (p.needed !== false && !p.risky) ? ' checked' : ''}${off}> <strong>${esc(p.what)}</strong>: ${esc(p.value)}</label>`
  + `${p.why?.length ? ` <span class="hint access-why">${t('decisions.access.why', esc(p.why.join(' · ')))}</span>` : p.needed === false ? ` <span class="hint access-why">${t(p.codexTests ? 'decisions.access.codexTests' : 'decisions.access.optional')}</span>` : ''}`
  + `${p.risky ? ` <span class="hint">${t('decisions.card.risky')}</span>` : ''}</li>`).join('');

export function renderAccessOffer(offer, projectId, { disabled = false, form = false, chosen = null } = {}) {
  if (!offer?.pick?.length) return '';
  const off = disabled ? ' disabled' : '';
  return `<div class="access-offer"${form ? ' data-access-form' : ''} data-access-offer="${esc(projectId)}" data-access-digest="${esc(offer.digest)}"><strong>${t(form ? 'decisions.access.startHeading' : 'decisions.access.heading')}</strong>`
    + `<ul class="approval-group-list need-pick">${rows(offer, projectId, off, chosen)}</ul>`
    + (form ? '' : `<div class="btn-row"><button type="button" data-access-allow="${esc(projectId)}" data-access-digest="${esc(offer.digest)}"${off}>${t('decisions.access.allow')}</button></div>`)
    + `<p class="hint">${t('decisions.access.always')}</p></div>`;
}
// 칸에서 고른 것: { digest, picks } 또는 null.
export function accessChoice(root) {
  const box = root?.querySelector?.('[data-access-form]');
  if (!box) return null;
  const picks = [...box.querySelectorAll('[data-access-pick]')].filter(input => input.checked).map(input => Number(input.dataset.accessPick));
  return picks.length ? { digest: box.dataset.accessDigest, picks } : null;
}
