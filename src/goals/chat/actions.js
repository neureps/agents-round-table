// 총괄과의 대화에서 사용자의 말이 분명한 지시이면 총괄이 `actions`를 내고, 앱이 지금 있는 적용 경로로 바로 적용한 뒤 결과를 대화에 보고한다(C5).
// 회신 형식: { reply, actions: [{ id, type, args, summary, needsClick }] }. type은 decision(열린 결정 항목의 선택지 적용), fix_goal(수정 지시), pause_project, resume_project.
// 총괄의 말은 믿지 않는다: 항목·선택지·목표는 지금 열린 것과 맞춰 보고, 필요한 확인값(계획 digest 등)은 항목에서 읽는다. needsClick은 총괄이 켤 수만 있고 서버 규칙(권한을 넓히거나 되돌릴 수 없는 일)이 따로 켠다.
// 적용 기록: decidedBy user, 출처 「총괄 대화」, 사용자 원문, 누가(web/actor.js의 channel).
import { awaitsCheck } from './instruction-check.js';
import { id as newId, check, Fault } from '../../core/util.js';
import { executionEnded } from '../states.js';
import { completionDefinitions } from '../tasks.js';
import { jsonReply } from '../../core/util.js';
import { createHash } from 'node:crypto';
import { cleanLine } from '../../core/text.js';
import { maskSecrets } from '../../core/diagnostics.js';
import { payloadOf } from '../quiet/delegate/apply.js';
import { failedChatActions, accessDedupeKey, openAccessCard } from '../waiting-items.js';
import { accessExplanationMsg, runTitle, needWhat, needWhatMsg } from '../plain-report.js';
import { isTransientApplyError } from '../quiet/delegate/protocol.js';
import { quietEnabled } from '../quiet-v2.js';
import { holdsGoalSlot, autoStartHeld, heldFault } from '../run-lifecycle.js';
import { KIND_LABEL, kindMsg } from '../quiet-decisions.js';
import { letterOf } from './proactive.js';
import { chatRunOf } from './binding.js';
import { normalizeNeeds, needsGap, needText, needTextMsg, autoAddable, NEED_KINDS, hardStopNeed, coveredByShell, codexIgnores, CODEX_COMMAND_NOTE } from '../quiet/needs.js';
import { require as requirePermission } from '../../core/permissions.js';

// 선택지를 사람에게 보이는 글자·라벨로: 「b) 나중에」(묶음 카드와 같은 형식). id는 화면에 내지 않는다.
// 접근 요청의 목록 문장: 키로 만들어 화면 언어로 읽힌다(길이는 언어마다 자른다).
const needList = needs => m('srvcards.clip', m('srvcards.dot', ...needs.map(needTextMsg)));
export const optionDisplay = (item, option) => { const i = item.options.indexOf(option);return `${i >= 0 ? `${letterOf(i)}) ` : ''}${cleanLine(option.label, 40)}`; };
// 옮겨 적은 글이 원래 문장의 키를 한국어로 푼 것과 같으면 키를, 아니면(잘렸거나 사용자·모델의 글이면) 글을 넣는다.
const pick = (shown, msg) => clipKeep(shown, msg);
const optionMsg = (item, option) => { const i = item.options.indexOf(option);return m('srvcards.concat', i >= 0 ? `${letterOf(i)}) ` : '', pick(cleanLine(option.label, 40), option.labelMsg)); };
const said = msg => ({ summary: String(msg), summaryMsg: msg }), no = msg => ({ error: String(msg), errorMsg: msg });
const listed = (kinds, sep = '·') => kinds.join(sep);
import { LOCAL_ACTOR, PUBLIC_ACTOR, actorFrom } from '../../core/actor.js';
import { m, setMsg, render, isMsg } from '../../../public/i18n/index.js';
import { inEnglish, projectText, storedText } from '../../core/reply-language.js';
import { clipKeep } from '../../core/clip-msg.js';

// 같은 지시를 다시 적용해도 목표가 하나만 생기도록, 지시 행 id에서 정해지는 요청 UUID를 쓴다.
const requestIdOf = rowId => { const h = createHash('sha256').update(String(rowId)).digest('hex'); return `${h.slice(0, 8)}-${h.slice(8, 12)}-4${h.slice(13, 16)}-8${h.slice(17, 20)}-${h.slice(20, 32)}`; };
export const ACTION_TYPES = Object.freeze(['decision', 'fix_goal', 'pause_project', 'resume_project', 'request_access', 'start_goal', 'cancel_instruction', 'drop_candidate']);
// 아직 적용하지 않아 취소할 수 있는 지시의 상태
export const OPEN_ORDER_STATUSES = Object.freeze(['waiting', 'pending_click']);
// 말로 답했어도 카드의 「적용」을 한 번 눌러야 하는 결정 종류: 권한을 넓히는 일(접근·승인·인증서·합류), 공유 하드웨어·실기기를 쓰는 일(시간표 항목).
export const NEEDS_CLICK_KINDS = Object.freeze(['access', 'approval', 'approvalgroup', 'approvalexpired', 'hardstop', 'certificate', 'join', 'reconnect', 'appcontext', 'latestart', 'busyhold', 'release', 'rolechange']);
const MAX_ACTIONS = 5, WAIT_LIMIT_MS = 6 * 3_600_000;      // 진행 중인 목표가 끝나기를 기다리는 시작 요청의 보관 시간(목표 한 개의 시간 상한 3시간보다 길게)

