// 결정함 카드를 그리는 순수 함수. DOM·네트워크 없음. 서버가 계산한 항목(GET /api/decisions)을 그대로 그린다.
import { renderAccessOffer } from './render-access-offer.js';
import { accessKindName } from '../shared/labels.js';
import { renderSetupForm } from './render-intake.js';
import { renderPlanLine } from './render-role-line.js';
import { renderSummaryBlock } from './reply-summary.js';

// 선택지 글자: 「이름 — 설명」이면 이름만 굵게, 설명은 보통 굵기의 작은 글씨로 버튼 안 다음 줄에 둔다(버튼이 화면을 다 차지하지 않게).
export const optionName = label => String(label ?? '').split(' — ')[0];
export const optionContent = label => {
  const [name, ...rest] = String(label ?? '').split(' — ');
  return rest.length ? `<span class="opt-name">${esc(name)}</span><small class="opt-desc">${esc(rest.join(' — '))}</small>` : esc(label);
};
const REPORT_KINDS = new Set(['continuationitem', 'accessneed', 'chataction', 'chatfail', 'cardcleanup']);
// 종류 제목: 값은 읽을 때 화면 언어로 만든다.
export const KIND_TITLE = Object.freeze(Object.defineProperties({}, Object.fromEntries([
  'approvalexpired', 'hardstop', 'accessneed', 'chatfail', 'chataction', 'cardcleanup', 'continuationitem', 'confirm', 'approval', 'approvalgroup',
  'decision', 'uncertain', 'connection', 'blocked', 'limit', 'permission', 'release', 'latestart', 'busyhold', 'join', 'appcontext', 'reconnect',
  'certificate', 'recovery', 'followup', 'remote', 'access', 'intakesetup', 'intake', 'intakeround', 'intakespec', 'intakefail', 'intakeplan',
  'intakegoal', 'intakenogoals', 'rolechange', 'autocontinue', 'autonight'
].map(id => [id, { enumerable: true, get: () => t(`decisions.kind.${id}`) }]))));
const TEXT_LABEL = { get optional() { return t('decisions.text.optional'); }, get required() { return t('decisions.text.required'); } };

// 항목 하나의 입력칸 종류: 선택지 중 가장 엄격한 것(required > optional > none).
export const textMode = item => {
  if (item.options.some(o => o.text === 'required')) return 'required';
  return item.options.some(o => o.text === 'optional') ? 'optional' : 'none';
};

// 같은 전달의 실행 허가 요청 묶음(WO-12d): 요청마다 명령 원문(도구는 입력 전체)과 고르는 칸·항상 허용 칸이 있다. 버튼은 선택 허용·모두 허용·모두 거절.
function renderApprovalGroup(item) {
  const gid = esc(item.id);
  const rows = (item.requests || []).map(r => {
    const text = String(r.command ?? '');
    const block = text.length > 600 || text.includes('\n')
      ? `<details class="approval-command-fold"${text.length <= 600 ? ' open' : ''}><summary>${t('decisions.command.groupFull', esc(r.tool || t('decisions.command.word')), text.length)}</summary>`
        + `<pre class="approval-command">${esc(text)}</pre></details>`
      : `<pre class="approval-command">${esc(text)}</pre>`;
    const always = r.always ? `<label class="hint"><input type="checkbox" data-group-always="${esc(r.id)}" data-k="approval-always:${gid}:${esc(r.id)}"> ${t('decisions.group.always')}</label>` : '';
    return `<li class="approval-group-row"><label><input type="checkbox" data-group-pick="${esc(r.id)}" data-k="approval-pick:${gid}:${esc(r.id)}"> <strong>${esc(r.tool || t('decisions.command.word'))}</strong></label>`
      + `${block}${always}</li>`;
  }).join('');
  const buttons = item.here ? item.options.map(o => `<button type="button" class="${o.id === 'accept_all' ? 'primary' : ''}" data-decision="${esc(item.id)}" `
    + `data-decision-option="${esc(o.id)}" data-text="none">${esc(o.label)}</button>`).join('')
    : `<p class="hint">${t('decisions.card.elsewhere', esc(item.where || t('decisions.card.thatDevice')))}</p>`;
  const folder = item.cwd ? `<p class="hint">${t('decisions.group.folder', esc(item.cwd))}</p>` : '';
  return `<section class="card confirmation-notice" data-decision-card="${esc(item.id)}">`
    + `<strong>${esc(KIND_TITLE.approvalgroup)} · ${esc(item.who || '')}</strong>`
    + `${item.title ? `<h3>${esc(item.title)}</h3>` : ''}<p class="decision-detail">${esc(item.summary || '')} ${esc(item.detail || '')}</p>${folder}`
    + `<ul class="approval-group">${rows}</ul><p class="hint">${t('decisions.group.hint')}</p>${buttons}`
    + `${item.runId ? `<button data-run="${esc(item.runId)}">${t('decisions.openGoal')}</button>` : ''}</section>`;
}

