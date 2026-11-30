// 1-Depth 프로젝트 실시간 통합 대화방 순수 렌더 모듈 (DOM/네트워크 없음)
// HTML 이스케이프, 탭/역할 필터링, 사용자/감독기/에이전트 스트림 렌더링.
import { noteSentence, toolKind } from '../shared/tool-groups.js';
import { esc } from '../shared/esc.js';
import { CHAT_ROLE_NAMES } from '../shared/labels.js';
import { t } from '../i18n/index.js';
import { approvalStates } from '../shared/approval-state.js';



export function renderProjectChatHeader(chatView = {}, { activeTab = 'all', paused = false } = {}) {
  const participants = chatView.participants || {};
  const queued = Number(chatView.queuedCount) || 0;

  const tabs = [
    { id: 'all', label: t('chat.tab.all') },
    { id: 'coordinator', label: t('labels.role.coordinator'), p: participants.coordinator },
    { id: 'worker', label: t('labels.role.worker'), p: participants.worker },
    { id: 'reviewer', label: t('labels.role.reviewer'), p: participants.reviewer },
    { id: 'decisions', label: t('chat.tab.decisions') }
  ];

  const tabButtons = tabs.map(tab => {
    const isSelected = activeTab === tab.id;
    let extra = '';
    if (tab.p) {
      const status = tab.p.availability || (tab.p.state === 'disconnected' ? 'disconnected' : tab.p.busy ? 'working' : 'idle');
      const label = t(`chat.availability.${['disconnected', 'uncertain', 'working'].includes(status) ? status : 'idle'}`);
      const busyDot = `<span class="chat-status-dot ${esc(status)}" role="img" aria-label="${esc(label)}" title="${esc(label)}"></span>`;
      extra = `${tab.p.provider ? ` (${esc(tab.p.provider)})` : ''}${tab.p.goalProvider ? ` <span class="hint">${t('chat.header.goalProvider', esc(tab.p.goalProvider))}</span>` : ''}${busyDot}`;
    }
    return `<button type="button" class="chat-tab-btn${isSelected ? ' active' : ''}" data-chat-tab="${esc(tab.id)}" aria-pressed="${isSelected}">${esc(tab.label)}${extra}</button>`;
  }).join('');

  const queuedBadge = queued > 0
    ? `<span class="badge chat-queued-badge" data-chat-queued-badge>${t('chat.header.queued', queued)}</span>`
    : '';

  const pauseBtn = `<button type="button" class="quiet chat-pause-btn" data-chat-pause="${paused ? 'on' : 'off'}">${paused ? t('chat.header.scrollOn') : t('chat.header.scrollLock')}</button>`;

  return `<div class="chat-header">`
    + `<div class="chat-header-main">`
    + `<h3>${t('chat.header.title')}</h3>`
    + `<div class="chat-header-meta">${queuedBadge}<button type="button" class="quiet chat-summary-btn" data-chat-summary hidden>${t('chat.header.toSummary')}</button>${pauseBtn}</div>`
    + `</div>`
    + `<nav class="chat-tabs" aria-label="${t('chat.header.filter')}">${tabButtons}</nav>`
    + `</div>`;
}

function roleBadge(targetRole) {
  return Object.hasOwn(CHAT_ROLE_NAMES,targetRole) ? CHAT_ROLE_NAMES[targetRole] : t('chat.role.agent');
}

function matchesTab(d, tab) {
  return tab === 'all' || d.targetRole === tab;
}
function decisionCard(value) {
  if(!value?.conclusion)return '';
  return `<div class="chat-decision-card"><p><strong>${t('chat.card.conclusion')}</strong> ${esc(value.conclusion)}</p>`
    + `${value.reason?`<p><strong>${t('chat.card.reason')}</strong> ${esc(value.reason)}</p>`:''}${value.nextAction?`<p><strong>${t('chat.card.next')}</strong> ${esc(value.nextAction)}</p>`:''}</div>`;
}

