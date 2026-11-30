// 프로젝트 화면 "허용된 접근" 카드(WO-11c)를 그리는 순수 함수. DOM·네트워크 없음. 값(ssh 별칭)은 허용 기록에서 온 것이고 모두 이스케이프한다.
import { accessKindName } from '../shared/labels.js';
import { esc } from '../shared/esc.js';
import { t } from '../i18n/index.js';

const WHAT = grant => (grant.kind === 'ssh' ? `ssh ${grant.value}` : grant.kind === 'network' ? t('quiet.grants.network')
  : grant.kind === 'command' ? t('quiet.grants.always', grant.tool || t('quiet.grants.tool')) : `${accessKindName(grant.kind)} ${grant.value}`);
const SOURCE = { intake: 'intake', 'goal-user': 'goal.user', 'goal-model': 'goal.model', goal: 'goal.text', manual: 'manual',
  approval: 'approval', 'coupled:ssh': 'coupled.ssh' };
const WHO = ['local', 'public'];
const day = at => (Number.isFinite(at) ? new Date(at).toISOString().slice(0, 10) : '');

function line(grant, { revokable }) {
  const when = grant.status === 'revoked' ? t('quiet.grants.revokedOn', day(grant.revokedAt))
    : grant.status === 'denied' ? t('quiet.grants.deniedOn', day(grant.decidedAt)) : t('quiet.grants.allowedOn', day(grant.decidedAt));
  const by = grant.status === 'revoked' ? grant.revokedBy ?? grant.decidedBy : grant.decidedBy;      // 철회한 줄은 철회한 쪽을 보인다
  const meta = [when, WHO.includes(by) && t(`quiet.grants.who.${by}`), Object.hasOwn(SOURCE, grant.source) && t(`quiet.grants.source.${SOURCE[grant.source]}`)].filter(Boolean).join(' · ');
  const button = revokable ? `<button type="button" class="quiet" data-grant-revoke="${esc(grant.id)}">${t('quiet.grants.revoke')}</button>` : '';
  // 명령 허용은 원문 전체를 그대로 보인다(그 명령 하나만 맞는다).
  const command = grant.kind === 'command' ? `<pre class="approval-command">${esc(grant.value)}</pre>` : '';
  return `<li class="grant-line"><div><strong>${esc(WHAT(grant))}</strong><span class="hint">${esc(meta)}</span>${command}</div>${button}</li>`;
}
function aliasChips(aliases) {
  if (!aliases) return `<p class="hint">${t('quiet.grants.aliasLocalOnly')}</p>`;
  const chips = aliases.length ? `<div class="quick-choices" aria-label="${t('quiet.grants.aliasGroup')}">${aliases
    .map(a => `<button type="button" data-grant-alias="${esc(a)}">${esc(a)}</button>`).join('')}</div>` : '';
  return `${chips}<p class="hint">${aliases.length ? t('quiet.grants.aliasPick') : t('quiet.grants.aliasNone')}`
    + `${t('quiet.grants.aliasHelp')}</p>`;
}
function addForm(aliases) {
  return `<details class="advanced-fold" data-adv="grant-add"><summary>${t('quiet.grants.add')}</summary>`
    + `<form id="grant-add-form" class="stack"><label>${t('quiet.grants.kind')}<select id="grant-add-kind" data-k="grant-add-kind"><option value="ssh">${t('quiet.grants.kindSsh')}</option>`
    + `<option value="network">${t('quiet.grants.kindNetwork')}</option></select></label>`
    + `<label id="grant-add-alias">${t('quiet.grants.alias')}`
    + `<input id="grant-add-value" data-k="grant-add-value" maxlength="64" autocomplete="off" placeholder="${t('quiet.grants.aliasExample')}"></label>`
    + `<div id="grant-add-aliases">${aliasChips(aliases)}</div>`
    + `<p id="grant-add-warning" class="warning-box" hidden>${t('quiet.grants.networkWarning')}</p>`
    + `<p class="hint">${t('quiet.grants.addHint')}</p>`
    + `<button type="submit" class="primary">${t('quiet.grants.addSubmit')}</button></form></details>`;
}
// 자동 허용 명령(WO-12d): 기본 세트 켬/끔, 항목별 끄기, 프로젝트별 추가. safe: GET /api/projects/:id/access의 safe.
function safeSection(safe) {
  if (!safe) return '';
  const groups = safe.groups.map(g => `<fieldset class="safe-group"><legend>${esc(g.label)}</legend>${g.items.map(item => `<label class="safe-item">`
    + `<input type="checkbox" data-safe-item="${esc(item.id)}"${item.on ? ' checked' : ''}${safe.enabled ? '' : ' disabled'}>`
    + ` <code>${esc(item.label)}</code>${item.note ? ` <span class="hint">${esc(item.note)}</span>` : ''}</label>`).join('')}`
    + '</fieldset>').join('');
  const extra = safe.extra.length ? `<ul class="grant-list">${safe.extra.map(x => `<li class="grant-line"><div><code>${esc(x.value)}</code>`
    + `<span class="hint">${esc(x.addedBy === 'public' ? t('quiet.safe.addedPublic') : x.addedBy === 'local' ? t('quiet.safe.addedLocal') : t('quiet.safe.added'))}`
    + `${x.warn ? ` · ${esc(x.warn)}` : ''}</span></div>`
    + `<button type="button" class="quiet" data-safe-remove="${esc(x.id)}">${t('quiet.remove')}</button></li>`).join('')}</ul>` : `<p class="hint">${t('quiet.safe.none')}</p>`;
  return `<details class="advanced-fold" data-adv="safe-cmds"${safe.enabled ? '' : ' open'}><summary>${safe.enabled ? t('quiet.safe.summaryOn') : t('quiet.safe.summaryOff')}</summary>`
    + `<p class="hint">${t('quiet.safe.hint')}</p>`
    + `<button type="button" data-safe-enabled="${safe.enabled ? 'false' : 'true'}">${safe.enabled ? t('quiet.safe.turnOff') : t('quiet.safe.turnOn')}</button>`
    + `${groups}<h3>${t('quiet.safe.own')}</h3>${extra}`
    + `<form id="safe-add-form" class="stack"><label>${t('quiet.safe.prefix')}`
    + '<input id="safe-add-value" data-k="safe-add-value" maxlength="80" autocomplete="off" autocapitalize="none" spellcheck="false"></label>'
    + `<p class="hint">${t('quiet.safe.prefixHint')}</p>`
    + `<button type="submit" class="primary">${t('quiet.safe.submit')}</button></form></details>`;
}
// grants: 서버 목록(GET /api/projects/:id/access의 grants). 공개 주소에서도 추가·철회가 된다(사용자 결정).
export const CODEX_NOTE = () => t('quiet.grants.codexNote');
export function renderGrantsCard(grants = [], { error = null, aliases = null, safe = null, codex = false, open: opened = false } = {}) {
  if (error) return `<section class="card grants-card" aria-label="${t('quiet.grants.title')}"><h2>${t('quiet.grants.title')}</h2><p class="warning-box" role="status">${esc(error)}</p></section>`;
  const granted = grants.filter(g => g.status === 'granted' && (g.kind === 'ssh' || g.kind === 'network' || g.kind === 'command'));
  const proposed = grants.filter(g => g.status === 'proposed');
  const past = grants.filter(g => g.status === 'denied' || g.status === 'revoked');
  const list = granted.length ? `<ul class="grant-list">${granted.map(g => line(g, { revokable: true })).join('')}</ul>`
    : `<p class="hint">${t('quiet.grants.none')}</p>`;
  const waiting = proposed.length ? `<p class="hint">${t('quiet.grants.undecided', proposed.length)}</p>`
    + `<button type="button" class="primary" data-open-decisions>${t('quiet.grants.decide')}</button>` : '';
  const history = past.length ? `<details class="advanced-fold" data-adv="grant-past"><summary>${t('quiet.grants.past', past.length)}</summary>`
    + `<ul class="grant-list">${past.map(g => line(g, { revokable: false })).join('')}</ul></details>` : '';
  const count = kind => granted.filter(g => g.kind === kind).length;
  const summary = [`ssh ${count('ssh')}`, t('quiet.grants.networkCount', count('network')), safe ? (safe.enabled ? t('quiet.grants.autoOn') : t('quiet.grants.autoOff')) : null,
    proposed.length ? t('quiet.grants.pending', proposed.length) : null].filter(Boolean).join(' · ');
  // 기본 접힘(누르면 펼침, 펼침은 기억한다): 제목 줄에 한 줄 요약.
  return `<section class="card grants-card" aria-label="${t('quiet.grants.title')}"><details class="card-fold" data-adv="card-access"${opened ? ' open' : ''}>`
    + `<summary><span class="fold-title"><h2>${t('quiet.grants.title')}</h2><span class="hint">${esc(summary)}</span></span></summary>`
    + `<p class="hint">${t('quiet.grants.about')}</p>`
    + `${list}${waiting}${history}`
    + `${codex ? `<p class="warning-box codex-note" role="note">${esc(CODEX_NOTE())}</p>` : ''}`
    + `<p class="hint">${t('quiet.grants.scope')}</p>`
    + `${addForm(aliases)}${safeSection(safe)}</details></section>`;
}