function renderPacketSummary(ps) {
  if (!ps || typeof ps !== 'object') return '';
  const changes = Array.isArray(ps.changes) ? ps.changes : [];
  const verification = Array.isArray(ps.verification) ? ps.verification : [];
  const unresolved = Array.isArray(ps.unresolved) ? ps.unresolved : [];
  if (!changes.length && !verification.length && !unresolved.length) return '';

  const blocks = [];
  if (changes.length) {
    blocks.push(`<div class="packet-section"><strong>${t('decisions.packet.changes')}</strong><ul>${changes.map(c => `<li>${esc(c)}</li>`).join('')}</ul></div>`);
  }
  if (verification.length) {
    blocks.push(`<div class="packet-section"><strong>${t('decisions.packet.verification')}</strong><ul>${verification.map(v => `<li>${esc(v)}</li>`).join('')}</ul></div>`);
  }
  if (unresolved.length) {
    blocks.push(`<div class="packet-section"><strong>${t('decisions.packet.unresolved')}</strong><ul>${unresolved.map(u => `<li>${esc(u)}</li>`).join('')}</ul></div>`);
  }
  return `<div class="packet-summary card">${blocks.join('')}</div>`;
}

function renderIntakePlan(item) {
  const plan = item.plan, fields = plan.fields;
  const labels = { outcome: t('decisions.plan.field.outcome'), scope_in: t('decisions.plan.field.scope_in'), scope_out: t('decisions.plan.field.scope_out'),
    constraints: t('decisions.plan.field.constraints'), limits: t('decisions.plan.field.limits'), hardware: t('decisions.plan.field.hardware'),
    decisions: t('decisions.plan.field.decisions'), done: t('decisions.plan.field.done') };
  const facts = Object.entries(fields).filter(([key]) => !['outcome','scope_in'].includes(key))
    .map(([key, value]) => `<div><dt>${esc(labels[key] || key)}</dt><dd class="prewrap">${esc(value)}</dd></div>`).join('');

  const surfaceCandidates = plan.candidates.map(c => {
    const badge = c.skip ? `<span class="badge warning">${t('decisions.plan.excluded')}</span>`
      : c.autonomy === 'auto' ? `<span class="badge success">${t('decisions.plan.auto')}</span>` : `<span class="badge">${t('decisions.plan.manual')}</span>`;
    const hint = plan.verifyHints?.[c.index];
    const verify = c.verifyCommand ? `<p class="hint">${t('decisions.plan.verifyShown')} <code>${esc(c.verifyCommand)}</code></p>`
      : c.skip || !hint ? '' : `<p class="hint plan-verify-hint">${t('decisions.plan.noVerify')}${hint.tests ? ` ${t('decisions.plan.verifyTests')}` : ''}${hint.commands.length ? ` ${hint.attachment ? t('decisions.plan.verifyAttachment') : t('decisions.plan.verifyOffer')} `
        + hint.commands.map(command => `<button type="button" class="quiet" data-plan-verify-add="${esc(c.index)}" data-command="${esc(command)}" data-plan-project="${esc(item.projectId)}">${t('decisions.plan.verifyAdd', esc(command))}</button>`).join(' ') : ''}</p>`;
    return `<li><strong>${esc(c.title)}</strong> ${badge}<p class="prewrap">${esc(c.description)}</p>${verify}</li>`;
  }).join('');

  const candidateEdits = plan.candidates.map(c => {
    const idx = c.index;
    return `<div class="plan-candidate-edit" data-candidate-index="${esc(idx)}">`
      + `<h4>${t('decisions.plan.candidate', idx + 1, esc(c.title))}</h4>`
      + `<label>${t('decisions.plan.title')} <input type="text" data-plan-title="${esc(idx)}" value="${esc(c.title)}"></label>`
      + `<label>${t('decisions.plan.description')} <textarea data-plan-desc="${esc(idx)}" rows="2">${esc(c.description)}</textarea></label>`
      + `<label>${t('decisions.plan.verifyCommand')} <input type="text" data-plan-verify="${esc(idx)}" value="${esc(c.verifyCommand || '')}" placeholder="${t('decisions.plan.verifyExample')}"></label>`
      + `<label>${t('decisions.plan.files')}<textarea data-plan-files="${esc(idx)}" rows="2" placeholder="${t('decisions.plan.filesExample')}">${esc((c.files || []).join('\n'))}</textarea></label>`
      + `<label>${t('decisions.plan.minutes')} <input type="number" data-plan-minutes="${esc(idx)}" value="${esc(c.minutes || '')}" min="5" max="720"></label>`
      + `<label><input type="checkbox" data-plan-cand-delegate="${esc(idx)}"${c.delegateDecision ? ' checked' : ''}> ${t('decisions.plan.delegateOne')}</label>`
      + `<label><input type="checkbox" data-plan-skip="${esc(idx)}"${c.skip ? ' checked' : ''}> ${t('decisions.plan.skip')}</label>`
      + `<div class="btn-row"><button type="button" class="quiet" data-save-plan-files="${esc(idx)}" data-plan-project="${esc(item.projectId)}">${t('decisions.plan.saveFiles')}</button>`
      + `<button type="button" class="primary" data-save-plan-candidate="${esc(idx)}" data-plan-project="${esc(item.projectId)}" data-edit-revision="${esc(c.editRevision || 0)}">${t('decisions.plan.saveCandidate')}</button></div>`
      + `</div>`;
  }).join('');

  const access = plan.access === null ? t('decisions.plan.accessCheck') : (plan.access && plan.access.length)
    ? plan.access.map(g => `${accessKindName(g.kind)}${g.tool ? ' '+g.tool : ''}: ${g.value}`).join('\n') : t('decisions.plan.accessNone');
  const delegate = plan.canDelegate ? `<label class="plan-delegate"><input type="checkbox" data-plan-delegate${item.delegateDecisions ? ' checked' : ''}> ${t('decisions.plan.delegate')}</label>`
    + `<p class="hint">${t('decisions.plan.delegateHint')}</p>` : '';
  const preset = { solo: t('intake.cfg.team.solo'), pair: t('intake.cfg.team.pair'), review: t('intake.cfg.team.review'), lead: t('intake.cfg.team.lead') }[plan.roles?.preset]
    || t('decisions.plan.presetKept');
  const roleLine = [plan.roles?.lead, plan.roles?.worker, plan.roles?.reviewer].filter(Boolean)
    .map(r => `${r.provider}${r.model ? ' '+r.model : ''}`).join(' / ');
  const codebaseProfile = plan.codebaseProfile ? `<div class="plan-codebase-profile"><strong>${t('decisions.plan.codebase')}</strong><p>${esc(plan.codebaseProfile.summary || '')}</p>${plan.codebaseProfile.verifyCommands?.length ? `<p class="hint">${t('decisions.plan.verifyCandidates')} <code>${esc(plan.codebaseProfile.verifyCommands.join(', '))}</code></p>` : ''}</div>` : '';

  const needsGap = plan.needsGap?.length ? `<div class="plan-needs-gap"><strong>${t('decisions.plan.gap')}</strong><ul>${plan.needsGap.map(n => `<li>${esc(accessKindName(n.kind))}: ${n.kind === 'shell' && n.value === 'workFolder' ? t('decisions.plan.shellWork') : `<code>${esc(n.value)}</code>`} <span class="hint">${esc(n.goal ? `· ${n.goal} · ` : '· ')}${plan.accessOffer && ['network', 'shell'].includes(n.kind) ? t('decisions.plan.gapBelow') : n.auto ? t('decisions.plan.gapAuto') : t('decisions.plan.gapManual')}</span></li>`).join('')}</ul>`
    + `<p class="hint">${t('decisions.plan.gapHint')}</p></div>` : '';
  const expertKey = esc(item.projectId || item.id);
  const actions = `<div class="work-actions">`
    + item.options.map(o => `<button type="button" class="${o.id === 'approve' ? 'primary' : 'quiet'}" data-decision="${esc(item.id)}"`
      + ` data-decision-option="${esc(o.id)}" data-text="none">${esc(o.label)}</button>`).join('') + `</div>`;

  return `<section class="card confirmation-notice intake-plan" data-decision-card="${esc(item.id)}" data-plan-digest="${esc(item.planDigest)}">`
    + `<h2>${t('decisions.plan.heading')}</h2>${fields.outcome ? `<p class="work-outcome">${esc(fields.outcome)}</p>` : ''}`
    + `<ol class="plan-candidates">${surfaceCandidates}</ol>`
    + needsGap
    + renderAccessOffer(plan.accessOffer, item.projectId, { form: true })
    + actions
    + `<details class="advanced-fold" data-adv="plan-expert-${expertKey}"><summary>${t('decisions.plan.expert')}</summary>`
    + `${delegate}`
    + `<div class="plan-candidate-edits">${candidateEdits}</div>`
    + `${codebaseProfile}`
    + `<dl class="work-lines plan-facts">${facts}</dl>`
    + `<p><strong>${t('decisions.plan.folderLabel')}</strong> ${esc(plan.folder?.split('/').filter(Boolean).at(-1) || t('decisions.plan.check'))} · ${t('decisions.plan.thisMac')}</p>`
    + `<p><strong>${t('decisions.plan.progressLabel')}</strong> ${plan.mode === 'auto' ? t('decisions.plan.progressAuto') : t('decisions.plan.progressStep')}</p>`
    + `<p><strong>${t('decisions.plan.teamLabel')}</strong> ${esc(preset)} · ${esc(roleLine)}</p><strong>${t('decisions.plan.accessNow')}</strong><pre class="prewrap">${esc(access)}</pre>`
    + `<p class="prewrap">${t('decisions.plan.folderLine', esc(plan.folder || ''))}\n${esc(fields.scope_in || '')}</p>`
    + `<p class="hint">${t('decisions.plan.version', esc(item.planDigest.slice(0,12)))}</p>`
    + `</details></section>`;
}

