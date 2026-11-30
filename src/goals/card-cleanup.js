// 의미 없어진 결정 카드 정리 제안: 결정함에 쌓인 「끝내지 못한 일」·「실행하지 못한 지시」·「누르길 기다리는 지시」 카드를 총괄이 최근 결정 기록과 대화를 보고 「더 할 일이 없는 것」으로 가려내면,
// 앱이 카드 한 장(「이 카드들은 다음 이유로 더 할 일이 없습니다. 닫을까요?」)으로 묶어 올린다. 버튼은 「모두 닫기」와 「그대로 두기」다. 총괄이 고르기만 하고 닫는 것은 사용자의 한 번 누름이다.
import { m, render } from '../../public/i18n/index.js';
import { id, jsonReply } from '../core/util.js';
import { cleanLine } from '../core/text.js';
import { maskSecrets } from '../core/diagnostics.js';
import { runlessDelivery } from './delivery/pipeline.js';
import { plainText } from './plain-report.js';
import { inEnglish, projectText, storedText } from '../core/reply-language.js';

const KINDS = new Set(['continuationitem', 'chatfail', 'chataction', 'accessneed']);
const MIN_CARDS = 3, EVERY_MS = 30 * 60_000, LOOK_MS = 2 * 60_000, KEPT_LIMIT = 200;      // 프로젝트마다 30분(마지막 요청 시각은 DB에 있어 서버를 다시 띄워도 이어진다), 살펴보는 간격은 2분
const rowKey = projectId => `card-cleanup:${projectId}`;
// KIND_WORD는 총괄에게 보내는 글에도 쓴다. 카드에 보일 때는 같은 말의 키를 쓴다.
const kindMsg = kind => (Object.hasOwn(KIND_WORD, kind) ? m(`srvgoals.cleanup.kind.${kind}`) : String(KIND_WORD[kind]));
const KIND_WORD = { continuationitem: '끝내지 못한 일', chatfail: '실행하지 못한 지시', chataction: '확인을 기다리는 지시', accessneed: '권한 요청' };

// 정리 대상 후보: 이 프로젝트의 열린(선택지가 있는) 카드 중 닫아도 되는 종류. 이미 「그대로 두기」한 카드는 뺀다.
export function cleanupCandidates(engine, projectId, kept = [], given = null) {
  let items = given;if (!items) { try { items = (engine.collectDecisionsShared ? engine.collectDecisionsShared() : engine.decisions({})).items; } catch { return []; } }
  const skip = new Set(kept);
  return items.filter(i => KINDS.has(i.kind) && i.projectId === projectId && !i.info && Array.isArray(i.options) && i.options.length && !skip.has(i.id));
}
export function cleanupPrompt(cards, records, chats, project = null) {
  const say = (korean, english) => projectText(project, korean, english);
  const kindWord = kind => (inEnglish(project) && Object.hasOwn(KIND_WORD, kind) ? render(kindMsg(kind), 'en') : KIND_WORD[kind]);
  const list = cards.map((c, i) => `${i + 1}. [${kindWord(c.kind)}] ${cleanLine(storedText(project, c, 'title'), 120)} — ${cleanLine(storedText(project, c, 'detail'), 300)}`).join('\n');
  const none = say('(없음)', '(none)');
  return say('[Agent Roundtable · 의미 없는 카드 정리]\n작업하지 말고 읽기 전용으로 답하세요. 아래는 사용자의 결정함에 쌓인 카드입니다. 프로젝트의 최근 결정 기록과 사용자 대화를 보고, 이미 다른 방식으로 해결됐거나 사용자가 그 방향을 접어서 더 할 일이 없는 카드만 가려내세요. '
    + '확실하지 않으면 고르지 마세요(사용자가 직접 봐야 하는 카드는 그대로 둡니다). 이유는 쉬운 한 줄로, 문서·절 번호·id·약어 없이 쓰세요.\n',
  '[Agent Roundtable · Cleanup of cards with nothing left to do]\nDo not do any work; answer read-only. Below are the cards piled up in the user’s Decision Inbox. Look at the recent decision records of the project and the chats with the user, and pick only the cards that need nothing more because they were already solved another way or the user dropped that direction. '
    + 'If you are not sure, do not pick it (cards the user has to see stay as they are). Write each reason as one plain line, without document or section numbers, ids or abbreviations.\n')
    + `${say('JSON 하나만 답하세요', 'Answer with a single JSON only')}: {"closable":[{"n":1,"reason":"…"}]}\n${say('[카드]', '[Cards]')}\n${list}\n${say('[최근 결정 기록]', '[Recent decision records]')}\n${records.join('\n') || none}\n${say('[최근 사용자 대화]', '[Recent chats with the user]')}\n${chats.join('\n') || none}`;
}