// Count source entries, including a result that updates an existing folded row.
export function chatEntrySnapshot(deliveries = [], { tab = 'all' } = {}, previous = null) {
  const entries = [];
  for (const d of deliveries) {
    if (!matchesTab(d, tab)) continue;
    for (const [index, row] of (Array.isArray(d.entries) ? d.entries : []).entries()) {
      const entry = row.entry || row;
      if (!entry || !['user','supervisor','text','tool','tool_result','approval','final','omitted'].includes(entry.type)) continue;
      entries.push({key:JSON.stringify([d.id, row.seq ?? index]), at:Number(row.at ?? d.createdAt) || 0,
        seq:Number(row.seq) || 0, id:String(d.id)});
    }
  }
  const compare = (a,b) => a.at-b.at || a.seq-b.seq || a.id.localeCompare(b.id);
  entries.sort(compare);
  const seen = new Set(previous?.seen || []);
  let added = 0, watermark = previous?.watermark || null;
  for (const item of entries) {
    if (!seen.has(item.key)) {
      if (previous && watermark && compare(item, watermark) > 0) added++;
      seen.add(item.key);
    }
  }
  if (entries.length && (!watermark || compare(entries.at(-1), watermark) > 0)) watermark = entries.at(-1);
  return { seen, watermark, added };
}

// 총괄과의 대화에서 총괄이 낸 지시와 적용 결과(C5). 권한을 넓히는 지시는 「적용」을 한 번 눌러야 한다.
const ACTION_STATUS = ['applied', 'pending_click', 'waiting', 'refused', 'cancelled', 'pending', 'noted', 'confirmed'];
const actionStatus = status => ACTION_STATUS.includes(status) ? t(`chat.action.status.${status}`) : status;
export function renderChatActions(actions = []) {
  if (!actions.length) return '';
  const rows = actions.map(a => `<li class="chat-action" data-chat-action="${esc(a.id)}" data-status="${esc(a.status)}">`
    + `<span class="badge ${['applied', 'confirmed'].includes(a.status) ? '' : a.status === 'refused' ? 'warning' : 'info'}">${esc(actionStatus(a.status))}</span> ${esc(a.summary || '')}`
    + (a.status === 'waiting' ? ` <span class="hint">${a.reason ? esc(a.reason) : t('chat.action.waitNote')}</span>` : '')
    + (['refused', 'pending_click', 'confirmed', 'cancelled'].includes(a.status) && a.reason ? ` <span class="hint">${esc(a.reason)}</span>` : '')
    + (a.status === 'waiting' ? ` <button type="button" class="quiet" data-chat-action-confirm data-chat-action-cancel="${esc(a.id)}">${t('chat.action.cancel')}</button>` : '')
    + (a.status === 'pending_click' ? ` <button type="button" class="primary" data-chat-action-apply="${esc(a.id)}">${t('chat.action.apply')}</button> <button type="button" class="quiet" data-chat-action-cancel="${esc(a.id)}">${t('chat.action.cancel')}</button>` : '')
    + '</li>').join('');
  return `<div class="chat-actions" data-chat-actions><strong>${t('chat.action.title', actions.length)}</strong><ul>${rows}</ul></div>`;
}

// 화면에서 직접 한 일 한 줄(후보 제외).
const renderChatNote = note => `<div class="chat-actions"><span class="badge">${esc(actionStatus(note.status))}</span> ${esc(note.summary || '')}</div>`;

// 총괄이 먼저 쓴 결정 묶음(C6). 번호는 사용자가 「5번은 b」처럼 답할 때 쓰는 번호다.
export function renderChatBundle(bundle) {
  const state = bundle.status === 'open' ? (bundle.enriching ? t('chat.bundle.enriching') : t('chat.bundle.open')) : bundle.status === 'superseded' ? t('chat.bundle.superseded') : t('chat.bundle.settled');
  return `<div class="chat-msg chat-agent chat-bundle" data-chat-bundle="${esc(bundle.id)}" data-status="${esc(bundle.status)}">`
    + `<div class="chat-msg-head"><span class="chat-sender chat-role-coordinator">${t('chat.bundle.sender')}</span><span class="badge">${esc(state)}</span></div>`
    + `<div class="chat-msg-body prewrap">${esc(bundle.text || '')}</div></div>`;
}

