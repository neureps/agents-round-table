// 프로젝트 접수(WO-10b/c)의 화면 조각. 순수 함수(DOM·네트워크 없음): 접수 양식의 총괄 모델 선택과 프로젝트 화면의 요구사항·사양 카드.
import { dropButton } from './render-drop-candidate.js';
import { esc } from '../shared/esc.js';
import { t } from '../i18n/index.js';

// 이름 표: 값은 읽을 때 화면 언어로 만든다.
const names = (prefix, ids) => Object.freeze(Object.defineProperties({}, Object.fromEntries(ids.map(id => [id, { enumerable: true, get: () => t(`${prefix}.${id}`) }]))));
export const INTAKE_STATUS = names('spec.status', ['setup', 'asking', 'waiting', 'review', 'confirmed', 'failed']);
const FIELD_LABELS = names('spec.field', ['outcome', 'scope_in', 'scope_out', 'done', 'constraints', 'workMode', 'limits', 'hardware', 'decisions']);

export { renderSetupForm, setupModelFields, setupReady } from './render-intake-lead.js';
// 작업 방식 칸의 저장값은 한국어 이름이다(판정에 쓴다): 보일 때만 화면 언어로 바꾼다.
const WORK_MODE_KEYS = Object.freeze({ '혼자': 'solo', '실행 + 리뷰': 'review', '총괄 + 실행 + 리뷰': 'lead', '총괄 + 실행 (2명)': 'pair' });
const shownValue = (key, value) => (key === 'workMode' && WORK_MODE_KEYS[value] ? t(`spec.mode.${WORK_MODE_KEYS[value]}`) : value);

