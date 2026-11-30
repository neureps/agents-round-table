import { modelDisplayName } from '../shared/model-names.js';
import { modelField, modelFieldFooter } from './render-model-field.js';
// 진행 중 프로젝트의 역할 바꾸기(WO-10e)의 화면 조각. 순수 함수(DOM·네트워크 없음): 대화상자 본문, 요청 본문 만들기, 진행 패널, 인계 접힘.

import { modelHelp, modelPlaceholder, modelStatus, modelEfforts } from './render-model-hint.js';
import { esc } from '../shared/esc.js';
import { PROVIDER_NAMES, readOnlyNote, readOnlyUnsupported, selectableProviderNames, providerDisabled, providerNote, offReasonHint } from '../shared/labels.js';
import { t } from '../i18n/index.js';
// 값은 읽을 때 화면 언어로 만든다.
export const STEP_LABELS = Object.freeze(Object.defineProperties({}, Object.fromEntries(['finishing', 'saving', 'rebinding', 'resuming', 'done', 'cancelled', 'failed']
  .map(id => [id, { enumerable: true, get: () => t(`goals.roles.step.${id}`) }]))));
const STEPS = ['finishing', 'saving', 'rebinding', 'resuming'];
const ACTIVE = new Set(STEPS);

// 한 역할의 공급자·모델·추론 강도 칸. 공급자를 "그대로"로 두면 모델·추론 강도 칸은 나오지 않는다.
// 카탈로그가 있는 공급자는 선택 목록(기본값이 골라짐), 없는 공급자(Codex·Gemini)는 직접 입력이다.
function roleFields(catalog, role, label, sel, { allowKeep = true } = {}) {
  const provider = sel.provider || '';
  const providers = selectableProviderNames(PROVIDER_NAMES, provider).map(([id, name]) => { const off = providerDisabled(id), locked = off || (role !== 'worker' && readOnlyUnsupported(id));return `<option value="${id}"${id === provider ? ' selected' : ''}${locked ? ' disabled' : ''}>${name}${providerNote(id)}${locked && !off ? ` — ${readOnlyNote()}` : ''}</option>`; }).join('');
  const keep = allowKeep ? `<option value=""${provider ? '' : ' selected'}>${t('goals.roles.keep')}</option>` : '';
  const head = `<label>${esc(label)}<select data-role="${role}" data-field="provider">${keep}${providers}</select></label>${offReasonHint(['antigravity'])}`;
  if (!provider) return head;
  const entry = catalog?.[provider] || { models: [], efforts: [], defaults: {} }, base = entry.defaults?.[role] || {};
  const model = sel.model ?? base.model ?? '', effort = sel.effort ?? base.effort ?? '';
  const models = modelField({ entry, attrs: `data-role="${role}" data-field="model"`, value: model, label: t('goals.roles.modelOf', label), placeholder: modelPlaceholder(entry, { required: role === 'lead', name: PROVIDER_NAMES[provider] }), defaultId: base.model, catalog, provider });
  const effortOptions = modelEfforts(entry, model, effort).map(e => `<option value="${esc(e)}"${e === effort ? ' selected' : ''}>${esc(e)}</option>`).join('');
  const efforts = `<select data-role="${role}" data-field="effort" aria-label="${t('goals.roles.effortOf', esc(label))}"><option value="">${t('goals.roles.providerDefault')}</option>${effortOptions}</select>`;
  const empty = entry.models.length ? '' : modelHelp(PROVIDER_NAMES[provider], entry, { required: role === 'lead' });
  return `${head}<div class="two-col"><label>${t('goals.roles.model')}${models}</label><label>${t('goals.roles.effort')}${efforts}</label></div>${modelFieldFooter(provider, entry, model, effort, { refresh: false })}${empty}`;
}