// 총괄 회신 글에서 { reply, actions }를 읽는다. JSON이 아니면 전체를 reply로 본다(지시 없음).
// 답 앞에 짧은 진행 말 한 토막이 붙고 JSON이 끝까지 이어지는 회신(Claude 실제 사례): 그대로 두면 사용자의 지시가 말없이 사라진다.
// 앞말에 중괄호·코드 블록이 없고 400자 이하이며, 마지막 `{"reply"`부터 끝까지가 온전한 JSON일 때만 읽는다(앞말에 인용한 글 속의 JSON은 읽지 않는다).
const PREAMBLE_CHARS = 400;
function trailingReply(raw) {
  const at = raw.lastIndexOf('{"reply"'), before = raw.slice(0, at);
  if (at <= 0 || before.trim().length > PREAMBLE_CHARS || /[{}]|```/.test(before)) return null;
  return jsonReply(raw.slice(at));
}
// 지시를 담으려던 형식인데 읽지 못한 회신인가: 지시 표지(「"actions"」「"reply"」 또는 "type"이 든 JSON 모양)가 있는데 적용할 구조가 없다. 순수한 글 답은 해당하지 않는다.
export function unreadChatReply(text) {
  const raw = String(text ?? ''), parsed = jsonReply(raw) ?? trailingReply(raw);
  if (parsed && typeof parsed.reply === 'string' && (parsed.actions === undefined || parsed.actions === null || Array.isArray(parsed.actions))) return false;
  return /["'](actions|reply)["']\s*:|\{\s*["']type["']\s*:/.test(raw);
}
export function parseChatReply(text) {
  const raw = String(text ?? ''), parsed = jsonReply(raw) ?? trailingReply(raw);
  if (parsed && typeof parsed === 'object' && typeof parsed.reply === 'string') {
    const actions = (Array.isArray(parsed.actions) ? parsed.actions : []).filter(a => a && typeof a === 'object').slice(0, MAX_ACTIONS);
    return { reply: parsed.reply, actions };
  }
  return { reply: raw, actions: [] };
}

export const chatActions = {
  // 열린 항목 중 이 프로젝트에서 여기서 답할 수 있는 것
  chatDecisionList(actor = LOCAL_ACTOR) { try { return this.decisions({ actor }).items; } catch { return []; } },
  chatOpenItems(projectId, actor = LOCAL_ACTOR, all = null) {      // 결정함과 같은 기준: 누른 쪽(공개 주소 여부)에서 지금 답할 수 있는 항목만. all: 호출한 쪽이 이미 만든 목록
    try { return (all ?? this.decisions({ actor }).items).filter(item => item.kind !== 'chataction' && (item.projectId === projectId || (item.runId && this.store.get('runs', item.runId)?.projectId === projectId)) && item.here && Array.isArray(item.options)); } catch { return []; }      // 목표에 딸린 항목(결과 확인 등)은 projectId가 없고 runId만 있다
  },
  // 회신을 받은 뒤: 지시를 검증해 기록 행으로 만들고(needsClick은 클릭 대기), 나머지는 곧바로 적용한다. 돌려주는 값: 행 id 목록.
  async registerChatActions(delivery, actions) {
    const project = this.store.get('projects', delivery.projectId);
    if (!project || !actions.length) return [];
    const ids = [], channel = delivery.actor?.channel ?? 'local', items = this.chatOpenItems(project.id, channel === 'public' ? PUBLIC_ACTOR : LOCAL_ACTOR), hasUserText = Boolean(String(delivery.userText ?? '').trim());
    for (const [index, raw] of actions.entries()) {
      const row = { id: `chat-action:${delivery.id}:${index}`, kind: 'chat-action', projectId: project.id, deliveryId: delivery.id, n: index, type: String(raw.type ?? ''),
        summary: cleanLine(raw.summary, 200), userText: maskSecrets(cleanLine(delivery.userText, 300)), at: this.now(), actor: { role: 'user', channel }, status: 'pending', args: {}, needsClick: (raw.needsClick === true && String(raw.type) !== 'start_goal') || !hasUserText };      // 목표 시작은 모델이 클릭을 요구하지 못한다(권한은 따로 나온 접근 요청 카드가 맡는다. 결함 C1)      // 사용자 글이 없는 회신(총괄이 먼저 건 말)은 바로 적용하지 않는다
      const verdict = this.checkChatAction(project, row, raw.args && typeof raw.args === 'object' ? raw.args : {}, items);
      if (verdict.note) Object.assign(row, { status: 'noted', type: row.type, summary: verdict.note, ...(verdict.noteMsg ? { summaryMsg: verdict.noteMsg } : {}), reason: null });      // 할 일 없는 참고(버튼도 실패 카드도 만들지 않는다)
      else if (verdict.error) Object.assign(row, { status: 'refused', reason: verdict.error, ...(verdict.errorMsg ? { reasonMsg: verdict.errorMsg } : {}) });
      else { row.args = verdict.args;row.needsClick ||= verdict.needsClick;row.summary = ['decision', 'request_access', 'start_goal', 'cancel_instruction', 'drop_candidate'].includes(row.type) ? verdict.summary : row.summary || verdict.summary;if (row.summary === verdict.summary && verdict.summaryMsg) row.summaryMsg = verdict.summaryMsg;      // 결정 지시의 요약은 서버가 만든다(총괄이 쓴 글에는 선택지 id가 섞일 수 있다)
      if (row.needsClick) row.status = 'pending_click'; }
      if (row.type === 'request_access' && row.status === 'pending_click' && row.args.needs?.length) {      // 같은 접근 요청 카드가 이미 열려 있으면 새 카드를 만들지 않고 그 카드로 합친다
        row.dedupeKey = accessDedupeKey(row.args.needs);
        const open = openAccessCard(this, project.id, row.dedupeKey);
        if (open) { ids.push(open.id);continue; }
      }
      this.store.put('meta', row);
      ids.push(row.id);
      if (row.type === 'start_goal' && row.status !== 'refused' && row.args.needs?.length) {      // 목표와 함께 올린 접근은 항상 클릭이 필요한 접근 요청 카드로 따로 낸다
        const access = { ...row, id: `chat-action:${delivery.id}:${index}a`, type: 'request_access', args: { needs: row.args.needs, ...(row.args.why ? { why: row.args.why } : {}) }, needsClick: true, status: 'pending_click',
          ...said(m('srvcards.action.accessSummary', row.args.needs.length, needList(row.args.needs), '', '')) };
        access.dedupeKey = accessDedupeKey(row.args.needs);
        const open = openAccessCard(this, project.id, access.dedupeKey);
        if (open) ids.push(open.id); else { this.store.put('meta', access);ids.push(access.id); }
      }
    }
    // 한 답 안에서는 취소를 가장 먼저, 목표를 고치는 지시를 결정(승인=완료)보다 먼저 적용한다: 앞의 승인이 뒤의 수정 대상을 닫아 버리지 않게 한다.
    const rank = id => ({ cancel_instruction: 0, drop_candidate: 0, fix_goal: 1 })[this.store.get('meta', id)?.type] ?? 2;
    const order = [...ids].sort((a, b) => rank(a) - rank(b));
    for (const rowId of order) {
      const row = this.store.get('meta', rowId);
      if (row.status !== 'pending') continue;
      if (row.type === 'start_goal') { row.status = 'waiting';setMsg(row, 'reason', m('srvcards.action.startSoon'));this.store.put('meta', row);continue; }      // 목표 시작은 이 대화 전달이 끝난 뒤(에이전트가 쉬는 때) 엔진 tick이 한다
      await this.tryChatAction(row);
    }
    return ids;
  },
  // 지시 하나가 지금 열린 것과 맞는지: { args, needsClick, summary } 또는 { error }
  checkChatAction(project, row, args, items) {
    if (!ACTION_TYPES.includes(row.type)) return no(m('srvcards.action.unknownType'));
    if (row.type === 'pause_project' || row.type === 'resume_project') return { args: {}, needsClick: false, ...said(row.type === 'pause_project' ? m('srvcards.action.pause') : m('srvcards.action.resume')) };
    if (row.type === 'cancel_instruction') {      // 아직 적용하지 않은 지시를 거둔다(사용자가 취소하라고 한 경우). 이 프로젝트의 것만
      const target = this.store.get('meta', String(args.actionId ?? ''));
      if (target?.kind !== 'chat-action' || target.projectId !== project.id || !OPEN_ORDER_STATUSES.includes(target.status)) return no(m('srvcards.action.cancelGone'));
      return { args: { actionId: target.id }, needsClick: false, ...said(m('srvcards.action.cancelSummary', pick(cleanLine(target.summary, 80), target.summaryMsg))) };
    }
    if (row.type === 'drop_candidate') {      // 계획의 대기 후보를 뺀다(사용자가 빼라고 한 경우)
      const choice = this.findCandidate(project, args.candidateId);
      if (!choice) return no(m('srvcards.plan.dropGone'));
      return { args: { candidateId: choice.id || `${project.id}:${choice.index}`, reason: cleanLine(args.reason, 300) }, needsClick: false, ...said(m('srvcards.plan.dropped', cleanLine(project.intake.firstGoals[choice.index].title, 80))) };
    }
    if (row.type === 'start_goal') {      // 사용자가 대화로 맡긴 새 목표: 목표 문장(제목+본문)과 완료 조건, 필요한 접근(needs, 있으면 접근 요청 카드가 따로 생긴다)
      const title = cleanLine(args.title, 120), body = String(args.goal ?? '').trim().slice(0, 14000), command = args.command;
      // 완료 조건(결함 49): 계획 경로 목표와 같게 앱 기본 조건을 쓴다. 테스트 명령(command·both)이 있거나, 사용자가 대화에서 「내가 확인하겠다」고 해 모델이 userConfirm:true를 준 경우에만 지정한다(모델이 습관으로 적는 confirm은 기본으로 본다).
      const asked = String(args.completion ?? ''), completion = args.userConfirm === true ? (asked === 'both' ? 'both' : 'confirm') : ['command', 'both'].includes(asked) ? asked : undefined;
      if (!title && !body) return no(m('srvcards.action.emptyGoal'));
      try { if (completion !== undefined) completionDefinitions(completion, command); } catch (error) { return no(m('srvcards.action.completion', pick(cleanLine(error.message, 120), error.msg))); }
      const needs = needsGap(project, normalizeNeeds((Array.isArray(args.needs) ? args.needs : []).map(n => ({ kind: n?.kind, value: n?.value })), { english: inEnglish(project) })).filter(n => !codexIgnores(project, n));      // 이미 허용된 접근(작업 폴더 안 쓰기·켜진 셸 등)은 뺀다
      return { args: { sentence: [title, body].filter(Boolean).join('\n').slice(0, 15000), title: title || cleanLine(body, 120), ...(completion ? { completion } : {}), ...(command ? { command } : {}), ...(needs.length ? { needs } : {}),
        ...(Array.isArray(args.needs) ? { why: cleanLine(args.needs.map(n => n?.why).filter(Boolean).join(' / '), 300) } : {}) }, needsClick: false,
        ...said(m('srvcards.action.startGoal', title || cleanLine(body, 60), needs.length)) };
    }
    if (row.type === 'request_access') {      // 필요한 접근을 목록으로 올린다: 항상 사용자 클릭이 필요하고, 클릭해야 정책에 더하고 방해금지를 다시 시작한다
      const asked = normalizeNeeds((Array.isArray(args.needs) ? args.needs : []).map(n => ({ kind: n?.kind, value: n?.value })), { english: inEnglish(project) }), needs = needsGap(project, asked).filter(n => !coveredByShell(project, n) && !codexIgnores(project, n));      // 작업 폴더 셸로 이미 되는 명령은 다시 묻지 않는다
      if (asked.length && !needs.length && asked.every(n => codexIgnores(project, n))) { const note = m('srvcards.action.codexNote', asked.map(n => n.value).join(' · ').slice(0, 120), CODEX_COMMAND_NOTE);return { note: String(note), noteMsg: note }; }
      if (asked.length && !needs.length) return no(m('srvcards.action.alreadyAllowed'));
      const unsupported = [...new Set((Array.isArray(args.needs) ? args.needs : []).map(n => String(n?.kind ?? '').slice(0, 30)).filter(kind => kind && !NEED_KINDS.includes(kind)))];
      if (!needs.length) return no(unsupported.length ? m('srvcards.action.unsupportedKind', listed(unsupported), listed(NEED_KINDS)) : m('srvcards.action.badNeed', listed(NEED_KINDS)));
      const why = cleanLine(args.needs.map(n => n?.why).filter(Boolean).join(' / '), 300);
      const grantable = needs.filter(n => !hardStopNeed(n)), hard = needs.length - grantable.length;
      if (!grantable.length) return no(m('srvcards.action.hardNeed'));
      const skippedKinds = unsupported.length ? m('srvcards.action.skippedKind', listed(unsupported)) : '', skippedHard = hard ? m('srvcards.action.skippedHard', hard) : '';      // 모르는 kind·반드시 멈출 일은 조용히 버리지 않고 카드 요약에 적는다
      return { args: { needs: grantable, ...(why ? { why } : {}) }, needsClick: true, ...said(m('srvcards.action.accessSummary', grantable.length, needList(grantable), skippedKinds, skippedHard)) };
    }
    if (row.type === 'fix_goal') {
      // 목표를 적지 않은 수정 지시는 지금 도는 목표(없으면 결정 대기 → 가장 최근)에 적용한다. 적었는데 맞지 않으면 거절한다.
      const run = this.store.get('runs', String(args.runId || chatRunOf(this.store.where('runs', 'projectId', project.id))?.id || ''));
      if (!run || run.projectId !== project.id) return no(m('srvcards.action.noGoal'));
      const text = cleanLine(args.text, 2000);
      if (!text) return no(m('srvcards.action.emptyFix'));
      return { args: { runId: run.id, text }, needsClick: false, ...said(m('srvcards.action.fixSummary', cleanLine(runTitle(run), 60))) };
    }
    const item = items.find(i => i.id === String(args.itemId ?? ''));
    if (!item) return no(m('srvcards.action.itemClosed'));
    let option = item.options.find(o => o.id === String(args.option ?? ''));
    const given = String(args.option ?? '').trim().toLowerCase();
    if (!option && /^[a-z]$/.test(given)) {      // 묶음의 선택지 글자(a, b …): 그 항목 선택지의 표시 순서
      option = item.options[given.charCodeAt(0) - 97];
      if (!option) return no(m('srvcards.action.letterRange', given, String.fromCharCode(96 + item.options.length)));
    }
    if (!option) return no(m('srvcards.action.noOption', String(args.option ?? '').slice(0, 40)));
    const text = typeof args.text === 'string' ? args.text.trim().slice(0, 4000) : '';
    if (option.text === 'required' && !text) return no(m('srvcards.action.needsText'));
    return { args: { itemId: item.id, option: option.id, ...(text ? { text } : {}) }, needsClick: NEEDS_CLICK_KINDS.includes(item.kind) || option.confirm === true && NEEDS_CLICK_KINDS.includes(item.kind),
      ...said(m('srvcards.action.chose', pick(cleanLine(item.title || item.summary, 60), item.title ? item.titleMsg : item.summaryMsg), optionMsg(item, option))) };
  },
  // 아직 적용하지 않은 지시를 취소한다(결정함·대화의 버튼, 총괄의 cancel_instruction이 같은 길). 대화의 지시 줄에 「취소됨」으로 남는다.
  cancelChatAction(rowId, reason) {
    const row = this.store.get('meta', rowId);
    check(!this.chatActionsApplying.has(rowId), m('srvcards.action.applyingNow'), 409);
    check(row && OPEN_ORDER_STATUSES.includes(row.status), m('srvcards.action.handled'), 409);
    row.status = 'cancelled';setMsg(row, 'reason', reason);this.store.put('meta', row);
    return row;
  },
  async tryChatAction(row) {
    this.chatActionsApplying.add(row.id);
    try { return await this.applyChatAction(row); } finally { this.chatActionsApplying.delete(row.id); }
  },
  // 지시 한 건을 적용한다. 일시적인 이유(에이전트가 바쁨 등)면 waiting으로 두고 tick이 다시 시도한다.
  async applyChatAction(row) {
    const actor = (row.clickChannel ?? row.actor?.channel) === 'public' ? PUBLIC_ACTOR : LOCAL_ACTOR, services = { actor, viaChat: true };
    if (!String(row.userText ?? '').trim() && !row.clicked) { Object.assign(row, { status: 'pending_click' });this.store.put('meta', row);return row; }
    let outcome = null, startedRunId = null, followUp = false;
    try {
      if (row.type === 'cancel_instruction') outcome = this.cancelChatAction(row.args.actionId, m('srvcards.action.cancelledByChat'));
      else if (row.type === 'drop_candidate') outcome = this.dropPlanCandidate(row.projectId, row.args.candidateId, { reason: row.args.reason, channel: actor.channel, record: false });
      else if (row.type === 'decision') {
        const item = this.chatOpenItems(row.projectId, actor).find(i => i.id === row.args.itemId);
        check(item, m('srvcards.action.itemClosed'), 409);
        check(item.options.some(o => o.id === row.args.option), m('srvcards.action.optionChanged'), 409);
        outcome = await this.answerDecision({ id: item.id, option: row.args.option, text: row.args.text, ...payloadOf(item) }, services);
      } else if (row.type === 'start_goal') {
        check(!actor.redact, m('srvcards.action.localStart'), 403);
        const project = this.store.get('projects', row.projectId);
        if (autoStartHeld(project)) throw heldFault(m('srvcards.action.afterResume'), 'user-pause');
        if (this.store.all('runs').some(r => r.projectId === row.projectId && holdsGoalSlot(project, r)))      // 임시 완료·아침 확인 대기는 기다리지 않는다(같은 폴더의 동시 쓰기는 폴더 대기가 막는다)
          throw heldFault(m('srvcards.action.afterGoal'), 'prior-goal');      // 대기열: tick이 WAIT_LIMIT_MS까지 다시 시도하고, 그래도 안 되면 「적용하지 못한 지시」로 사용자에게 알린다(다시 시도 가능)
        const title = cleanLine(row.args.title, 120), twin = title && this.store.all('runs').find(r => r.projectId === row.projectId && r.status === 'completed' && (Number(r.updatedAt ?? r.finishedAt ?? r.createdAt) || 0) >= row.at && cleanLine(String(r.goal ?? '').split('\n')[0], 120) === title);
        if (twin) { row.status = 'refused';setMsg(row, 'reason', m('srvcards.action.twinDone'));this.store.put('meta', row);return row; }      // 결함 52
        outcome = await this.startProjectGoal(row.projectId, { requestId: requestIdOf(row.id), text: row.args.sentence, ...(row.args.title ? { title: row.args.title } : {}), ...(row.args.completion ? { completion: row.args.completion } : {}), ...(row.args.command ? { command: row.args.command } : {}) }, { actor });
        startedRunId = outcome?.run?.id ?? null;
      } else if (row.type === 'request_access') {
        check(row.clicked === true, m('srvcards.action.clickApply'), 403);
        requirePermission(actor, 'widenPolicy');
        outcome = await this.widenPolicyWithNeeds(row.projectId, row.args.needs);
      } else if (row.type === 'fix_goal') {
        const target = this.store.get('runs', row.args.runId);
        if (target && executionEnded(target.status)) {      // 이미 끝난 목표에는 붙일 수 없다: 그 내용으로 같은 프로젝트에 후속 목표를 만든다(목표를 만드는 길은 startProjectGoal 하나)
          check(!actor.redact, m('srvcards.action.localStart'), 403);
          const slotProject = this.store.get('projects', row.projectId);
          if (autoStartHeld(slotProject)) throw heldFault(m('srvcards.action.afterResume'), 'user-pause');
          if (this.store.all('runs').some(r => r.projectId === row.projectId && holdsGoalSlot(slotProject, r)))
            throw heldFault(m('srvcards.action.afterGoal'), 'prior-goal');
          outcome = await this.startProjectGoal(row.projectId, { requestId: requestIdOf(row.id), text: `${projectText(slotProject, '후속 수정', 'Follow-up fix')}: ${cleanLine(target.goal?.split('\n')[0], 100)}\n${row.args.text}` }, { actor });
          startedRunId = outcome?.run?.id ?? null;
          followUp = true;
        } else outcome = await this.applyDecisionFix(row.args.runId, row.args.text, { viaChat: true });
      }
      else if (row.type === 'pause_project') outcome = this.pauseProject(row.projectId);
      else outcome = this.resumeProject(row.projectId);
    } catch (error) {
      if (error?.status === 403) { const held = this.store.get('meta', row.id) || row;Object.assign(held, { status: 'pending_click', clicked: false });setMsg(held, 'reason', m('srvcards.action.localApply'));this.store.put('meta', held);return held; }
      const transient = isTransientApplyError(error) || error?.transient === true;
      // 앞 목표가 사용자를 기다리는 동안(확인·일시정지·막힘)은 만료하지 않는다: 한도는 일하는 앞 목표를 끝없이 기다리지 않기 위한 것이다.
      const waitsOnUser = ['user-pause', 'goal-pause'].includes(error?.waits) || error?.waits === 'prior-goal' && !this.store.all('runs').some(r => r.projectId === row.projectId && holdsGoalSlot(this.store.get('projects', row.projectId), r) && !['awaiting_user', 'paused', 'blocked'].includes(r.status));
      const expired = !waitsOnUser && this.now() - row.at > WAIT_LIMIT_MS;
      const next = this.store.get('meta', row.id) || row;
      const behind = ['srvcards.action.afterGoal', 'srvcards.action.afterResume'].includes(error?.msg?.k);      // 앞 목표를 기다리는 것은 그렇게 적는다(결함 133)
      const why = transient && !expired ? (behind ? error.msg : m('srvcards.action.applyLater')) : transient ? m(behind ? 'srvcards.action.expiredGoal' : 'srvcards.action.expired') : pick(cleanLine(error.message, 200), error.msg);
      Object.assign(next, { status: transient && !expired ? 'waiting' : 'refused', reason: String(why), ...(isMsg(why) ? { reasonMsg: why } : {}) });
      this.store.put('meta', next);
      return next;
    }
    const done = this.store.get('meta', row.id) || row;
    Object.assign(done, { status: 'applied', appliedAt: this.now(), reason: null, ...(startedRunId ? { runId: startedRunId } : {}), ...(followUp ? { followUp: true } : {}) });
    this.store.put('meta', done);
    this.recordChatAction(done);
    return done;
  },
  // 기록: 결정 기록(구조화), 결정 줄(decisions.md), 방해금지 중이면 방해금지 기록에도 같은 줄(사용자 지시라 리뷰 검토 없음).
  recordChatAction(row) {
    const project = this.store.get('projects', row.projectId);
    this.decisionRecord?.(row.projectId, 'chat_action', row.id, { at: row.appliedAt, role: 'user', channel: row.actor.channel, reference: row.deliveryId, action: row.type,
      details: { summary: row.summary, userText: row.userText } });
    const say = (korean, english) => projectText(project, korean, english), summary = storedText(project, row, 'summary');
    this.recordDecisionLine?.(row.projectId, `${new Date(row.appliedAt + 9 * 3600 * 1000).toISOString().replace('T', ' ').slice(0, 16)} · ${say('총괄 대화', 'Coordinator chat')} · ${summary} · ${row.actor.channel}${say('(대화)', ' (chat)')} · ${project?.name ?? ''}`.slice(0, 400));
    if (quietEnabled(project)) {
      this.recordQuietDecision(row.projectId, { kind: 'scope_choice', decidedBy: 'user', viaChat: true, followUp: 'none', quietGeneration: project.quietMode.generation, goalTitle: cleanLine(project.name, 120),
        summary: say(`사용자가 총괄 대화로 지시: ${row.summary}`, `The user instructed through the Coordinator chat: ${summary}`),
        rationale: say(`${KIND_LABEL.scope_choice}. 원문: ${row.userText}`, `${render(kindMsg('scope_choice'), 'en')}. Original words: ${row.userText}`), review: [], evidence: [row.deliveryId] });
    }
  },
  // 대기 중인 지시를 다시 시도한다(엔진 tick).
  async chatActionsTick() {
    if (this.chatActionsBusy) return;
    this.chatActionsBusy = true;
    try {
      for (const peeked of this.store.peekWhere('meta', 'kind', 'chat-action').filter(r => r.status === 'waiting')) { const row = this.store.get('meta', peeked.id);if (row?.status === 'waiting') await this.tryChatAction(row); }      // 앞의 것을 적용하는 동안 취소된 지시는 건너뛴다      // 기다리는 것만 최신 복사로 처리한다(공유 행으로 거른다)
    } finally { this.chatActionsBusy = false; }
  },
  // 화면의 카드 버튼: 클릭을 기다리던 지시를 적용하거나 취소한다.
  async answerChatAction(projectId, rowId, decision, options = {}) {
    const row = this.store.get('meta', rowId);
    check(row && row.kind === 'chat-action' && row.projectId === projectId, m('srvcards.action.notFound'), 404);
    check(['apply', 'cancel'].includes(decision), m('srvcards.action.applyOrCancel'));
    if (decision === 'cancel') return this.cancelChatAction(rowId, m('srvcards.action.cancelled'));
    check(row.status === 'pending_click', m('srvcards.action.handled'), 409);
    Object.assign(row, { status: 'pending', clicked: true, clickChannel: actorFrom(options).channel });this.store.put('meta', row);
    return this.tryChatAction(row);
  },
  // 적용하지 못한 사용자 지시(수정·목표 시작)는 조용히 버리지 않는다: 결정함에 「다시 시도/버림」으로 올리고, 남은 일이 이것이면 프로젝트는 「남은 일 없음」으로 쉬지 않는다.
  chatFailedActions(projectId) { return failedChatActions(this, projectId); },      // 읽기는 기다리는 항목 장부(waiting-items.js)가 한다
  // 같은 내용을 뒤에 이미 한 목표가 있으면 그 지시는 끝난 것이다(실패 기록이 나중에 올라와도 결정함에 남기지 않는다): 지시 뒤에 만든, 실패·취소·건너뜀이 아닌 목표의 글이 지시 글을 포함하거나 그 낱말의 대부분이 지시 글에 들어 있다.
  chatActionAlreadyDone(row) {
    const words = text => new Set(String(text ?? '').toLowerCase().split(/[\s,.:;()「」·\/\\→\-]+/).filter(w => w.length >= 2));
    const instruction = String(row.args?.text ?? row.args?.sentence ?? '').replace(/\s+/g, ' ').trim();
    if (!instruction) return false;
    const have = words(`${instruction} ${row.userText ?? ''}`);
    return this.store.where('runs', 'projectId', row.projectId).some(run => {
      if ((run.createdAt || 0) < (row.at || 0) || ['failed', 'cancelled', 'skipped'].includes(run.status)) return false;
      const goal = String(run.goal ?? '').replace(/\s+/g, ' ');
      if (goal.includes(instruction)) return true;
      const own = [...words(goal.split('\n').filter(l => !/^(후속 수정|Follow-up fix):/.test(l)).join(' '))];
      return own.length >= 4 && own.filter(w => [...have].some(h => h.startsWith(w))).length / own.length >= 0.8;
    });
  },
  chatFailItems() {
    return this.chatFailedActions().map(row => {
      // 그 뒤에 대상 목표가 고쳐졌거나 끝났으면 다른 길로 반영됐을 수 있다: 「못 했다」고 단정하지 않고 확인을 부탁한다(결함 151).
      const target = row.args?.runId ? this.store.peek('runs', row.args.runId) : null, moved = !target ? null : target.status === 'completed' ? 'ended'
        // 지시가 실패하던 때의 목표 버전(그 전에 보낸 요청의 가장 큰 버전)보다 지금 버전이 크면 그 뒤에 고쳐진 것이다.
        : target.version > Math.max(1, ...this.store.peekWhere('deliveries', 'runId', target.id).filter(d => (d.createdAt || 0) <= (row.at || 0)).map(d => d.version || 1)) ? 'changed' : null;
      const reason = row.reason ? pick(row.reason, row.reasonMsg) : m('srvcards.action.unknown'), short = pick(cleanLine(row.summary, 100), row.summaryMsg);
      // 총괄의 확인(instruction-check.js): 반영 안 됨이면 다시 시도할지 묻고, 판단하지 못했으면 그 말을 덧붙인다. 묻기 전·묻는 중이면 그렇게 적는다.
      const answered = moved ? row.check?.applied : null, notDone = answered === 'no';
      return { id: `chatfail:${row.id}`, kind: 'chatfail', projectId: row.projectId, chatActionId: row.id, ...setMsg({}, 'title', m(notDone ? 'srvcards.action.notDoneTitle' : moved ? 'srvcards.action.checkTitle' : 'srvcards.action.failTitle', short)),
        ...setMsg({}, 'who', m('srvcards.who.project')), here: true, notify: true, info: false,
        ...setMsg({}, 'detail', notDone ? m('srvcards.action.notDoneDetail', row.check.note, row.userText || '')
          : answered === 'unsure' ? m('srvcards.lines', m('srvcards.action.unsureNote', row.check.note), m('srvcards.action.checkDetail', moved === 'ended' ? 1 : 0, reason, row.userText || ''))
          : moved ? (awaitsCheck(this, row) ? m('srvcards.lines', m('srvcards.action.checking'), m('srvcards.action.checkDetail', 1, reason, row.userText || '')) : m('srvcards.action.checkDetail', moved === 'ended' ? 1 : 0, reason, row.userText || ''))
          : m('srvcards.action.failDetail', reason, row.userText || '')),
        ...said(m(notDone ? 'srvcards.action.notDoneSummary' : moved ? 'srvcards.action.checkSummary' : 'srvcards.action.failSummary', pick(cleanLine(row.summary, 80), row.summaryMsg))),
        options: [{ id: 'retry', ...setMsg({}, 'label', m('srvcards.action.retry')), text: 'none' }, { id: 'drop', ...setMsg({}, 'label', m(moved && !notDone ? 'srvcards.action.dropDone' : 'srvcards.action.drop')), text: 'none' }] };
    });
  },
  // 결함 56: 대화에서 누르길 기다리는 지시(접근 요청 카드·목표 시작 등, pending_click)와 조건을 기다리는 지시(waiting)도 결정함에 보인다. 누르면 대화 화면과 같은 `answerChatAction`을 쓴다.
  // 대화 화면은 이 항목을 따로 그리지 않는다(chatOpenItems가 뺀다): 같은 카드를 한 화면에 두 번 보이지 않게 한다.
  chatActionItems() {
    const out = [];
    for (const row of this.store.where('meta', 'kind', 'chat-action').filter(r => ['pending_click', 'waiting'].includes(r.status))) {
      const waiting = row.status === 'waiting', label = row.type === 'request_access' ? m('srvcards.action.accessRequest') : m('srvcards.action.chatOrder');
      // 결함 103: 지금 열어 줄 것이 없는 접근 요청(반드시 멈출 일이거나 작업 폴더 셸로 이미 됨)은 할 일로 보이지 않고, 남은 것만 적는다.
      let needs = row.args?.needs || [], summary = row.summary, summaryMsg = row.summaryMsg;
      if (row.type === 'request_access' && needs.length) {
        const project = this.store.peek('projects', row.projectId), open = needs.filter(n => !hardStopNeed(n) && !coveredByShell(project, n) && !codexIgnores(project, n));
        if (!open.length) continue;
        if (open.length !== needs.length) { needs = open;summaryMsg = m('srvcards.action.accessSummary', open.length, needList(open), '', '');summary = String(summaryMsg); }
      }
      const access = row.type === 'request_access' && needs.length, brief = max => pick(cleanLine(summary, max), summaryMsg);
      const words = access && !waiting ? accessExplanationMsg(needs, row.args.why || '', [], { list: true }) : null;
      out.push({ id: `chataction:${row.id}`, kind: 'chataction', projectId: row.projectId, chatActionId: row.id, ...setMsg({}, 'title', access ? m('srvcards.action.accessTitle', m('srvcards.dot', ...[...new Map(needs.map(n => [needWhat(n), needWhatMsg(n)])).values()])) : m('srvcards.action.titled', waiting ? m('srvcards.action.waitingOrder') : label, brief(100))), ...setMsg({}, 'who', m('srvcards.who.project')), here: true,
        notify: !waiting, info: waiting, ...setMsg({}, 'detail', words ? m('srvcards.lines', words, m('srvcards.action.userText', row.userText || '')) : m('srvcards.concat', waiting ? m('srvcards.concat', row.reason ? pick(row.reason, row.reasonMsg) : m('srvcards.action.waitCondition'), ' ') : '', m('srvcards.action.userText', row.userText || ''))),
        ...said(m(waiting ? 'srvcards.action.summaryWaiting' : 'srvcards.action.summaryClick', brief(80))),
        options: waiting ? [{ id: 'cancel', ...setMsg({}, 'label', m('srvcards.action.cancelWaiting')), text: 'none', confirm: true }] : [{ id: 'apply', ...setMsg({}, 'label', row.type === 'request_access' ? m('srvcards.action.allow') : m('srvcards.action.apply')), text: 'none' }, { id: 'cancel', ...setMsg({}, 'label', m('srvcards.action.cancel')), text: 'none' }] });
    }
    return out;
  },
  async answerChatActionItem(item, option, services) { return this.answerChatAction(item.projectId, item.chatActionId, option, { actor: actorFrom(services) }); },
  async answerChatFail(item, option) {
    const row = this.store.get('meta', item.chatActionId);
    check(row && row.status === 'refused', m('srvcards.action.orderHandled'), 409);
    if (option === 'drop') { Object.assign(row, { dismissed: true });this.store.put('meta', row);return { dropped: true }; }
    Object.assign(row, { status: 'pending', clicked: true, reason: null, at: this.now() });delete row.reasonMsg;delete row.check;this.store.put('meta', row);
    const result = await this.tryChatAction(row);
    return { status: result.status };
  },
  chatNotesOf(projectId) {
    return this.store.where('meta', 'kind', 'chat-action').filter(r => r.projectId === projectId && !r.deliveryId).sort((a, b) => a.at - b.at).slice(-25)
      .map(({ id, type, summary, summaryMsg, status, at }) => ({ id, type, summary, ...(summaryMsg ? { summaryMsg } : {}), status, reason: null, at }));
  },
  chatActionsOf(deliveryId) {
    return this.store.where('meta', 'kind', 'chat-action').filter(r => r.deliveryId === deliveryId).sort((a, b) => a.n - b.n)
      .map(({ id, type, summary, summaryMsg, status, reason, reasonMsg, needsClick, args }) => ({ id, type, summary, ...(summaryMsg ? { summaryMsg } : {}), status, reason: reason ?? null, ...(reason && reasonMsg ? { reasonMsg } : {}), needsClick, ...(type === 'decision' ? { option: args.option } : {}) }));
  }
};
