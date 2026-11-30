// 수동 완료 확인(사용자 결정) 창의 내용을 그리는 순수 함수. 판단할 대상(에이전트의 마지막 결과·완료 조건별 판정)을 보이고,
// 승인은 결과를 확인했다고 표시한 뒤에만 켜지며 판정은 빈 값으로 시작한다(보지 않고 저장해 완료되는 일이 없게). 모든 글은 이스케이프한다.
import { renderSummaryBlock, summaryOf } from './reply-summary.js';
import { esc } from '../shared/esc.js';
import { deniedWords } from '../shared/denied-words.js';
import { clipWords } from '../shared/clip-words.js';
import { t } from '../i18n/index.js';
export const SUMMARY_CHARS = 600, FULL_CHARS = 48000;
const STATUS = ['passed', 'failed', 'pending'];
const statusLabel = id => (STATUS.includes(id) ? t(`goals.manual.status.${id}`) : null);

// 사용자 확인이 가리키는 결과: 이 목표의 마지막 전달(서버의 승인 검사와 같은 전달).
export const lastResult = (run, deliveries = []) => (deliveries || []).find(d => d.id === run?.lastDeliveryId && d.runId === run.id) ?? null;
export function resultSummary(delivery) {
  const text = String(delivery?.result ?? '').trim();
  return { text, short: text.slice(0, SUMMARY_CHARS), long: text.length > SUMMARY_CHARS, full: text.slice(0, FULL_CHARS), cut: text.length > FULL_CHARS };
}
const oneLine = value => String(value ?? '').split('\n')[0].trim();
// 권장안이 「수정 요청」인지(보이는 경고에만 쓴다. 판정·권한에 영향 없음).
const FIX_ADVICE = /(?:수정|보완)\s*(을\s*|을 먼저\s*)?(요청|지시|하도록|해야)|고치(?:세요|도록|라고|는 것|기를|어야|게 하|고 (?:다시|나서))|고쳐(?:야| 주| 달)|\brequest(ing)?\s+(a\s+|the\s+)?(fix(es)?|changes?|revisions?|rework)\b|\bfix(es)?\s+(it\s+|them\s+)?(before|first)\b|\bneeds?\s+(a\s+)?fix/i;
const adviceText = value => (typeof value === 'string' ? value.trim().replace(/^(결정 필요|막힌 점|Decision needed|Blocker)\s*:\s*/i, '') : '');
const currentJudgment = run => (run.decisionNotice && run.decisionRequested === `${run.version}:${run.iteration}:${run.reviewedIteration || 0}:${run.lastDeliveryId}` ? run.decisionNotice : null);
// 「문제가 있으면 수정을 요청하세요」 같은 조건부 말과, 완료를 권하면서 이유로 「고칠 수 없다」를 적은 말은 수정 권장이 아니다(2026-11-29: 완료를 권한 글에 반대 경고가 떴다).
const CONDITIONAL = /(?:있|없|보이|않|아니|맞|틀리)(?:으면|면)|라면|다면|경우|\bif\b|\bunless\b|\botherwise\b/i;
const APPROVE_ADVICE = /완료(?:로)?\s*(?:정하|처리하|하세요|해도|로 두)|승인(?:하세요|하기를|해도|하는 것을)|\bapprove\b|mark (?:it )?(?:as )?(?:done|complete)/i;
const ASKS_FIX = /(?:수정|보완)\s*(?:을|를)?\s*(?:먼저\s*)?(?:요청|지시)|고치세요|고쳐야|\brequest\w*\b/i;
function advisesFix(text) {
  const firm = text.split(/(?<=[.!?。])\s+|[,，]\s*/).filter(clause => !CONDITIONAL.test(clause));
  if (APPROVE_ADVICE.test(text) && !firm.some(clause => ASKS_FIX.test(clause))) return false;
  return firm.some(clause => FIX_ADVICE.test(clause));
}
export const recommendsFix = run => { const notice = currentJudgment(run); return Boolean(notice?.status === 'ready' && advisesFix(adviceText(notice.recommendation))); };
// 승인 창 맨 위의 총괄 판단(결함 120): 지금 결과에 대한 판단이 준비됐으면 권장안·이유를, 아직이면 검토 중임을 보인다. 대화에만 있던 「고쳐야 한다」를 못 보고 승인하지 않게 한다.
export function coordinatorAdvice(run) {
  const notice=currentJudgment(run);
  if (!notice) return '';
  if (notice.status === 'pending' && notice.deliveryId) return `<p class="warning-box" data-manual-advice>${t('goals.manual.advice.pending')}</p>`;
  const recommendation = adviceText(notice.recommendation);
  if (notice.status !== 'ready' || !recommendation) return '';
  const why = adviceText(notice.reason) || adviceText(notice.summary);
  return `<div class="warning-box" data-manual-advice><strong>${t('goals.manual.advice.title')}</strong> ${esc(clipWords(recommendation, 600))}`
    + `${why ? `<p class="prewrap">${esc(clipWords(why, 600))}</p>` : ''}</div>`;
}
// Use only a ready coordinator judgment bound to the current result and review iteration.
export function manualSuggestion(run) {
  const key = `${run.version}:${run.iteration}:${run.reviewedIteration || 0}:${run.lastDeliveryId}`;
  const notice=run.decisionNotice;
  const reason=typeof notice?.reason==='string' ? notice.reason.trim() : '';
  const recommendation=typeof notice?.recommendation==='string' ? notice.recommendation.trim() : '';
  if(notice?.status==='ready' && run.decisionRequested===key && (reason || recommendation)) {
    const parts=[t('goals.manual.suggest.review')];
    if(recommendation)parts.push(t('goals.manual.suggest.recommendation', recommendation.slice(0,1800)));
    if(reason)parts.push(t('goals.manual.suggest.reason', reason.slice(0,1800)));
    return parts.join('\n').slice(0,4000);
  }
  const unmet=(run.criteria || []).filter(c=>c.type!=='manual' && c.status!=='passed').map(c=>String(c.label || '').trim()).filter(Boolean);
  return (unmet.length ? t('goals.manual.suggest.unmet', unmet.join(' · ')) : t('goals.manual.suggest.general')).slice(0,4000);
}

