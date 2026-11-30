// 자동 진행 카드(WO-14, 순수 함수: DOM·네트워크 없음): 지금 단계·다음 개입 지점·「멈추기/이어서」·모드 전환·누적 횟수. 모든 글은 이스케이프한다.
// 서버가 project.autopilot.stage/next를 적어 둔다(autopilotStage). 자동이 채운 값이 있는 사양에는 확정 뒤에도 고칠 곳을 알린다.
import { esc } from '../shared/esc.js';
import { t, dateLocale } from '../i18n/index.js';
export const hasAutoValues = intake => Object.values(intake?.sources || {}).some(source => source?.auto === true);
// 예산 줄과 바꾸는 칸: 쓴 양(이번 계산 시작 뒤)/상한. 상한이 없으면 「상한 없음」. 값은 서버가 다시 검사한다.
export function renderBudget(ap) {
  const budget = ap.budget, base = ap.budgetBase || {};
  const used = { rounds: Math.max(0, (ap.autoRounds || 0) - (base.rounds || 0)), goals: Math.max(0, (ap.started || 0) - (base.goals || 0)) };
  const part = key => (budget?.[key] ? t(`quiet.auto.part.${key}`, key === 'minutes' ? '' : `${used[key]}/`, budget[key]) : null);
  const line = budget ? [part('rounds'), part('goals'), part('minutes')].filter(Boolean).join(' · ')
    : t('quiet.auto.noLimit');
  const field = (key, label) => `<label>${label}<input type="number" min="1" max="100000" inputmode="numeric" data-auto-budget="${key}" data-k="auto-budget:${key}"` +
    ` value="${esc(budget?.[key] ?? '')}"` +
    ` placeholder="${t('quiet.auto.emptyNoLimit')}"></label>`;
  return `<p class="hint" data-auto-budget-line>${t('quiet.auto.budgetLine', esc(line))}</p>`
    + `<details class="advanced-fold" data-k="auto-budget-fold"><summary>${t('quiet.auto.changeBudget')}</summary><div class="two-col">${field('rounds', t('quiet.auto.field.rounds'))}${field('goals', t('quiet.auto.field.goals'))}`
    + `${field('minutes', t('quiet.auto.field.minutes'))}</div><div class="intake-actions"><button type="button" data-auto-action="budget">${t('quiet.auto.save')}</button>`
    + `<button type="button" class="quiet" data-auto-action="budget-off">${t('quiet.auto.limitOff')}</button></div></details>`;
}
export function renderAutopilotCard(project) {
  const ap = project?.autopilot, intake = project?.intake;
  if (!ap || !intake || intake.status === 'setup') return '';
  const auto = ap.mode === 'auto', stopped = Boolean(ap.stopped);
  const stage = stopped ? t('quiet.auto.stopped') : auto ? (ap.stage || t('quiet.auto.running')) : t('quiet.auto.stepMode');
  const next = stopped ? (ap.stopped.hint || '') : auto ? (ap.next ?? '') : t('quiet.auto.manualNext');
  const c=ap.usageCoverage, tokenText=c ? (c.measured ? t('quiet.auto.tokens', (ap.tokens ?? 0).toLocaleString(dateLocale())) : t('quiet.auto.tokensUnknown'))
    + t('quiet.auto.tokenCoverage', c.partial, c.unknown) : t('quiet.auto.tokensUnknown');
  const stats = t('quiet.auto.stats', ap.steps || 0, ap.calls || 0, tokenText, ap.started || 0);
  const buttons = auto
    ? (stopped ? `<button type="button" class="primary" data-auto-action="resume">${t('quiet.auto.resume')}</button>`
      : `<button type="button" data-auto-action="stop">${t('quiet.auto.stop')}</button>`) + `<button type="button" class="quiet" data-auto-action="step">${t('quiet.auto.toStep')}</button>`
    : `<button type="button" data-auto-action="auto">${t('quiet.auto.toAuto')}</button>`;
  const notice = auto && intake.status === 'confirmed' && hasAutoValues(intake)
    ? `<p class="hint" data-auto-notice>${t('quiet.auto.notice', `<button type="button" class="link-button" data-open-intake="${esc(project.id)}">${t('quiet.auto.here')}</button>`)}</p>` : '';
  return `<section class="card autopilot-card" aria-label="${t('quiet.auto.title')}"><div class="section-title"><div><h2>${t('quiet.auto.title')}</h2>`
    + `<p><span class="pill">${esc(auto ? t('quiet.auto.mode') : t('quiet.auto.stepMode'))}</span> <strong>${esc(stage)}</strong></p>`
    + `${next ? `<p class="hint">${t('quiet.auto.next', esc(next))}</p>` : ''}</div><div class="intake-actions">${buttons}</div></div>`
    + `${stopped ? `<p class="warning-box" role="status">${esc(ap.stopped.reason)}</p>` : ''}`
    + `${ap.nightHold && auto && !stopped ? `<p class="hint">${esc(t('quiet.auto.night'))}</p>` : ''}${notice}<p class="hint">${esc(stats)}</p>`
    + `<p class="hint">${t('quiet.auto.statsNote')}</p>`
    + `${auto ? `<p class="hint" data-night-run-line>${esc(ap.nightRun ? t('quiet.auto.nightRunOn') : t('quiet.auto.nightRunOff'))} <button type="button" class="link-button" data-auto-action="${ap.nightRun ? 'night-off' : 'night-on'}">${ap.nightRun ? t('quiet.turnOff') : t('quiet.turnOn')}</button></p>` : ''}${auto ? `${renderBudget(ap)}<p class="hint">${esc(t('quiet.auto.safeNote'))}</p>` : ''}</section>`;
}