// 방해금지 중: 총괄이 대신 처리하므로 사용자 답 버튼을 잠그고, 처리 중인 항목에는 단계를 보인다(끄면 서버가 quietLock을 빼서 다시 활성).
import { quietStageText } from '../shared/quiet-labels.js';
import { esc } from '../shared/esc.js';
import { t } from '../i18n/index.js';
export { quietStageText };
// 처리 중인 항목은 눈에 띄는 진행 표시(스피너·단계·경과 시간)를 카드 버튼 자리에 보인다. 순서를 기다리는 항목은 짧은 안내만 보인다.
export function quietLockNote(lock) {
  if (!lock) return '';
  if (!lock.reviewing) return `<p class="hint quiet-lock-note" role="status" data-quiet-lock>${t('decisions.quiet.queued')}</p>`;
  // 경과 시간은 HTML에 값을 넣지 않는다(넣으면 1초마다 HTML이 달라져 결정함·접수 화면이 통째로 다시 그려진다): 고정 자리만 두고 app.js의 1초 타이머가 채운다.
  const elapsed = Number.isFinite(lock.since) ? `<span data-quiet-elapsed data-since="${esc(lock.since)}"></span>` : '<span>…</span>';
  return `<div class="quiet-progress" data-quiet-lock><span class="quiet-spinner" aria-hidden="true"></span>`
    + `<span><span role="status" aria-live="polite"><strong>${t('decisions.quiet.reviewing')}</strong> · ${esc(quietStageText(lock.stage, lock.round))}</span> · ${t('decisions.quiet.elapsed')} ${elapsed}<br><small>${t('decisions.quiet.locked')}</small></span></div>`;
}
export function renderDecisionCard(item, extras = {}) {
  const html = renderDecisionCardBase(item, extras);
  if (!item?.quietLock || !html) return html;
  // 답 컨트롤(data-decision, data-decision-option, 입력칸)만 잠근다. 이동·열람 단추(data-run, data-open-intake, data-manual-decision, 추천안 펼치기)는 그대로 둔다.
  const locked = html.replace(/<(button|textarea|input|select)\b[^>]*>/g, tag => {
    const control = /^<(textarea|input|select)\b/.test(tag) || /\sdata-decision="|\sdata-decision-option="/.test(tag);
    return control && !/\bdisabled\b/.test(tag) ? tag.replace(/^<(\w+)/, '<$1 disabled') : tag;
  });
  return locked.replace(/>/, `>${quietLockNote(item.quietLock)}`);
}
function renderDecisionCardBase(item, extras = {}) {
  if (item.held) return `<section class="card confirmation-notice" data-decision-card="${esc(item.id)}" data-held><p><strong>${esc(KIND_TITLE[item.kind] || t('decisions.card.decision'))} — ${t('decisions.card.held')}</strong>${item.title ? ` · ${esc(item.title)}` : ''}</p><p class="warning-box" role="status">${esc(item.held)}</p></section>`;      // 결함 107: 버튼 없이 순서만 알린다
  if(item.kind==='coordinatorhistory') {
    const h=item.history || {},action=item.action==='approve'?t('decisions.history.completion'):t('decisions.history.fix');
    const evidence=Array.isArray(h.evidence)?h.evidence.map(x=>`<li>${esc(x.criterionId)} · ${esc(x.status)} · ${esc(x.source || t('decisions.history.noSource'))}${x.deliveryId?` · ${esc(x.deliveryId)}`:''}${x.hash?` · ${esc(x.hash)}`:''}</li>`).join(''):'';
    return `<section class="card" data-decision-history="${esc(item.id)}"><strong>${t('decisions.history.heading')}</strong><h3>${esc(item.title)}</h3><p>${esc(action)}</p>`
      + `<details><summary>${t('decisions.history.view')}</summary><p>${esc(h.summary || '')}</p><p><strong>${t('decisions.history.reason')}</strong> ${esc(h.reason || '')}</p>`
      + `${h.nextAction?`<p><strong>${t('decisions.history.next')}</strong> ${esc(h.nextAction)}</p>`:''}${h.reviewId?`<p>${t('decisions.history.review', esc(h.reviewId))}${h.reviewHash?` · ${esc(h.reviewHash)}`:''}</p>`:h.reviewed?`<p>${t('decisions.history.reviewed')}</p>`:''}`
      + `${evidence?`<ul>${evidence}</ul>`:''}</details></section>`;
  }
  if (item.kind === 'intakegoal' && item.info && !extras.embedded) return '';
  if (item.kind === 'approvalgroup') return renderApprovalGroup(item);
  if (item.kind === 'intakeplan' && (extras.embedded || !item.pageOnly)) return renderIntakePlan(item);
  const mode = textMode(item), who = item.who ? ` · ${esc(item.who)}` : '';
  const setupHeader = item.kind === 'intakesetup' && extras.embedded;
  const head = setupHeader ? `<h3>${t('decisions.card.setupHeading')}</h3>` : `<strong>${esc(KIND_TITLE[item.kind] || t('decisions.card.needed'))}${who}</strong>${item.title ? `<h3>${esc(item.title)}</h3>` : ''}`;
  // 도구 실행 허가의 명령은 원문 전체를 그대로 보인다(줄이지 않는다). 길면 접어 두되 접힘 안에 전문이 있다.
  const commandText = typeof item.command === 'string' ? item.command : '';
  const commandBlock = !commandText ? '' : commandText.length > 600 || commandText.includes('\n')
    ? `<details class="approval-command-fold"${commandText.length <= 600 ? ' open' : ''}><summary>${t('decisions.command.full', commandText.length)}</summary>`
      + `<pre class="approval-command">${esc(commandText)}</pre></details>`
    : `<pre class="approval-command">${esc(commandText)}</pre>`;
  // 첫 목표 승인 카드: 시작하면 어떤 구성(총괄·실행·리뷰·모델, 자동/직접)으로 시작되는지 보인다(서버 구성 미리보기, 아직 못 받았으면 안내).
  const plan = item.kind === 'intakegoal' && item.planInput
    ? (extras.plans?.[JSON.stringify(item.planInput)] ? renderPlanLine(extras.plans[JSON.stringify(item.planInput)], { lead: t('decisions.card.planLead') })
      : `<p class="hint">${t('decisions.card.planLoading')}</p>`) : '';
  const replySummary = item.replySummary ? renderSummaryBlock({ ...item.replySummary, auto: false }, { runId: item.runId })
    : '';      // 에이전트가 쓴 결론·다음 할 일·상태를 맨 위에
  const packetBlock = item.packetSummary ? renderPacketSummary(item.packetSummary) : '';
  const essential = ['approval','access','permission'].includes(item.kind) || REPORT_KINDS.has(item.kind);
  // 쉬운 말 카드(앱이 만든 종류): 작업·상황·결정 필요·제안을 줄바꿈 그대로 바로 보이고, 「자세히 보기:」 뒤의 원문만 접어 둔다.
  const report = REPORT_KINDS.has(item.kind) && item.detail;
  const [reportMain, ...reportMore] = report ? String(item.detail).split(/\n(?:자세히 보기|Details):\s*/) : [];
  const description = report ? `<p class="decision-detail decision-report">${esc(reportMain)}</p>${reportMore.length ? `<details class="advanced-fold"><summary>${t('decisions.card.more')}</summary><p class="decision-detail">${esc(reportMore.join('\n'))}</p></details>` : ''}`
    : item.detail ? `<p class="decision-detail">${esc(item.detail)}</p>` : '';
  const question=item.kind==='blocked' && item.question ? `<div class="decision-question"><h3>${esc(item.question.summary)}</h3><p>${esc(item.question.reason)}</p>`
    + `${item.question.options?.length ? `<ul>${item.question.options.map(o=>`<li><strong>${esc(o.label)}</strong> — ${esc(o.impact)}</li>`).join('')}</ul>` : ''}</div>` : '';
  const previous=question && replySummary ? `<details class="advanced-fold"><summary>${t('decisions.card.previous')}</summary>${replySummary}</details>` : replySummary;
  // 권한 요청 카드(결함 68): 항목마다 체크해 고른다(처음엔 모두 체크, 원격 저장소를 바꿀 수 있는 명령은 꺼 둠). 읽기 폴더는 「쓰기도 허용」을 따로 켤 수 있다(계획이 쓰기 폴더를 읽기로 잘못 적었을 때).
  const needPick = item.kind === 'accessneed' && item.needList?.length > 1 || item.kind === 'accessneed' && item.needList?.some(n => n.canWrite)
    ? `<ul class="approval-group-list need-pick">${item.needList.map(n => `<li class="approval-group-row"><label><input type="checkbox" data-group-pick="${n.index}" data-k="needpick:${esc(item.id)}:${n.index}"${n.risky ? '' : ' checked'}> <strong>${esc(n.what)}</strong>: ${esc(n.value)}</label>`
      + `${n.risky ? ` <span class="hint">${t('decisions.card.risky')}</span>` : ''}`
      + `${n.canWrite ? ` <label class="hint"><input type="checkbox" data-need-write="${n.index}" data-k="needwrite:${esc(item.id)}:${n.index}"> ${t('decisions.card.canWrite')}</label>` : ''}</li>`).join('')}</ul>` : '';
  const narrowedBox = item.narrowed ? `<p class="warning-box" role="note">${esc(item.narrowed)}</p>` : '';
  const detail = narrowedBox + question + previous + packetBlock + needPick + (essential ? description : description ? `<details class="advanced-fold"><summary>${t('decisions.card.more')}</summary>${description}</details>` : '')
    + plan + commandBlock;
  const choicesList = (item.alternatives || []).map(o => `<li><strong>${esc(o.label)}</strong> — ${esc(o.impact)}</li>`).join('');
  const alternatives = !question && choicesList ? `<ul>${choicesList}</ul>` : '';
  const line = (label, value) => value ? `<p><strong>${label}:</strong> ${esc(value)}</p>` : '';
  // 권장안이 선택지 id면(앱이 만든 카드) 내부 id를 그대로 보이지 않는다: 본문에 「제안:」 줄이 있으면 그것으로 충분하고, 없으면 선택지 이름으로 보인다.
  const recommended = (item.options || []).find(o => o.id === item.recommendation);
  const advice = (recommended ? (/제안:|Suggestion:/.test(String(item.detailKo || item.detail || '')) ? '' : line(t('decisions.card.suggestion'), optionName(recommended.label))) : line(t('decisions.card.recommendation'), item.recommendation))
    + line(t('decisions.card.nextAction'), item.nextAction);
  const open = (item.runId ? `<button data-run="${esc(item.runId)}">${t('decisions.openGoal')}</button>` : '')
    + (item.openPolicy ? `<button type="button" data-open-intake="${esc(item.openPolicy)}">${t('decisions.card.openPolicy')}</button>` : '');
  let actions = '';
  // 접수 항목(회차·사양·첫 목표·총괄 정하기)은 결정함에서 한 줄 요약과 접수 페이지로 가는 버튼만 보인다. 접수 페이지가 같은 카드를 전체로 그린다(embedded).
  if (item.pageOnly && !extras.embedded && item.here) {
    const toRun = item.page === 'run';
    const label = toRun ? t('decisions.card.reportResult') : item.kind === 'intakesetup' ? t('decisions.card.pickLead') : t('decisions.card.discuss');
    const go = toRun && item.kind === 'confirm' ? `data-manual-decision="${esc(item.id)}"`
      : toRun ? `data-run="${esc(item.runId)}"` : `data-open-intake="${esc(item.projectId)}"`;
    return `<section class="card confirmation-notice" data-decision-card="${esc(item.id)}"><strong>${esc(KIND_TITLE[item.kind] || t('decisions.card.needed'))}${who}</strong>`
      + `${item.title ? `<h3>${esc(item.title)}</h3>` : ''}<p class="decision-detail">${esc(item.summary || item.detail || '')}</p>`
      + `<button type="button" class="primary" ${go}>${label}</button></section>`;
  }
  if (!item.here) actions = `<p class="hint">${t('decisions.card.elsewhere', esc(item.where || t('decisions.card.thatDevice')))}</p>`;
  else if (item.kind === 'intakesetup') {
    // 총괄과 폴더는 칩이 아니라 카드 안 폼으로 고른다(시작 버튼은 폼 안에 있고 취소만 일반 선택지다).
    actions = renderSetupForm(item, extras.catalog, { roles: extras.setupRoles?.[item.id] ?? null, providers: extras.providers ?? null,
      leadProvider: extras.setupLeads?.[item.id] ?? '' }) + item.options.filter(o => o.id === 'cancel')
      .map(o => `<button type="button" data-decision="${esc(item.id)}" data-decision-option="${esc(o.id)}" data-text="${esc(o.text)}"`
        + ` data-confirm="1">${esc(o.label)}</button>`).join('');
  } else if (item.options.length) {
    // 입력칸은 말이 꼭 필요한 선택지를 고를 때만 나타난다(처음에는 숨김). 말이 선택인 항목만 처음부터 보인다.
    const suggestion = item.kind === 'blocked' && mode === 'required' ? item.options.find(o => o.id === 'fix' && o.text === 'required')?.suggestion : null;
    const choices = item.kind === 'blocked' && mode === 'required' ? item.options.find(o=>o.id==='fix')?.suggestionOptions : null;
    const field = mode === 'none' ? '' : choices?.length >= 2
      ? `<div class="decision-text decision-suggest" data-decision-field hidden><label class="decision-suggest-label"><span>${esc(TEXT_LABEL[mode])}</span><textarea rows="2" maxlength="4000" data-decision-text="${esc(item.id)}" data-k="decision-text:${esc(item.id)}"></textarea></label>`
        + `<button type="button" class="decision-suggest-button" data-scope-toggle aria-expanded="false">${t('decisions.card.addSuggestion')}</button>`
        + `<div class="decision-scope-list" data-scope-list hidden>${choices.map((o,i)=>`<button type="button" data-scope-suggestion="${i}" data-scope-label="${esc(o.label)}" data-scope-impact="${esc(o.impact)}">${esc(o.label)}</button>`).join('')}</div></div>`
      : suggestion
      ? `<div class="decision-text decision-suggest" data-decision-field hidden><label class="decision-suggest-label"><span>${esc(TEXT_LABEL[mode])}</span>`
        + `<textarea rows="2" maxlength="4000" data-decision-text="${esc(item.id)}" data-k="decision-text:${esc(item.id)}" placeholder="${esc(suggestion)}"></textarea></label>`
        + `<button type="button" class="decision-suggest-button" data-decision-suggest>${t('decisions.card.addSuggestion')}</button></div>`
      : `<label class="decision-text"${mode === 'required' ? ' hidden' : ''}>${esc(TEXT_LABEL[mode])}`
        + `<textarea rows="2" maxlength="4000" data-decision-text="${esc(item.id)}" data-k="decision-text:${esc(item.id)}"${item.options.find(o => o.text === 'required' && o.hint)?.hint ? ` placeholder="${esc(item.options.find(o => o.text === 'required' && o.hint).hint)}"` : ''}></textarea></label>`;
    actions = field + item.options.map(o => `<button type="button" class="decision-option ${['stop', 'reject'].includes(o.id) ? '' : 'primary'}" `
      + `data-decision="${esc(item.id)}" data-decision-option="${esc(o.id)}" data-text="${esc(o.text)}" data-k="decision-option:${esc(item.id)}:${esc(o.id)}"${o.confirm ? ' data-confirm="1"' : ''}>`
      + `${optionContent(o.label)}</button>`).join('');
  }
  return `<section class="card confirmation-notice" data-decision-card="${esc(item.id)}"`
    + `${item.ledgerDigest ? ` data-ledger-digest="${esc(item.ledgerDigest)}"` : ''}`
    + `${item.goalDigest ? ` data-goal-digest="${esc(item.goalDigest)}"` : ''}>${head}${detail}${alternatives}${advice}${actions}${open}</section>`;
}
export const renderDecisionCards = (items, extras = {}) => (items || []).map(item => renderDecisionCard(item, extras)).join('');