// 이어진 같은 종류의 도구 호출(2건 이상)을 묶고, 그때의 「지금 하는 일」(진행 중인 할 일 → 직전 설명 글의 첫 문장)을 머리말로 단다.
// 반환: groups(행 → 묶음의 첫 행이면 묶음, 나머지 행이면 null), purposes(묶이지 않은 도구 행 → 머리말).
function toolGroups(rows) {
  const groups = new Map(), purposes = new Map(), tasks = [];
  let run = null, plan = null, note = '';
  const flush = () => {
    if (run && run.rows.length > 1) run.rows.forEach((row, i) => groups.set(row, i ? null : run));
    else if (run?.fromPlan) purposes.set(run.rows[0], run.purpose);      // 낱개 줄은 바로 위에 보이는 설명 글을 되풀이하지 않고 할 일 목록의 항목만 단다
    run = null;
  };
  for (const row of rows) {
    const e = row.entry || row;
    if (e?.type === 'plan') {
      if (e.items) plan = e.items;
      else if (e.task) { const found = e.task.id && tasks.find(x => x.id === e.task.id);if (found) Object.assign(found, e.task);else if (e.task.text) tasks.push({ status: 'pending', ...e.task, id: e.task.id || String(tasks.length + 1) });plan = tasks; }
      continue;
    }
    if (e?.type === 'tool_result') continue;
    if (e?.type !== 'tool') { flush();if (e?.type === 'text') note = noteSentence(e.text) || note;continue; }
    const ambiguous = e.toolId && rows.filter(item => { const other = item.entry || item;return other?.type === 'tool' && other.toolId === e.toolId; }).length > 1;      // 같은 번호가 겹친 호출은 묶지 않는다
    const kind = e.hidden || ambiguous ? 'other' : toolKind(e.tool), active = plan?.find(item => item.status === 'in_progress'), purpose = active ? active.activeText || active.text : note;
    if (run && (run.kind !== kind || run.purpose !== purpose || kind === 'other')) flush();
    run ??= { kind, purpose, fromPlan: Boolean(active), rows: [] };
    run.rows.push(row);
  }
  flush();
  return { groups, purposes };
}

// 도구 줄의 글자 무게(사용자 피드백 2026-11-29): 가장 중요한 한 부분만 굵게 — 목적 문장이 있으면 그것, 없으면 동작 이름. 횟수·대상·결과는 보통 굵기의 흐린 글씨이고 실패만 경고색이다.
const failText = text => `<span class="chat-tool-fail">${esc(text)}</span>`;
function toolSummary(role, purpose, label, target, tail) {
  const main = purpose ? `<strong class="chat-tool-main">${esc(purpose)}</strong><span class="chat-tool-meta"> — ${label}` : `<strong class="chat-tool-main">${label}</strong><span class="chat-tool-meta">`;
  return `${esc(role)} · ${main}${target} · ${tail}</span>`;
}