// 사양 표(칸·값·출처). 접수 카드와 접수 페이지가 같이 쓴다.
export function specTable(intake, { editable = false } = {}) {
  const rows = Object.entries(FIELD_LABELS).map(([key, label]) => {
    const value = intake.spec?.[key], source = intake.sources?.[key];
    // 출처: 첨부에서 인용한 값은 어느 첨부인지(링크는 외부 링크와 호스트를 경고색으로) 보여 사용자가 확정할 때 눈으로 본다.
    let from;
    if (!value) from = t('spec.from.open');
    else if (source?.lost) from = t('spec.from.lost');
    else if (source?.kind === 'answer') {
      // 필수 칸을 질문의 답으로 채웠으면 어느 질문의 답인지 함께 보인다(칸 전체의 내용이 아닐 수 있다).
      const asked = ['outcome', 'scope_in', 'done'].includes(key) ? (intake.questions || []).find(q => q.id === source.questionId)?.question : '';
      from = `${source.auto ? t('spec.from.auto') : t('spec.from.mine')}${asked ? ` · ${t('spec.from.asked', asked)}` : ''}`;
    }
    else if (source?.kind === 'setup') from = t('spec.from.setup');
    else if (source?.kind === 'proposal') from = t('spec.from.proposal', source.confirmed ? (source.confirmedBy === 'bulk' ? 'bulk' : 'yes') : 'open', source.basis);
    else if (source?.attachment) from = t('spec.from.attachment', source.attachmentName || source.attachment);
    else from = t('spec.from.request');
    const external = value && !source?.lost && source?.attachment && source.host ? ` <span class="attach-ext">${t('spec.from.link', esc(source.host))}</span>` : '';
    const proposal = editable && value && source?.kind === 'proposal' && source.confirmed !== true;      // 총괄 제안 칸은 하나씩 「맞음 / 고치기」
    const fix = editable && value && key !== 'workMode';      // 「고치기」는 값이 있는 모든 칸에(사용자 답·인용으로 채운 칸 포함)
    const actions = `${proposal ? `<div class="intake-actions"><button type="button" data-spec-confirm="${esc(key)}">${t('spec.yes')}</button></div>` : ''}${fix ? `<details class="advanced-fold" data-adv="spec-edit-${esc(key)}"><summary>${t('spec.fix')}</summary><label class="decision-text">${t('spec.fixOwn')}<textarea rows="3" maxlength="2000" data-spec-edit-text="${esc(key)}">${esc(value)}</textarea></label><button type="button" data-spec-edit-save="${esc(key)}">${t('spec.save')}</button></details>` : ''}`;
    return `<tr${source?.lost ? ' class="lost-source"' : ''}><th scope="row">${esc(label)}</th><td>${esc(shownValue(key, value) || '—')}</td><td `
      + `class="hint">${esc(from)}${external}${actions}</td></tr>`;
  }).join('');
  const externalLimits = intake.spec?.hardware && intake.spec?.limits
    ? `<details><summary>${t('spec.limits.summary')}</summary><p class="hint">${t('spec.limits.note')}</p></details>` : '';
  return `<table class="spec-table"><thead><tr><th>${t('spec.col.field')}</th><th>${t('spec.col.value')}</th><th>${t('spec.col.source')}</th></tr></thead><tbody>${rows}</tbody></table>` + externalLimits;
}
// 프로젝트 화면의 요구사항·사양 카드. 답은 결정함에서 받으므로 여기서는 상태와 채워진 값·출처만 보인다.
export function renderIntakeCard(project, { decisionCount = 0, busy = false, open: opened = false } = {}) {
  const intake = project?.intake;
  if (!intake) return '';
  const questions = intake.questions || [];
  const open = questions.filter(q => q.status === 'open').length, later = questions.filter(q => q.status === 'later').length;
  const waitsForYou = ['setup', 'waiting', 'review', 'failed'].includes(intake.status)
    || (intake.status === 'confirmed' && (intake.goalChoices || []).some(c => c.status === 'proposed'));
  const next = waitsForYou
    ? `<button type="button" class="primary" data-open-intake="${esc(project.id)}">${t('spec.discuss')}${decisionCount ? ` (${decisionCount})` : ''}</button>` : '';
  const files = intake.files?.document ? `<p class="hint">${t('spec.document')}<code>${esc(intake.files.document.split('/').pop())}</code></p>` : '';
  const firstProposed = (intake.goalChoices || []).find(c => c.status === 'proposed')?.index;
  const goals = (intake.firstGoals || []).map((g, i) => {
    const status = intake.goalChoices?.find(c => c.index === i)?.status;
    // 승인 카드는 한 번에 한 장: 첫 후보만 카드가 오고(진행 중인 목표가 없을 때), 나머지는 앞 목표가 끝나면 온다.
    const label = status === 'proposed' ? (i === firstProposed && !busy ? t('spec.goal.waiting') : t('spec.goal.next'))
      : ['created', 'skipped', 'starting'].includes(status) ? t(`spec.goal.${status}`) : t('spec.goal.candidate');
    const from = g.fromAttachment ? ` <span class="attach-ext">${t('spec.goal.fromAttachment', esc(g.fromAttachment.name))}</span>` : '';
    const drop = status === 'proposed' && intake.status === 'confirmed' ? ` ${dropButton(project.id, intake.goalChoices.find(c => c.index === i).id || `${project.id}:${i}`, g.title)}` : '';
    return `<li>${esc(g.title)} <span class="pill">${esc(label)}</span>${from}${drop}</li>`;
  }).join('');
  // 기본 접힘(누르면 펼침, 펼침은 기억한다): 제목 줄에 한 줄 요약. 「세부사항 협의하기」 버튼은 접혀 있어도 보인다.
  const summary = t('spec.summary', INTAKE_STATUS[intake.status] || intake.status, intake.round, open, later)
    + `${intake.lead ? t('spec.summary.lead', intake.lead.provider, intake.lead.model) : ''}`;
  return `<section class="card intake-card" aria-label="${t('spec.card.label')}"><details class="card-fold" data-adv="card-spec"${opened ? ' open' : ''}>`
    + `<summary><span class="fold-title"><h2>${t('spec.card.title')}</h2><span class="hint">${esc(summary)}</span></span></summary>`
    + (intake.status === 'failed' && intake.error ? `<p class="warning-box" role="status">${esc(intake.error)}</p>` : '')
    + `<details><summary>${t('spec.card.original')}</summary><p class="prewrap">${esc(intake.requirement)}</p></details>`
    + specTable(intake)
    + (goals ? `<h3>${t('spec.card.firstGoals')}</h3><ul>${goals}</ul>` : '') + files + `</details>${next ? `<div class="fold-actions">${next}</div>` : ''}</section>`;
}
