// 역할 구성 한 줄(순수 함수): 어느 에이전트가 어떤 역할로, 어떤 모델로 일하는지와 그 구성을 자동으로 정했는지/직접 골랐는지를 보인다.
// 목표 카드·목표 화면 상단은 실제 세션(run + sessions), 시작 전(빠른 시작·첫 목표 승인)은 서버의 구성 미리보기(quickPlan)로 같은 모양을 그린다.
import { modelDisplayName } from '../shared/model-names.js';
import { esc } from '../shared/esc.js';
import { PROVIDER_NAMES } from '../shared/labels.js';
import { t } from '../i18n/index.js';
const providerName = provider => PROVIDER_NAMES[provider] || String(provider || t('goals.line.agent'));
const modelText = (provider, model, effort) => `${providerName(provider)}${model ? `/${modelDisplayName(provider, model)}` : ''}${effort ? ` ${effort}` : ''}`;
// 자동 표시: 에이전트와 모델을 모두 자동으로 정했으면 '자동', 모두 직접 골랐으면 '직접 선택', 섞였으면 '일부 자동'. 정보가 없으면 표시하지 않는다.
export function autoMark(flags) {
  if (!flags) return '';
  if (flags.project) return t('goals.line.mark.setup');      // 프로젝트 접수 setup에서 정한 역할 구성
  const values = [flags.provider, flags.model].filter(value => typeof value === 'boolean');
  if (!values.length) return '';
  return values.every(Boolean) ? t('goals.line.mark.auto') : values.some(Boolean) ? t('goals.line.mark.partial') : t('goals.line.mark.manual');
}
const piece = ({ label, provider, model, effort, name, isNew, readOnly, mark }) => {
  const flags = [name ? esc(name) : '', isNew ? t('goals.line.newAgent') : '', readOnly ? t('goals.line.readOnly') : '', mark].filter(Boolean).join(' · ');
  const note = flags ? ` <span class="hint">(${flags})</span>` : '';
  return `<span class="role-piece"><strong>${esc(label)}</strong> ${esc(modelText(provider, model, effort))}${note}</span>`;
};
// 역할별 「자동/직접 선택/접수에서 정함」 표시(칩 툴팁과 역할 줄이 같은 함수를 쓴다).
export function roleMarks(run) {
  const auto = run?.rolesAuto;
  return { main: autoMark(auto ? { provider: auto.provider, model: auto.model, project: auto.project } : null),
    worker: auto?.project ? t('goals.line.mark.setup') : auto && typeof auto.worker === 'boolean' ? (auto.worker ? t('goals.line.mark.auto') : t('goals.line.mark.manual')) : '',
    reviewer: autoMark(auto ? { provider: auto.reviewerProvider, model: auto.reviewerModel, project: auto.project } : null) };
}
// 실제 목표의 구성. 총괄이 있으면(workerId) 총괄+실행, 아니면 실행 한 명. 리뷰는 읽기 전용이다.
export function roleLineOf(run, sessions = []) {
  const by = id => (sessions || []).find(s => s.id === id), pieces = [], auto = run?.rolesAuto;
  const main = by(run?.sessionId), worker = by(run?.workerId), reviewer = by(run?.reviewerId);
  if (main) pieces.push({ label: run.workerId ? t('labels.role.coordinator') : t('labels.role.worker'), provider: main.provider, model: main.model, effort: main.effort, name: main.name,
    mark: autoMark(auto ? { provider: auto.provider, model: auto.model, project: auto.project } : null) });
  if (worker) pieces.push({ label: t('labels.role.worker'), provider: worker.provider, model: worker.model, effort: worker.effort, name: worker.name,
    mark: roleMarks(run).worker });
  if (reviewer) pieces.push({ label: run.coordinatorId ? t('goals.line.pairLead') : t('labels.role.reviewer'), provider: reviewer.provider, model: reviewer.model, effort: reviewer.effort, name: reviewer.name, readOnly: true,
    mark: autoMark(auto ? { provider: auto.reviewerProvider, model: auto.reviewerModel, project: auto.project } : null) });
  return pieces;
}
export const renderRoleLine = (run, sessions) => {
  const pieces = roleLineOf(run, sessions);
  return pieces.length ? `<p class="role-line">${pieces.map(piece).join(' · ')}</p>` : '';
};
// 시작 전 구성 미리보기(서버 quickPlan의 lines).
export function renderPlanLine(plan, { lead = t('goals.line.startsWith') } = {}) {
  if (!plan) return '';
  if (plan.error) return `<p class="warning-box" role="status">${esc(plan.error)}</p>`;
  const pieces = (plan.lines || []).map(line => piece({ ...line, name: line.isNew ? '' : line.name,
    mark: line.auto?.project ? t('goals.line.mark.setup') : line.key === 'worker' ? (line.auto?.who ? t('goals.line.mark.auto') : t('goals.line.mark.manual')) : autoMark(line.auto) }));
  return pieces.length ? `<p class="role-line">${esc(lead)}: ${pieces.join(' · ')}</p>` : '';
}