export function renderProjectChatFeed(deliveries = [], { tab = 'all', bundles = [], notes = [] } = {}) {
  const items = [];
  const timed = [];

  if (tab === 'all' || tab === 'coordinator' || tab === 'decisions') for (const b of bundles) timed.push({ at: Number(b.at) || 0, seq: -1, id: String(b.id), html: `<div data-chat-row="bundle:${esc(b.id)}" data-chat-at="${esc(b.at)}">${renderChatBundle(b)}</div>` });
  if (tab === 'all' || tab === 'coordinator' || tab === 'decisions') for (const note of notes) timed.push({ at: Number(note.at) || 0, seq: -1, id: String(note.id), html: `<div class="chat-msg chat-agent" data-chat-row="note:${esc(note.id)}" data-chat-at="${esc(note.at)}">${renderChatNote(note)}</div>` });
  for (const d of deliveries) {
    if (tab === 'decisions') {      // 「결정만 보기」: 대화 글은 빼고 결정 묶음과 적용 카드만
      if (d.kind === 'user_chat' && Array.isArray(d.chatActions) && d.chatActions.length) timed.push({ at: (Number(d.finishedAt ?? d.createdAt) || 0) + 1, seq: Number.MAX_SAFE_INTEGER - 1, id: String(d.id), html: `<div class="chat-msg chat-agent" data-chat-row="actions:${esc(d.id)}">${renderChatActions(d.chatActions)}</div>` });
      continue;
    }
    if (!matchesTab(d, tab)) continue;

    const entries = Array.isArray(d.entries) ? d.entries : [], approvals = approvalStates(entries);
    let summaryOnRaw=Boolean((d.decisionCard || d.decisionSummary) && !entries.some(row=>(row.entry || row)?.type==='final'));
    const tools = new Map(), results = new Map();
    for (const row of entries) { const e = row.entry || row; if (!e?.toolId) continue;
      const map = e.type === 'tool' ? tools : e.type === 'tool_result' ? results : null;
      if (map) map.set(e.toolId, [...(map.get(e.toolId) || []), row]); }
    const paired = new Map();
    for (const [id, calls] of tools) { const found = results.get(id);
      if (calls.length === 1 && found?.length === 1) paired.set(calls[0], found[0]); }
    const failed=e=>e && (e.error===true || Number.isInteger(e.code) && e.code!==0);
    const pairedResults = new Set([...paired.values()].filter(row=>!failed(row?.entry || row)));
    const { groups, purposes } = toolGroups(entries.filter(row => !pairedResults.has(row)));
    for (const row of entries) {
      if (pairedResults.has(row)) continue;
      if (groups.has(row)) {      // 같은 종류의 도구 호출이 이어지면 한 줄: 새 호출이 들어올 때마다 수가 오르고, 다른 동작이 끼면 새 묶음이다
        const group = groups.get(row);
        if (!group) continue;
        const outcomes = group.rows.map(item => { const result = paired.get(item)?.entry || paired.get(item);return result ? (failed(result) ? 'failed' : result.error === false || result.code === 0 ? 'ok' : 'unknown') : 'none'; });
        const failures = outcomes.filter(o => o === 'failed').length, waiting = outcomes.filter(o => o === 'none').length;
        const state = failures ? t('chat.group.failed', failures) : waiting ? t('chat.tool.noResult') : outcomes.every(o => o === 'ok') ? t('chat.tool.ok') : t('chat.tool.unconfirmed');
        const lines = group.rows.map((item, i) => { const e = item.entry || item;return `<li>${e.hidden ? `<em>${t('chat.tool.onDevice')}</em>` : esc(String(e.target || e.tool || '').replace(/\s+/g, ' ').slice(0, 160))}${outcomes[i] === 'failed' ? ` <span class="badge warning">${t('chat.tool.failed')}</span>` : ''}</li>`; }).join('');
        timed.push({ at: Number(row.at ?? d.createdAt) || 0, seq: Number(row.seq) || 0, id: String(d.id),
          html: `<div data-chat-at="${esc(Number(row.at ?? d.createdAt) || 0)}" data-chat-row="${esc(JSON.stringify([d.id, row.seq ?? null, 'group']))}" class="chat-msg chat-tool chat-tool-group${failures ? ' has-failure' : ''}" data-seq="${esc(row.seq ?? '')}">`
            + `<details><summary>${toolSummary(roleBadge(d.targetRole), group.purpose, esc(t(`chat.group.${group.kind}`, group.rows.length)), '', failures ? failText(state) : esc(state))}</summary><ul>${lines}</ul></details></div>` });
        continue;
      }
      const entry = row.entry || row;
      if (!entry || typeof entry !== 'object') continue;
      const start = items.length;

      if (entry.type === 'user') {
        const target = roleBadge(d.targetRole);
        const stateLabel = d.status === 'queued' ? t('chat.send.queued')
          : ['running','claimed','sending'].includes(d.status) ? t('chat.send.sending')
          : d.status === 'held' ? t('chat.send.held') : d.status === 'not_sent' ? t('chat.send.notSent')
          : d.status === 'failed' ? t('chat.send.failed')
          : ['abandoned','closed'].includes(d.status) && d.confirmedAt ? t('chat.send.closed') : '';
        const queuedBadge = stateLabel ? `<span class="badge chat-bubble-queued">${esc(stateLabel)}</span>` : '';
        items.push(`<div class="chat-msg chat-user" data-seq="${esc(row.seq ?? '')}">`
          + `<div class="chat-msg-head"><span class="chat-sender">${t('chat.msg.mine', esc(target))}</span>${queuedBadge}</div>`
          + `<div class="chat-msg-body prewrap">${esc(entry.text || '')}</div>`
          + (d.reason && ['not_sent', 'failed', 'held'].includes(d.status) ? `<div class="chat-msg-reason hint" role="status">${t('chat.msg.reason', esc(stateLabel), esc(d.reason))}</div>` : '')
          + (d.status === 'not_sent' ? `<button type="button" class="quiet" data-chat-resend="${esc(d.id)}" data-chat-resend-role="${esc(d.targetRole || '')}">${t('chat.msg.resend')}</button>` : '')
          + `</div>`);
      } else if (entry.type === 'supervisor') {
        const summary = entry.summary || t('chat.msg.supervisorSummary');
        const hasText = Boolean(entry.text && entry.text.trim());
        const body = hasText
          ? `<details class="chat-sup-fold"><summary>${esc(summary)}</summary><pre class="prewrap">${esc(entry.text)}</pre></details>`
          : `<div class="chat-sup-line">${esc(summary)}</div>`;
        items.push(`<div class="chat-msg chat-supervisor" data-seq="${esc(row.seq ?? '')}">`
          + `<div class="chat-sup-badge">${t('chat.msg.supervisorBadge')}</div>`
          + `<div class="chat-sup-content">${body}</div>`
          + `</div>`);
      } else if (entry.type === 'text') {
        const role = roleBadge(d.targetRole);
        items.push(`<div class="chat-msg chat-agent" data-seq="${esc(row.seq ?? '')}">`
          + `<div class="chat-msg-head"><span class="chat-sender chat-role-${esc(d.targetRole || 'agent')}">${esc(role)}</span></div>`
          + (entry.decisionJson ? `${summaryOnRaw ? decisionCard(d.decisionCard) || `<p>${esc(d.decisionSummary)}</p>` : ''}<details class="chat-msg-body"><summary>${d.kind==='decision'?t('chat.msg.rawDecision'):t('chat.msg.rawStructured')}${entry.rawIncomplete?t('chat.msg.rawCut'):entry.rawUnknown?t('chat.msg.rawUnknown'):''}</summary><pre class="prewrap">${esc(entry.text || '')}</pre></details>` : `<div class="chat-msg-body prewrap">${esc(entry.text || '')}${entry.truncated?`<p class="hint">${t('chat.msg.truncated')}</p>`:''}</div>`)
          + `</div>`);
        if(entry.decisionJson)summaryOnRaw=false;
      } else if (entry.type === 'tool') {
        const role = roleBadge(d.targetRole);
        const result = paired.get(row)?.entry || paired.get(row);
        const label = entry.hidden ? t('chat.tool.detail') : entry.tool === 'Bash' ? t('chat.tool.terminal') : entry.tool || t('chat.tool.run');
        const status = result ? (result.error===true || (Number.isInteger(result.code) && result.code !== 0) ? t('chat.tool.failed')
          : result.error===false || result.code===0 ? t('chat.tool.ok') : t('chat.tool.unconfirmed')) : t('chat.tool.noResult');
        const known=['Bash','Read','Edit','Write','MultiEdit','NotebookEdit','Glob','Grep'].includes(entry.tool);
        const target=!entry.hidden && known && entry.target ? String(entry.target).replace(/\s+/g,' ').slice(0,120) : '';
        const targetSummary=target ? ` · ${entry.tool==='Bash' ? `<span class="chat-terminal-command">${esc(target)}</span>` : esc(target)}` : '';
        const detail = entry.hidden ? `<em>${t('chat.tool.onDevice')}</em>` : `<pre class="prewrap">${esc(entry.target || '')}</pre>`;
        const outcome = result && !failed(result) ? `<div class="chat-tool-result"><strong>${Number.isInteger(result.code) ? t('chat.tool.exit', esc(result.code)) : t('chat.tool.result')}</strong>${result.hidden ? `<em>${t('chat.tool.hidden')}</em>` : `<pre class="prewrap">${esc(result.text || '')}</pre>`}</div>` : '';
        const purpose = purposes.get(row);
        items.push(`<div class="chat-msg chat-tool" data-seq="${esc(row.seq ?? '')}">`
          + `<details><summary>${toolSummary(role, purpose, esc(label), targetSummary, `${result && failed(result) ? failText(status) : esc(status)} · ${t('chat.tool.open')}`)}</summary>${detail}${outcome}</details></div>`);
      } else if (entry.type === 'tool_result') {
        const detail = entry.hidden ? `<em>${t('chat.tool.hidden')}</em>` : `<pre class="prewrap">${esc(entry.text || '')}</pre>`;
        items.push(`<div class="chat-msg chat-tool-result" data-seq="${esc(row.seq ?? '')}">`
          + `<details><summary>${esc(roleBadge(d.targetRole))} · ${failed(entry) ? failText(t('chat.tool.failed')) : t('chat.tool.result')}${Number.isInteger(entry.code)?` · ${t('chat.tool.exit', esc(entry.code))}`:''} · ${t('chat.tool.open')}</summary>${detail}</details></div>`);
      } else if (entry.type === 'approval') {
        items.push(`<div class="chat-msg chat-approval" data-seq="${esc(row.seq ?? '')}">`
          + `<span class="badge${approvals.get(entry) === 'allowed' ? '' : ' warning'}">${t(`chat.approval.${approvals.get(entry)}`)}</span> ${esc(entry.text || '')}`
          + `</div>`);
      } else if (entry.type === 'final') {
        const role = roleBadge(d.targetRole);
        const duplicate=entry.exactText===true && !d.decisionSummary && !entry.summary && typeof entry.text==='string' && entry.text.length>0
          && entries.some(other=>{const prior=other.entry || other;return prior?.type==='text' && !prior.truncated && prior.text===entry.text;});
        const structuredDuplicate=!entry.summary && typeof entry.text==='string' && entry.text.length>0
          && entries.some(other=>{const prior=other.entry || other;return prior?.type==='text' && prior.decisionJson===true && typeof prior.text==='string' && prior.text.startsWith(entry.text);});
        const text = d.decisionSummary || entry.summary?.conclusion || entry.text || '';
        if (!d.decisionCard && !d.decisionSummary && (duplicate || structuredDuplicate || !String(text).trim())) { if (!String(text).trim()) continue; }      // 내용이 없는 「완료」 줄은 숨긴다
        items.push(`<div class="chat-msg chat-final" data-seq="${esc(row.seq ?? '')}">`
          + `<div class="chat-msg-head"><span class="chat-sender">${esc(role)}${d.status === 'succeeded' ? t('chat.msg.done') : ''}</span></div>`
          + (decisionCard(d.decisionCard) || (duplicate || structuredDuplicate ? '' : `<div class="chat-msg-body prewrap">${esc(text)}</div>`))
          + `</div>`);
      } else if (entry.type === 'omitted') {
        items.push(`<div class="chat-msg chat-omitted" data-seq="${esc(row.seq ?? '')}">${esc(entry.text || t('chat.msg.omitted'))}</div>`);
      }
      if (items.length > start) timed.push({at:Number(row.at ?? d.createdAt) || 0, seq:Number(row.seq) || 0, id:String(d.id), html:items.pop().replace('<div class=', `<div data-chat-at="${esc(Number(row.at ?? d.createdAt) || 0)}" data-chat-row="${esc(JSON.stringify([d.id, row.seq ?? entries.indexOf(row)]))}" class=`)});
    }
    if (d.kind === 'user_chat' && Array.isArray(d.chatActions) && d.chatActions.length) timed.push({at:(Number(d.finishedAt ?? d.createdAt) || 0) + 1, seq:Number.MAX_SAFE_INTEGER - 1, id:String(d.id), html:`<div class="chat-msg chat-agent" data-chat-row="actions:${esc(d.id)}">${renderChatActions(d.chatActions)}</div>`});
    if (d.kind === 'user_chat' && d.unread) {      // 총괄의 답에서 지시를 읽지 못했다: 아무것도 바뀌지 않았음을 알리고 같은 말을 다시 보낼 수 있다
      const said = entries.map(row => row.entry || row).find(e => e?.type === 'user')?.text || '';
      timed.push({at:(Number(d.finishedAt ?? d.createdAt) || 0) + 1, seq:Number.MAX_SAFE_INTEGER, id:String(d.id), html:`<div data-chat-row="${esc(JSON.stringify([d.id, 'unread']))}" class="chat-msg chat-omitted" role="status"><span class="badge warning">${t('chat.msg.unread')}</span> `
        + `${said ? `<button type="button" class="quiet" data-chat-resend="${esc(d.id)}" data-chat-resend-role="${esc(d.targetRole || '')}" data-chat-resend-text="${esc(said)}">${t('chat.msg.retry')}</button>` : ''}</div>`});
    }
    if (d.kind === 'user_chat' && d.status === 'uncertain') timed.push({at:Number(d.finishedAt ?? d.createdAt) || 0, seq:Number.MAX_SAFE_INTEGER, id:String(d.id), html:`<div data-chat-row="${esc(JSON.stringify([d.id, "uncertain"]))}" class="chat-msg"><span class="badge warning">${t('chat.msg.uncertain')}</span> <button type="button" data-chat-close="${esc(d.id)}">${t('chat.msg.close')}</button></div>`});
  }
  timed.sort((a,b) => a.at-b.at || a.seq-b.seq || a.id.localeCompare(b.id));
  items.push(...timed.map(item=>item.html));

  if (!items.length) {
    return `<div class="chat-empty"><p class="hint">${t('chat.feed.empty')}</p></div>`;
  }

  return items.join('');
}