// 알림(토스트·브라우저 알림)에 쓰는 한 줄: 종류 제목과 내용의 첫 줄.
export const decisionLine = item => `${KIND_TITLE[item.kind] || t('decisions.card.needed')}: ${String(item.detail || item.title || '').split('\n')[0].slice(0, 120)}`;

// 목록을 불러오지 못했거나 일부만 불러온 경우의 한 줄 안내와 다시 시도 버튼. failed면 항목 대신 이 안내만 보인다.
// 방해금지가 켜져 있는데 보류된 계획만 남아 멈춘 것으로 보이는 프로젝트(서버가 10분 넘게 이어질 때만 quietStall을 보낸다). 결정함 맨 위와 홈 작업 카드가 같은 문구를 쓴다.
// kind: rest(맡긴 일을 모두 끝내고 쉬는 중) · idle(지금 할 다음 일이 없음) · waiting(보류한 계획이 사용자 결정을 기다림)은 경고가 아니라 안내다. 그 밖(진짜 막힘, 옛 서버가 kind를 안 줄 때 포함)만 「멈춘 것으로 보임」.
export const stallKind = project => (project?.quietStall && project.quietMode?.enabled === true ? (project.quietStall.kind || 'stall') : null);
export const stallLine = project => {
  const kind = stallKind(project);
  if (!kind) return '';
  return kind === 'rest' ? t('decisions.stall.rest') : kind === 'idle' ? t('decisions.stall.idle')
    : kind === 'waiting' ? t('decisions.stall.waiting') : t('decisions.stall.stalled', project.quietStall.reason);
};
// 결함 75: 방해금지가 꺼진 프로젝트도 자동 진행이 멈추면 홈 카드에 이유를 늘 보인다(예: 예산에 닿음).
export const autopilotStopLine = project => {
  const stopped = project?.autopilot?.stopped;
  return stopped ? t('decisions.stall.autopilot', String(stopped.reason || t('decisions.stall.checkReason')).slice(0, 160)) : '';
};
// 결함 108: 결정함은 사용자가 정해야 막힘이 풀리는 카드(허용·권한·결과 확인)를 맨 위에, 알림성 항목은 아래에 둔다.
const URGENT = ['hardstop', 'approval', 'approvalgroup', 'permission', 'access', 'confirm'];
export function sheetOrder(items = []) {
  const rank = item => (item.info || item.held ? URGENT.length + 1 : URGENT.includes(item.kind) ? URGENT.indexOf(item.kind) : URGENT.length);
  return [...items].sort((a, b) => rank(a) - rank(b));
}
export function renderStallNotes(projects = []) {
  const rows = (projects || []).filter(p => stallLine(p)), stalled = rows.filter(p => stallKind(p) === 'stall'), calm = rows.filter(p => stallKind(p) !== 'stall');
  const alert = stalled.length ? `<section class="card stall-notes" role="alert" data-stall-notes>${stalled.map(p => `<p><strong>${esc(p.name || t('decisions.stall.project'))}</strong> · ${esc(stallLine(p))}</p>`).join('')}<p class="hint">${t('decisions.stall.hint')}</p></section>` : '';
  const info = calm.length ? `<section class="card" role="status" data-stall-info>${calm.map(p => `<p><strong>${esc(p.name || t('decisions.stall.project'))}</strong> · ${esc(stallLine(p))}</p>`).join('')}</section>` : '';
  return alert + info;
}
export function renderDecisionNotice({ failed = false, errors = [] } = {}) {
  if (!failed && !errors.length) return '';
  const line = failed ? t('decisions.notice.failed') : t('decisions.notice.partial');
  return `<section class="card confirmation-notice" data-decision-error><p>${esc(line)}</p><button type="button" id="decisions-retry">${t('decisions.notice.retry')}</button></section>`;
}

