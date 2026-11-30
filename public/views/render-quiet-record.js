// 「방해금지 기록」 패널(설계 §7). 순수 함수: 상태를 받아 HTML만 만든다.
// 구성: 요약 카드 → 다시 진행할 것(이어서 진행) → 확인하면 좋은 가정(맞음 / 다르게) → 참고 기록(기본 접힘). 이전 방해금지 기간은 위의 선택에서 고른다.
import { accessKindName } from '../shared/labels.js';
import { esc } from '../shared/esc.js';
import { t, dateLocale } from '../i18n/index.js';
const when = ms => Number.isFinite(ms) ? new Date(ms).toLocaleString(dateLocale(), { hour12: false, month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit' }) : t('quiet.record.timeUnknown');
// 「다시 진행할 것」 미처리 개수 배지: 방해금지 중에는 보이지 않는다(알림·배지만 끈다).
export const quietResumeBadge = project => project?.quietMode?.enabled === true ? 0 : (Number.isSafeInteger(project?.quietRecord?.resumeOpen) ? project.quietRecord.resumeOpen : 0);
const WHO = ['lead', 'reviewer', 'system', 'user'];

function reviewLine(item) {
  if (!item.review?.length) return '';
  return `<p class="hint">${t('quiet.record.review', item.review.map(r => `${t('quiet.record.reviewRound', r.round, r.verdict === 'pass' ? t('quiet.record.reviewPass') : t('quiet.record.reviewAlternative'))}${r.alternatives?.length ? `: ${r.alternatives.map(esc).join(' / ')}` : ''}`).join(' · '))}</p>`;
}
function detail(item) {
  const evidence = item.evidence?.length ? `<p class="hint">${t('quiet.record.evidence', item.evidence.map(esc).join(' · '))}</p>` : '';
  const checkpoint = item.reversible?.checkpoint ? `<p class="hint">${t('quiet.record.undo', esc(item.reversible.checkpoint))}</p>` : '';
  return `${item.rationale ? `<p class="qr-why">${esc(item.rationale)}</p>` : ''}${reviewLine(item)}${evidence}${checkpoint}`;
}
function resolvedNote(item) {
  const r = item.resolution;
  if (!item.resolvedAt || !r) return '';
  const text = r.action === 'completed' ? t('quiet.record.done.completed') : r.action === 'reopened' ? t('quiet.record.done.reopened') : r.action === 'reopen_waiting' ? t('quiet.record.done.reopenWaiting') : r.action === 'confirm' ? t('quiet.record.done.confirm') : r.action === 'dropped' ? t('quiet.record.done.dropped') : r.action === 'allowed_once' ? t('quiet.record.done.allowedOnce') : r.action === 'goal_replaced' ? t('quiet.record.done.goalReplaced') : r.action === 'goal_completed' ? t('quiet.record.done.goalCompleted') : r.action === 'revise' ? t('quiet.record.done.revise') : r.result === 'resumed' ? t('quiet.record.done.resumed')
    : r.result === 'left_paused' ? t('quiet.record.done.leftPaused') : t('quiet.record.done.newCandidate');
  return `<p class="hint qr-resolved">${esc(text)} · ${esc(when(item.resolvedAt))}</p>`;
}
function head(item) {
  return `<div class="qr-head"><strong>${esc(item.goalTitle || item.kindLabel)}</strong><span class="badge">${esc(item.kindLabel)}</span>`
    + `<span class="hint">${esc(WHO.includes(item.decidedBy) ? t(`quiet.record.who.${item.decidedBy}`) : item.decidedBy)} · ${esc(when(item.at))}</span></div>`;
}
// 필요한 접근: 지금 정책이 덮는 것은 「허용됨」, 앱이 정책에 더할 수 있는 것은 버튼으로, 나머지(네트워크·모델 복사)는 따로 허용해야 한다고 적는다.
function needsBlock(item) {
  const needs = item.needs || [];
  if (!needs.length) return { html: '', addable: false };
  const rows = needs.map(n => `<li>${esc(accessKindName(n.kind))}: <code>${esc(n.value)}</code> <span class="hint">${n.covered ? t('quiet.record.need.covered') : n.auto ? t('quiet.record.need.addable') : t('quiet.need.separate')}</span></li>`).join('');
  const legend = needs.some(n => n.kind === 'allowedCommand' && !n.covered) ? `<p class="hint qr-legend">${t('quiet.record.legend')}</p>` : '';
  return { html: `<div class="qr-needs"><p class="hint">${t('quiet.record.needsTitle')}</p><ul>${rows}</ul>${legend}</div>`, addable: needs.some(n => !n.covered && n.auto) };
}
export function resumeRow(item, locked) {
  const open = !item.resolvedAt, needs = needsBlock(item);
  return `<li class="qr-item${open ? '' : ' qr-done'}" data-qr-id="${esc(item.id)}">${head(item)}<p>${esc(item.summary)}</p>${detail(item)}${needs.html}${resolvedNote(item)}`
    + (open ? `<div class="qr-actions">${needs.addable ? `<button type="button" data-qr-needs="${esc(item.id)}">${t('quiet.record.addAndRestart')}</button>` : ''}<button type="button"${needs.addable ? ' class="quiet"' : ''} data-qr-resume="${esc(item.id)}"${locked ? ' disabled' : ''}>${t('quiet.record.resume')}</button></div>`
      + (needs.addable ? `<p class="hint">${t('quiet.record.addHint')}</p>` : '') : '') + '</li>';
}
function confirmRow(item, locked, state) {
  const open = !item.resolvedAt, editing = state.reviseFor === item.id;
  if (item.kind === 'provisional_done') {      // 임시 완료(사용자 확인 대기): 확인하면 정식 완료, 거절하면 이유와 함께 다시 연다
    return `<li class="qr-item${open ? '' : ' qr-done'}" data-qr-id="${esc(item.id)}">${head(item)}<p>${esc(item.summary)}</p>${detail(item)}${resolvedNote(item)}`
      + (open ? `<div class="qr-actions"><button type="button" data-qr-prov-confirm="${esc(item.id)}"${locked ? ' disabled' : ''}>${t('quiet.record.confirmDone')}</button>`
        + `<button type="button" class="quiet" data-qr-revise-open="${esc(item.id)}" aria-expanded="${editing}"${locked ? ' disabled' : ''}>${t('quiet.record.reject')}</button></div>`
        + (editing ? `<div class="qr-revise"><label>${t('quiet.record.howFix')}<textarea rows="3" maxlength="2000" data-qr-note="${esc(item.id)}"${locked ? ' disabled' : ''}>${esc(state.note || '')}</textarea></label>`
          + `<button type="button" data-qr-prov-reject="${esc(item.id)}"${locked || !String(state.note || '').trim() ? ' disabled' : ''}>${t('quiet.record.rejectSend')}</button></div>` : '') : '') + '</li>';
  }
  return `<li class="qr-item${open ? '' : ' qr-done'}" data-qr-id="${esc(item.id)}">${head(item)}<p>${esc(item.summary)}</p>${detail(item)}${resolvedNote(item)}`
    + (open ? `<div class="qr-actions"><button type="button" data-qr-confirm="${esc(item.id)}"${locked ? ' disabled' : ''}>${t('quiet.record.correct')}</button>`
      + `<button type="button" class="quiet" data-qr-revise-open="${esc(item.id)}" aria-expanded="${editing}"${locked ? ' disabled' : ''}>${t('quiet.record.differently')}</button></div>`
      + (editing ? `<div class="qr-revise"><label>${t('quiet.record.howDifferent')}<textarea rows="3" maxlength="2000" data-qr-note="${esc(item.id)}"${locked ? ' disabled' : ''}>${esc(state.note || '')}</textarea></label>`
        + `<button type="button" data-qr-revise-send="${esc(item.id)}"${locked || !String(state.note || '').trim() ? ' disabled' : ''}>${t('quiet.record.makeRevision')}</button></div>` : '') : '') + '</li>';
}
function plainRow(item) {
  if (item.collapsed) return `<li class="qr-plain" data-qr-ids="${esc(item.ids.join(','))}"><span>${esc(item.summary)}</span><span class="hint">${esc(when(item.oldestAt))} ~ ${esc(when(item.at))}</span></li>`;
  return `<li class="qr-plain" data-qr-id="${esc(item.id)}"><span>${esc(item.kindLabel)} · ${esc(item.summary)}</span><span class="hint">${esc(when(item.at))}</span></li>`;
}
export function renderSummaryCard(card) {
  if (!card) return '';
  const c = card.counts || {};
  const top = (list, label) => list?.length ? `<p class="hint">${label}: ${list.map(x => esc(x.goalTitle || x.summary)).join(' · ')}</p>` : '';
  return `<section class="card qr-summary" data-qr-summary><h3>${t('quiet.record.summaryTitle')}</h3><p class="hint">${esc(when(card.startedAt))} ~ ${esc(when(card.endedAt))}</p>`
    + `<ul class="qr-counts"><li>${t('quiet.record.count.completed', esc(c.completed ?? 0))}</li><li>${t('quiet.record.count.skipped', esc(c.skipped ?? 0))}</li><li>${t('quiet.record.count.hardStops', esc(c.hardStops ?? 0))}</li>`
    + `<li>${t('quiet.record.count.assumptions', esc(c.assumptions ?? 0))}</li>${c.provisionalOpen ? `<li>${t('quiet.record.count.provisional', esc(c.provisionalOpen))}</li>` : ''}</ul>`
    + top(card.resume, t('quiet.record.topResume', esc(c.resumeOpen ?? 0))) + top(card.confirm, t('quiet.record.topConfirm', esc(c.confirmOpen ?? 0)))
    + (card.checkpoints?.length ? `<p class="hint">${t('quiet.record.checkpoints', card.checkpoints.map(x => `<code>${esc(x)}</code>`).join(' '))}</p>` : '')
    + (card.leadNarrative ? `<p>${esc(card.leadNarrative)}</p>` : '') + '</section>';
}
const section = (title, hint, body, extra = '') => `<section class="qr-section"><h3>${esc(title)}</h3>${hint ? `<p class="hint">${esc(hint)}</p>` : ''}${body}${extra}</section>`;
const empty = () => `<p class="hint qr-empty">${t('quiet.record.empty')}</p>`;

export function renderQuietRecord(state) {
  if (!state?.data) return `<section class="card quiet-record-panel"><h2>${t('quiet.record.title')}</h2>${state?.error
    ? `<p class="autonomy-error" role="alert">${esc(state.error)}</p><button type="button" data-qr-reload>${t('quiet.reload')}</button>` : `<p role="status">${t('quiet.record.loading')}</p>`}</section>`;
  const { data } = state, locked = data.quietOn === true, lists = state.lists || {};
  const generations = data.generations || [];
  const picker = generations.length > 1 ? `<label class="qr-gen">${t('quiet.record.period')}<select data-qr-generation>${generations.map(g => `<option value="${esc(g.generation)}"${g.generation === data.generation ? ' selected' : ''}>`
    + `${g.current ? t('quiet.record.periodNow') : ''}${esc(g.startedAt ? when(g.startedAt) : `#${g.generation}`)}${g.endedAt ? ` ~ ${esc(when(g.endedAt))}` : ''}</option>`).join('')}</select></label>` : '';
  const current = generations.find(g => g.generation === data.generation)?.current === true;
  const resume = lists.resume?.items || [], confirm = lists.confirm?.items || [], none = lists.none?.items || [];
  const more = key => lists[key]?.next ? `<button type="button" class="quiet" data-qr-more="${key}">${t('quiet.record.more')}</button>` : '';
  return `<section class="card quiet-record-panel" aria-busy="${state.busy === true}"><h2>${t('quiet.record.title')}</h2>${picker}`
    + (locked ? `<p class="autonomy-locked" role="status">${t('quiet.record.locked')}</p>` : '')
    + (current && locked ? '' : renderSummaryCard(data.summary))
    + (state.error ? `<p class="autonomy-error" role="alert">${esc(state.error)}</p>` : '')
    + section(t('quiet.record.resumeTitle'), t('quiet.record.resumeHint'), resume.length ? `<ul class="qr-list">${resume.map(i => resumeRow(i, locked || state.busy)).join('')}</ul>` : empty(), more('resume'))
    + section(t('quiet.record.confirmTitle'), t('quiet.record.confirmHint'), confirm.length ? `<ul class="qr-list">${confirm.map(i => confirmRow(i, locked || state.busy, state)).join('')}</ul>` : empty(), more('confirm'))
    + `<details class="qr-refs" data-qr-refs><summary>${t('quiet.record.references', esc(lists.none?.total ?? none.length))}</summary>${none.length ? `<ul class="qr-plain-list">${none.map(plainRow).join('')}</ul>` : empty()}${more('none')}</details></section>`;
}