export function renderProjectChatComposer(chatView = {}, { targetRole = 'coordinator', sending = false } = {}) {
  const participants = chatView.participants || {};
  const hasWorker = Boolean(participants.worker);

  const options = [
    `<option value="coordinator"${targetRole === 'coordinator' ? ' selected' : ''}>${t('chat.composer.toCoordinator')}</option>`,
    `<option value="worker"${targetRole === 'worker' ? ' selected' : ''}${!hasWorker ? ' disabled' : ''}>${t('chat.composer.toWorker')}${!hasWorker ? t('chat.composer.notReady') : ''}</option>`
  ].join('');

  return `<form class="chat-composer" data-chat-form>`
    + `<div class="chat-composer-target">`
    + `<label>${t('chat.composer.recipient')} <select data-chat-target aria-label="${t('chat.composer.recipientLabel')}">${options}</select></label>`
    + `</div>`
    + `<div class="chat-composer-input-row">`
    + `<textarea data-chat-input rows="2" maxlength="8000" placeholder="${t('chat.composer.placeholder')}"></textarea>`
    + `<button type="submit" class="primary" data-chat-send${sending ? ' disabled' : ''}>${sending ? t('chat.composer.sending') : t('chat.composer.send')}</button>`
    + `</div>`
    + `</form>`;
}
