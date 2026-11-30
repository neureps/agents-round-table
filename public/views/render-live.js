// 현황창의 실시간 대화(WO-16, 순수 함수: DOM·네트워크 없음): 에이전트별 탭, 항목(글·도구 호출·승인 대기·최종 회신), 일시정지·새 항목 n개. 모든 글은 이스케이프한다.
// 서버가 공개 요청에는 도구 호출·출력을 내용 없이 표식(hidden)으로만 보낸다 — 표식은 「이 기기에서 보기」로 그린다.
import { renderSummaryBlock, summaryOf } from './reply-summary.js';
import { esc } from '../shared/esc.js';
import { t } from '../i18n/index.js';
import { approvalStates } from '../shared/approval-state.js';
// 대화 줄의 시각은 보는 브라우저의 시간대다(활동 목록과 같다).
export const liveClock = ms => { const d = new Date(ms), two = n => String(n).padStart(2, '0');return `${two(d.getHours())}:${two(d.getMinutes())}:${two(d.getSeconds())}`; };

// 이 목표에 묶인 에이전트(탭): 총괄이 있으면 총괄·실행·리뷰, 없으면 실행·리뷰.
export function liveAgents(run, sessions = []) {
  const by = id => sessions.find(s => s.id === id);
  return [[run.workerId ? t('labels.role.coordinator') : t('labels.role.worker'), run.sessionId], [t('labels.role.worker'), run.workerId], [t('labels.role.reviewer'), run.reviewerId]].filter(([, id]) => id)
    .map(([role, id]) => ({ id, role, name: by(id)?.name ?? (['completed', 'cancelled'].includes(run?.status) ? t('chat.run.archived') : t('chat.run.missing')), app: by(id)?.interface === 'app' }));
}
// 기본으로 열 탭: 지금 턴을 도는 전달이 있는 에이전트, 없으면 가장 최근 전달이 있는 에이전트, 없으면 첫 에이전트.
export function defaultTab(agents, deliveries = []) {
  const live = deliveries.filter(d => ['claimed', 'running'].includes(d.status)).at(-1);
  const last = [...deliveries].sort((a, b) => (b.createdAt || 0) - (a.createdAt || 0))[0];
  return (agents.find(a => a.id === live?.sessionId) ?? agents.find(a => a.id === last?.sessionId) ?? agents[0])?.id ?? null;
}
function entryHtml({ at, entry }, { delivery, approvals } = {}) {
  const time = `<time>${liveClock(at)}</time>`;
  switch (entry.type) {
    case 'text': return `<li class="live-entry live-text">${time}<div class="live-bubble">${esc(entry.text)}</div></li>`;
    case 'tool':
      return entry.hidden ? `<li class="live-entry live-tool">${time}<div class="live-entry-content"><span class="badge">${t('chat.run.toolCall')}</span> <span class="hint">${t('chat.run.onDevice')}</span></div></li>`
        : `<li class="live-entry live-tool">${time}<div class="live-entry-content"><span class="badge">${esc(entry.tool)}</span><code>${esc(entry.target)}</code></div></li>`;
    case 'tool_result':
      return entry.hidden ? `<li class="live-entry live-result">${time}<span class="hint">${t('chat.run.outputHidden')}</span></li>`
        : `<li class="live-entry live-result">${time}<details><summary>${entry.error ? t('chat.run.outputFailed') : t('chat.run.output')}`
          + `${Number.isInteger(entry.code) ? t('chat.run.exit', entry.code) : ''}</summary>`
          + `<pre class="prewrap">${esc(entry.text)}</pre></details></li>`;
    case 'approval': return `<li class="live-entry live-approval">${time}<div class="live-entry-content"><span class="badge${approvals?.get(entry) === 'allowed' ? '' : ' wait'}">${t(`chat.approval.${approvals?.get(entry) ?? 'waiting'}`)}</span> ${esc(entry.text)}</div></li>`;
    case 'omitted': return `<li class="live-entry live-omitted">${time}<span class="hint">${esc(entry.text)}</span></li>`;
    case 'final': {
      const summary = entry.summary ? { ...entry.summary, auto: false } : summaryOf(delivery) ?? (entry.text
        ? { conclusion: entry.text, next: null, state: null, auto: true } : null);
      return `<li class="live-entry live-final">${time}<div>${renderSummaryBlock(summary)}</div></li>`;
    }
    default: return '';
  }
}
// state: { tab, paused, pending(일시정지 중 쌓인 새 항목 수) }. entriesByDelivery: { [전달 id]: [{seq, at, entry}] }.
export function renderLiveWindow(run, { sessions = [], deliveries = [], entriesByDelivery = {}, state = {} } = {}) {
  if (!run) return '';
  const agents = liveAgents(run, sessions);
  if (!agents.length) return '';
  const mine = deliveries.filter(d => d.runId === run.id), tab = agents.some(a => a.id === state.tab) ? state.tab : defaultTab(agents, mine);
  const tabs = agents.map(agent => `<button type="button" role="tab" aria-selected="${agent.id === tab}" class="live-tab${agent.id === tab ? ' on' : ''}"`
    + ` data-live-tab="${esc(agent.id)}">`
    + `${esc(agent.role)} · ${esc(agent.name)}</button>`).join('');
  const own = mine.filter(d => d.sessionId === tab).sort((a, b) => (a.createdAt || 0) - (b.createdAt || 0)), current = agents.find(a => a.id === tab);
  const rows = own.flatMap(delivery => { const list = entriesByDelivery[delivery.id] ?? [], approvals = approvalStates(list);return list.map(item => entryHtml(item, { delivery, approvals })); }).join('');
  const note = current?.app ? `<p class="hint">${t('chat.run.appNote')}</p>` : '';
  const control = `<div class="live-control"><button type="button" class="quiet" data-live-pause>${state.paused ? t('chat.run.continue') : t('chat.run.pause')}</button>`
    + `${state.paused && state.pending ? ` <button type="button" class="primary" data-live-pause>${t('chat.run.newItems', esc(state.pending))}</button>` : ''}</div>`;
  return `<section class="card live-window" aria-label="${t('chat.run.title')}"><div class="section-title"><h2>${t('chat.run.title')}</h2>${control}</div>`
    + `<div class="live-tabs" role="tablist">${tabs}</div>${note}`
    + `<ol class="live-list" data-live-list>${rows || `<li class="hint">${t('chat.run.empty')}</li>`}</ol></section>`;
}