// 종 버튼의 배지: 이 기기에서 답할 결정 수. 0이면 숨기고 99를 넘으면 99+로 줄인다. 접근성 이름은 항상 "결정 N건".
export function bellView(count) {
  const n = Number.isFinite(count) && count > 0 ? Math.floor(count) : 0;
  return { text: n === 0 ? '' : n > 99 ? '99+' : String(n), hidden: n === 0, label: t('common.bell', n) };
}
// 푸시 알림을 눌러 열린 주소(/#decision=<token>)에서 토큰을 읽는다. 다른 모양의 해시는 null.
export function parseDecisionHash(hash) {
  const match = String(hash || '').match(/^#decision=([0-9a-f]{16})$/);      // 서버가 만든 식별 토큰(결정 ID가 아니다)
  return match ? match[1] : null;
}

// Tab 순환의 다음 포커스: 처음·끝에서 반대쪽으로 돌고, 목록 밖에 있으면 안으로 데려온다. 중간이면 undefined(브라우저가 처리).
export function nextFocus(items, current, shift) {
  if (!items.length) return null;
  const at = items.indexOf(current);
  if (at === -1) return shift ? items.at(-1) : items[0];
  if (shift && at === 0) return items.at(-1);
  if (!shift && at === items.length - 1) return items[0];
  return undefined;      // 중간이면 브라우저가 알아서 다음으로 보낸다
}
