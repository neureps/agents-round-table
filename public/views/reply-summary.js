// 회신 요약 소제목(순수 함수: DOM·네트워크 없음): 결론·다음 할 일·상태를 맨 위에 크게 보이고 상세는 「자세히 보기」로 접는다. 모든 글은 이스케이프한다.
// 서버가 전달의 summary({conclusion,next,state} 또는 null)를 저장한다. 없으면 회신 앞 두 문장을 자동 발췌한다(auto: true).
// 앞 두 문장(코드 블록·JSON 덩어리·머리말은 건너뛴다). 비어 있으면 ''.
import { excerpt } from '../shared/reply-text.js';
import { esc } from '../shared/esc.js';
import { t } from '../i18n/index.js';
export { excerpt };
export function summaryOf(delivery) {
  const found = delivery?.summary;
  if (found && (found.conclusion || found.next || found.state)) return { ...found, auto: found.auto === true };
  const text = excerpt(delivery?.result);
  return text ? { conclusion: text, next: null, state: null, auto: true } : null;
}
export const ACCESS_WORDS = /접근|ssh|네트워크|권한|허용|\baccess\b|\bnetwork\b|\bpermissions?\b|\ballow(ed)?\b/i;
const TONE = { 완료: 'run', 막힘: 'stop', '부분 완료': 'wait' };
const STATE_KEYS = { 완료: 'done', 막힘: 'blocked', '부분 완료': 'partly' };      // 저장 값은 그대로, 보이는 글자만 화면 언어
// 「다음 할 일」 글에서 사용자가 누를 수 있는 동작을 고른다(문구에 그 말이 있을 때만).
export function nextActions(next, { runId = null } = {}) {
  const text = String(next ?? ''), out = [];
  // 접근·네트워크 관련 문구에는 버튼을 만들지 않는다: 에이전트가 쓴 글이 권한을 유도하지 못하게 하고 「에이전트의 제안」이라고만 밝힌다(허용은 사람이 직접 판단한다).
  if (/승인|결정|확인해|검토|\b(approv\w*|decide|decision|confirm\w*|review\w*)\b/i.test(text) && !ACCESS_WORDS.test(text)) out.push({ label: t('decisions.summary.openInbox'), attr: 'data-open-decisions' });
  if (runId && /고치|수정|목표|범위|다시|\b(fix\w*|edit\w*|goal|scope|again|retry)\b/i.test(text)) out.push({ label: t('decisions.summary.openGoal'), attr: `data-run="${esc(runId)}"` });
  return out;
}
// summary: summaryOf의 결과. detail: 접어 둘 상세 HTML(이미 이스케이프된 것). options.runId: 동작 버튼이 목표를 열 때.
export function renderSummaryBlock(summary, { detail = '', runId = null } = {}) {
  if (!summary) return detail ? `<details class="reply-detail"><summary>${t('decisions.summary.more')}</summary>${detail}</details>` : '';
  const shown = STATE_KEYS[summary.state] ? t(`decisions.summary.state.${STATE_KEYS[summary.state]}`) : summary.state;
  const state = summary.state ? `<span class="badge ${TONE[summary.state] ?? 'wait'}">${esc(shown)}</span> ` : '';
  const title = summary.conclusion ? `${summary.auto ? '' : t('decisions.summary.conclusion')}${esc(summary.conclusion)}` : '';
  const head = title || state ? `<h3 class="rs-conclusion">${state}${title}</h3>` : '';
  const actions = nextActions(summary.next,
    { runId }).map(action => `<button type="button" class="quiet" ${action.attr}>${esc(action.label)}</button>`).join('');
  return `<div class="reply-summary${summary.auto ? ' is-auto' : ''}">`
    + head
    + `${summary.next ? `<p class="rs-next"><strong>${t('decisions.summary.next')}</strong> ${esc(summary.next)}</p>` : ''}`
    + `${summary.next && ACCESS_WORDS.test(summary.next) ? `<p class="hint rs-suggestion">${t('decisions.summary.accessHint')}</p>` : ''}`
    + `${actions ? `<div class="rs-actions">${actions}</div>` : ''}`
    + `<p class="hint rs-source">${summary.auto ? t('decisions.summary.auto') : t('decisions.summary.byAgent')}</p></div>`
    + (detail ? `<details class="reply-detail"><summary>${t('decisions.summary.more')}</summary>${detail}</details>` : '');
}