// 대화상자 본문. info: { project, hasReviewer, hasWorker, workers: [{id,name}], intake: 접수 중인가 }
export function renderRolesForm({ catalog, sel, info }) {
  if (info.idleConfig) {
    return `<p class="hint">${t('goals.roles.idleHint')}</p>`
      + roleFields(catalog, 'lead', t('labels.role.coordinator'), sel.lead || {}, { allowKeep: false })
      + (info.project.roles.worker ? roleFields(catalog, 'worker', t('labels.role.worker'), sel.worker || {}, { allowKeep: false }) : '')
      + (info.project.roles.reviewer ? roleFields(catalog, 'reviewer', t('labels.role.reviewer'), sel.reviewer || {}, { allowKeep: false })
        : info.project.roles.preset === 'pair'
          ? `<p class="hint">${t('goals.roles.pairHint')}</p>`
            + roleFields(catalog, 'reviewer', t('goals.roles.addReviewer'), sel.reviewer || {}, { allowKeep: true }) : '');
  }
  const lead = roleFields(catalog, 'lead', t('labels.role.coordinator'), sel.lead || {});
  const reviewer = info.hasReviewer && !info.intake ? roleFields(catalog, 'reviewer', t('labels.role.reviewer'), sel.reviewer || {}) : '';
  const worker = info.hasWorker && !info.intake
    ? (info.workers.length
      ? `<label>${t('labels.role.worker')}<select data-role="worker" data-field="sessionId"><option value=""${sel.worker ? '' : ' selected'}>${t('goals.roles.keep')}</option>${
        info.workers.map(w => `<option value="${esc(w.id)}"${w.id === sel.worker ? ' selected' : ''}>${esc(w.name)}</option>`).join('')}</select></label>`
      : `<p class="hint">${t('goals.roles.noWorkers')}</p>`)
    : '';
  const note = `<label>${t('goals.roles.note')}<input data-role="note" data-field="note" maxlength="1000" autocomplete="off" value="${esc(sel.note || '')}"
    placeholder="${t('goals.roles.notePlaceholder')}"></label>`;
  const intake = info.intake ? `<p class="hint">${t('goals.roles.intakeHint')}</p>` : '';
  const added = info.addReviewer ? `<p class="hint">${t('goals.roles.pairAddHint')}</p>` + roleFields(catalog, 'reviewer', t('goals.roles.addReviewer'), sel.reviewer || {}) : '';
  return `${added}${lead}${reviewer}${worker}${note}${intake}`
    + `<p class="hint">${t('goals.roles.handover')}</p>`;
}

// 요청 본문. 아무 역할도 고르지 않았거나 총괄 모델이 비었으면 null. 접수 중에는 총괄만 보낸다.
export function rolesPayload(sel, { intake = false, idleConfig = false } = {}) {
  const payload = {};
  const pick = part => ({ provider: part.provider, model: (part.model ?? '').trim() || null, effort: part.effort || null });
  if (idleConfig) {
    if (!sel.lead?.provider || !sel.lead.model?.trim()) return null;
    const payload = { confirm: true, lead: pick(sel.lead) };
    for (const role of ['worker','reviewer']) if (sel[role] && typeof sel[role] === 'object') {
      if (!sel[role].provider) return null;
      payload[role] = pick(sel[role]);
    }
    return payload;
  }
  if (sel.lead?.provider) {
    const lead = pick(sel.lead);
    if (!lead.model) return null;
    payload.lead = lead;
  }
  if (!intake && sel.reviewer?.provider) payload.reviewer = pick(sel.reviewer);
  if (!intake && sel.worker) payload.worker = { sessionId: sel.worker };
  if (!payload.lead && !payload.reviewer && !payload.worker) return null;
  if ((sel.note || '').trim() && !(sel.reviewer?.provider && !payload.lead && !payload.worker)) payload.note = sel.note.trim();
  return payload;
}
export const rolesReady = (sel, options) => rolesPayload(sel, options) !== null;