export function renderManualBody({ run, criterion, deliveries = [], report = null, artifacts = [], readError = false } = {}) {
  if (!run || !criterion) return `<p class="warning-box">${t('goals.manual.noCriterion')}</p>`;
  const delivery = lastResult(run, deliveries), summary = resultSummary(delivery);
  const parsed = summaryOf(delivery);
  const onlyPath = parsed?.auto && !String(summary.text || '').replace(/(?:[A-Za-z]:)?(?:[\w.~-]+[\\/])+[\w.~-]+|[\w.-]+\.(?:md|txt|json|ya?ml|csv|log)/g, '')
    .replace(/결과|보고서|파일|경로|저장|확인|위치|입니다|있습니다|에서|참고|전문|완료|보기|\b(results?|reports?|files?|paths?|saved|check(ed)?|locations?|see|done|view|at|in|is|the)\b|[:：.,\s`()[\]-]/gi, '').trim();
  const head = parsed && !onlyPath ? renderSummaryBlock(parsed, { runId: run.id }) : `<p class="hint">${t('goals.manual.noSummary')}</p>`;
  const full = summary.text ? `<details data-manual-full><summary>${t('goals.manual.full', summary.text.length)}</summary>`
    + `<pre class="prewrap">${esc(summary.full)}${summary.cut ? t('goals.manual.cut') : ''}</pre></details>` : '';
  const result = summary.text ? head + full : `<p class="warning-box">${t('goals.manual.noResult')}</p>`;
  const reportBox = report ? `<section class="manual-report"><h3>${t('goals.manual.report')}</h3><p class="prewrap">${esc(report.summary)}</p>`
    + `<p class="hint">${t('goals.manual.report.hint')}</p>`
    + `<button type="button" data-manual-report-full>${t('goals.manual.readAll')}</button><pre class="prewrap" data-manual-report-text hidden></pre></section>` : '';
  const artifactBox = artifacts.length ? `<section><h3>${t('goals.manual.verifiedFiles')}</h3>${artifacts.map(file => `<div><strong>${esc(file.name)}</strong> `
    + `<button type="button" data-manual-artifact="${esc(file.id)}">${t('goals.manual.readAll')}</button><pre class="prewrap" data-manual-artifact-text hidden></pre></div>`).join('')}</section>` : '';
  const files = Array.isArray(run.changedFiles) && run.changedFiles.length
    ? `<h3>${t('goals.manual.changedFiles')}</h3><ul>${run.changedFiles.slice(0, 30).map(f => `<li><code>${esc(f)}</code></li>`).join('')}</ul>` : '';
  const rows = (run.criteria || []).map(c => {
    const evidence = (c.evidence || []).at(-1);
    const mark = c.id === criterion.id ? ' class="current-criterion"' : '', state = statusLabel(c.status) ?? c.status ?? t('goals.manual.status.pending');
    const hash = evidence?.hash ? ` <code>${esc(String(evidence.hash).slice(0, 12))}</code>` : '';
    return `<tr${mark}><th scope="row">${esc(c.label)}</th><td>${esc(state)}</td>`
      + `<td class="hint">${esc(oneLine(evidence?.detail).slice(0, 160))}${hash}</td></tr>`;
  }).join('');
  return `<div data-manual-result="${esc(delivery?.id ?? '')}"></div><p class="hint">${esc(run.goal ? oneLine(run.goal).slice(0, 120) : '')}</p>`
    + `${coordinatorAdvice(run)}${run.accessNarrowed?.commands?.length ? `<p class="warning-box" data-manual-narrowed>${t('goals.manual.narrowed', esc(deniedWords(run.accessNarrowed).map(([key, value]) => t(key, value)).join(', ')))}</p>` : ''}${readError ? `<p class="warning-box">${t('goals.manual.readError')}</p>` : ''}${reportBox}${artifactBox}<section class="manual-result"><h3>${t('goals.manual.lastResult')}</h3>${result}</section>${files}`
    + `<section><h3>${t('goals.manual.verdicts')}</h3><table class="criteria-table"><thead><tr><th>${t('goals.manual.column.criterion')}</th><th>${t('goals.manual.column.verdict')}</th><th>${t('goals.manual.column.evidence')}</th></tr></thead><tbody>${rows}</tbody></table>`
    + `<p class="hint">${t('goals.manual.deciding')} <strong>${esc(criterion.label)}</strong></p></section>`
    + `<div class="decision-text decision-suggest"><label class="decision-suggest-label" for="manual-detail"><span>${t('goals.manual.instruction')}</span><textarea id="manual-detail" rows="3" maxlength="4000"></textarea></label><button type="button" class="decision-suggest-button" data-manual-suggest>${t('goals.manual.insert')}</button></div>`
    + `<label class="manual-seen check-label"><input type="checkbox" data-manual-seen> ${t('goals.manual.seen')}</label>`
    + `<div class="actions"><button type="button" class="primary" data-manual-decide="approve" disabled>${t('goals.manual.approve')}</button>${recommendsFix(run) ? `<span class="hint caution" data-manual-warn>⚠ ${t('goals.manual.advice.fixWarning')}</span>` : ''}`
    + `<button type="button" data-manual-decide="revise">${t('goals.manual.revise')}</button></div>`
    + `<p class="hint">${t('goals.manual.footer')}</p>`;
}
export const manualReady = ({ seen = false } = {}) => ({ approve: Boolean(seen), revise: true });
// 버튼을 눌렀을 때 서버로 보낼 것. 승인은 결과를 확인했다는 표시가 있어야 하고 본 결과의 id(seen)를 함께 보낸다(서버가 최신 결과와 같은지 확인한다).
// 수정 요청은 지시가 있어야 한다. 반환: { error } 또는 { body }.
export function manualRequest({ approve, seenChecked = false, detail = '', resultId = '', criterionId } = {}) {
  const note = String(detail ?? '').trim();
  if (approve && !seenChecked) return { error: t('goals.manual.error.notSeen') };
  if (approve && !resultId) return { error: t('goals.manual.error.noResult') };
  if (!approve && !note) return { error: t('goals.manual.error.noNote') };
  return { body: { criterionId, passed: Boolean(approve), detail: note, ...(approve ? { seen: resultId } : {}) } };
}