export const cardCleanup = {
  async cardCleanupTick() {
    if (this.closed || this.draining || this.holdingNew || this.cardCleaning) return;
    if (!this.cardCleanupAt) { this.cardCleanupAt = this.now();return; }      // 서버를 띄운 직후 한 번은 건너뛴다
    if (this.cardCleanupAt + LOOK_MS > this.now()) return;
    this.cardCleanupAt = this.now();
    this.cardCleaning = true;
    try {
      for (const project of this.store.peekAll('projects')) {
        const lead = project.intake?.lead?.sessionId;
        if (!lead || this.quietLoopJobs.has(project.id)) continue;
        const row = this.store.get('meta', rowKey(project.id)) || { id: rowKey(project.id), kind: 'card-cleanup', projectId: project.id, status: 'idle', kept: [] };
        if (row.status === 'open' || (row.lastAt && this.now() - row.lastAt < EVERY_MS)) continue;
        const cards = cleanupCandidates(this, project.id, row.kept);
        if (cards.length < MIN_CARDS) continue;
        let session;try { session = this.session(lead); } catch { continue; }
        if (!this.intakeSessionFree(session)) continue;
        await this.reviewStaleCards(project, row, cards, session);
        return;
      }
    } finally { this.cardCleaning = false; }
  },
  async reviewStaleCards(project, row, cards, session) {
    session = this.session(session.id);
    const records = this.store.where('meta', 'kind', 'decision-record').filter(r => r.projectId === project.id).slice(-10).map(r => `- ${cleanLine(plainText(storedText(project, r, 'summary') || r.decisionKind || ''), 160)}`);
    const chats = this.store.where('deliveries', 'projectId', project.id).filter(d => d.kind === 'user_chat' && d.userText).slice(-8).map(d => `- ${cleanLine(maskSecrets(d.userText), 200)}`);
    const body = cleanupPrompt(cards, records, chats, project), controller = new AbortController();
    const delivery = runlessDelivery(this, { id: id(), projectId: project.id, sessionId: session.id, session, kind: 'card_cleanup', origin: { projectId: project.id, role: 'lead', runId: null, runVersion: null }, body });
    delivery.requestedModel = session.model ?? null;
    this.store.transaction(() => { this.store.put('deliveries', delivery);this.store.event('delivery.queued', { deliveryId: delivery.id, runId: null, kind: delivery.kind }, this.now()); });
    const result = await this.oneShotSend({ delivery, session, controller, timeoutMs: 180_000, stream: m('srvcards.stream.cleanup'), bind: true, running: { runId: null, kind: 'card_cleanup', projectId: project.id } });
    const ok = result?.status === 'succeeded';
    this.oneShotClose(delivery, { status: ok ? 'succeeded' : 'abandoned', result: ok ? String(result.result ?? '').slice(0, 16000) || null : null, usage: result?.usage ?? null,
      reason: ok ? null : (result?.reason || String(m('srvgoals.cleanup.failed'))), ...(ok || result?.reason ? {} : { reasonMsg: m('srvgoals.cleanup.failed') }), finishedAt: this.now() }, { result });
    if (ok && result?.nativeId) this.intakeBind(session.id, result.nativeId);
    const data = ok ? jsonReply(result.result) : null, picked = [];
    for (const entry of Array.isArray(data?.closable) ? data.closable : []) {
      const card = cards[Number(entry?.n) - 1], reason = plainText(cleanLine(entry?.reason, 160));
      if (card && reason.length >= 4 && !picked.some(p => p.cardId === card.id)) picked.push({ cardId: card.id, kind: card.kind, ledgerItemId: card.ledgerItemId ?? null, ledgerDigest: card.ledgerDigest ?? null, chatActionId: card.chatActionId ?? null, title: cleanLine(card.title, 120), ...(card.titleMsg && render(card.titleMsg, 'ko') === cleanLine(card.title, 120) ? { titleMsg: card.titleMsg } : {}), reason });
    }
    const next = this.store.get('meta', rowKey(project.id)) || row;
    // 가려낸 것이 없으면 이번에 본 카드는 「그대로 두기」로 적어 같은 카드로 다시 묻지 않는다(총괄이 못 가려낸 것을 반복해서 묻지 않는다).
    this.store.put('meta', picked.length ? { ...next, status: 'open', items: picked, at: this.now(), lastAt: this.now() } : { ...next, status: 'idle', items: [], kept: [...new Set([...(next.kept || []), ...cards.map(c => c.id)])].slice(-KEPT_LIMIT), lastAt: this.now() });
    this.store.event('project.card_cleanup', { projectId: project.id, asked: cards.length, closable: picked.length, ok }, this.now());
    return { asked: cards.length, closable: picked.length };
  },
  // 결정함 카드: 아직 열려 있는 항목만 보인다(그 사이 사용자가 처리한 카드는 빠진다). 하나도 남지 않으면 카드가 사라진다.
  cardCleanupItems(given = null) {
    const out = [];
    for (const row of this.store.where('meta', 'kind', 'card-cleanup').filter(r => r.status === 'open')) {
      const open = new Set(cleanupCandidates(this, row.projectId, [], given).map(c => c.id)), items = (row.items || []).filter(i => open.has(i.cardId));
      if (!items.length) continue;
      const title = m('srvgoals.cleanup.title', items.length), who = m('srvgoals.common.coordinator'), summary = m('srvgoals.cleanup.summary', items.length);
      const detail = m('srvgoals.common.lineJoin', m('srvgoals.cleanup.intro'), ...items.map(i => m('srvgoals.cleanup.line', kindMsg(i.kind), i.titleMsg ?? i.title, i.reason)));
      const closeAll = m('srvgoals.cleanup.closeAll', items.length), keep = m('srvgoals.cleanup.keep');
      out.push({ id: `cardcleanup:${row.projectId}`, kind: 'cardcleanup', projectId: row.projectId, title: String(title), titleMsg: title, who: String(who), whoMsg: who, here: true, notify: true, info: false,
        summary: String(summary), summaryMsg: summary, recommendation: 'closeall',
        detail: String(detail), detailMsg: detail,
        options: [{ id: 'closeall', label: String(closeAll), labelMsg: closeAll, text: 'none', confirm: true }, { id: 'keep', label: String(keep), labelMsg: keep, text: 'none' }] });
    }
    return out;
  },
  async answerCardCleanup(item, option, services) {
    const row = this.store.get('meta', rowKey(item.projectId));
    if (!row || row.status !== 'open') return { closed: 0 };
    const items = row.items || [];
    let closed = 0;
    if (option === 'closeall') {
      for (const entry of items) {
        const card = cleanupCandidates(this, row.projectId).find(c => c.id === entry.cardId);
        if (!card) continue;      // 그 사이 처리됐다
        try {
          if (entry.kind === 'continuationitem') await this.decideContinuationItem(card, 'exclude', { ledgerDigest: card.ledgerDigest }, entry.reason, services);
          else if (entry.kind === 'chatfail') await this.answerChatFail(card, 'drop');
          else if (entry.kind === 'chataction') await this.answerChatAction(row.projectId, card.chatActionId, 'cancel', { actor: services?.actor });
          else if (entry.kind === 'accessneed') this.denyNeeds(row.projectId, card.quietRecordId);      // 거절: 정책은 그대로, 카드만 닫는다
          closed++;
        } catch { /* 닫지 못한 카드는 그대로 남는다 */ }
      }
    }
    const kept = option === 'keep' ? [...new Set([...(row.kept || []), ...items.map(i => i.cardId)])].slice(-KEPT_LIMIT) : row.kept || [];
    this.store.put('meta', { ...this.store.get('meta', row.id), status: 'idle', kept, items: [], closedAt: this.now(), lastAction: option, closed });
    this.store.event('project.card_cleanup_answered', { projectId: row.projectId, option, closed }, this.now());
    return { closed, option };
  }
};