// 일시정지 패널 아래의 진행 단계. 진행 중이거나 멈췄을 때만 보인다(끝나면 한 줄 결과).
export function renderRoleChangePanel(project, { now = Date.now(), runs = [] } = {}) {
  const change = project?.roleChange;
  if (!change) return '';
  const lead = change.request?.lead ? t('goals.roles.change.lead', `${PROVIDER_NAMES[change.request.lead.provider] || change.request.lead.provider}/${change.request.lead.model ? modelDisplayName(change.request.lead.provider, change.request.lead.model) : t('goals.roles.providerDefault')}`) : '';
  const parts = [lead, change.request?.reviewer ? t('goals.roles.change.reviewer', PROVIDER_NAMES[change.request.reviewer.provider] || change.request.reviewer.provider) : '',
    change.request?.worker ? t('goals.roles.change.worker') : ''].filter(Boolean).join(' · ');
  if (ACTIVE.has(change.status) || change.status === 'failed') {
    const index = STEPS.indexOf(change.status), failed = change.status === 'failed';
    const steps = STEPS.map((step, i) => `<li${i === index && !failed ? ' aria-current="step" class="current"' : ''}>${
      esc(STEP_LABELS[step])}${i < index || (failed && i < 2) ? ' ✓' : ''}</li>`).join('');
    // 멈췄어도 목표 하나라도 이미 새 세션에 묶였으면 서버가 취소를 거절한다(다시 시도만 된다).
    const bound = runs.some(r => r.handoff?.changeId === change.id && r.handoff.to);
    const cancellable = ['finishing', 'saving'].includes(change.status) || (change.status === 'failed' && !bound);
    return `<section class="card role-change-panel" role="status" aria-label="${t('goals.roles.panel.label')}"><p><strong>${failed ? t('goals.roles.panel.failed') : t('goals.roles.panel.running')}</strong>`
      + `${parts ? ` · ${esc(parts)}` : ''}</p><ol class="role-steps">${steps}</ol>`
      + `${change.reason ? `<p class="${failed ? 'warning-box' : 'hint'}">${esc(change.reason)}</p>` : ''}`
      + `${cancellable ? `<button type="button" class="quiet" data-role-cancel>${t('goals.roles.panel.cancel')}</button>` : `<p class="hint">${bound
        ? t('goals.roles.panel.bound') : t('goals.roles.panel.started')}</p>`}</section>`;
  }
  if (change.status === 'cancelled') return `<p class="hint role-change-line">${t('goals.roles.panel.cancelled')}</p>`;
  if (change.status === 'done' && now - (change.finishedAt || 0) < 86400000) {
    const held = (change.results || []).filter(r => r.outcome === 'held').length;
    return `<p class="hint role-change-line">${t('goals.roles.panel.done', esc(parts), held)}</p>`;
  }
  return '';
}

// 목표 상세의 인계 접힘: 누가 → 누구로, 날짜, 메모 전문.
export function renderHandoff(run, { time = value => new Date(value).toLocaleString('sv-SE') } = {}) {
  const handoff = run?.handoff;
  if (!handoff?.brief) return '';
  const who = s => (s ? `${PROVIDER_NAMES[s.provider] || s.provider}/${s.model ? modelDisplayName(s.provider, s.model) : t('goals.roles.providerDefault')}` : '—');
  const pending = handoff.pendingFor?.length ? t('goals.roles.handoff.pending') : '';
  return `<details class="advanced-fold handoff-fold" data-adv="handoff"><summary>${t('goals.roles.handoff.title')} · ${
    esc(who(handoff.from))} → ${esc(who(handoff.to))}${esc(pending)}</summary>`
    + `<p class="hint">${esc(time(handoff.at))}</p><pre class="prewrap">${esc(handoff.brief)}</pre></details>`;
}

// 떠난 총괄의 정리 요청이 결과 없이 닫혀(abandoned) 세션이 불확실(unknown)로 남았는지: 이때는 연결 확인으로 되돌릴 수 있다.
export function summaryAbandoned(session, deliveries = []) {
  if (session?.state !== 'unknown') return false;
  // 진짜 불확실·진행 중 전달이 있으면 연결 확인이 409로 거절되므로 안내도 버튼도 켜지 않는다.
  if (deliveries.some(d => d.sessionId === session.id && ['uncertain', 'claimed', 'running', 'queued'].includes(d.status))) return false;
  const last = deliveries.filter(d => d.sessionId === session.id && d.kind === 'handoff_summary')
    .sort((a, b) => (a.createdAt || 0) - (b.createdAt || 0)).at(-1);
  return last?.status === 'abandoned';
}
export const summaryAbandonedNotice = (session, deliveries = []) => (summaryAbandoned(session, deliveries)
  ? `<p class="warning-box" role="status">${t('goals.roles.abandoned')}</p>` : '');
