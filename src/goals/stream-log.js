// 현황창의 실시간 대화(WO-16): 공급자 스트림 항목을 전달별로 저장하고 구독자에게 흘린다. 표시 전용이다 — 판정·권한·근거·승인에 쓰이지 않고, 엔진의 다른 상태를 바꾸지 않는다.
// 모든 글은 64KB 여유분으로 자른 뒤 maskSecrets를 거치고 항목 2KB·도구 출력 1KB로 다시 자른다(마스킹 전에 최종 길이로 자르지 않는다). 전달당 2MB·전체 512MB 상한(넘으면 새 항목만 생략, 지우지 않는다).
// 기록 실패(저장소·깨진 줄)는 삼킨다: 전달은 멈추지 않는다.
import { APPROVAL_STATES } from '../../public/shared/approval-state.js';
import { maskMessage, maskSecrets } from '../core/diagnostics.js';
import { check } from '../core/util.js';
import { publicEntry } from '../agents/providers/stream-entries.js';
import { actorFrom } from '../core/actor.js';
import { allow } from '../core/permissions.js';
import { isMsg, m } from '../../public/i18n/index.js';

export const STREAM = Object.freeze({ entryChars: 2048, outputChars: 1024, deliveryBytes: 2 * 1024 * 1024, totalBytes: 512 * 1024 * 1024, readLimit: 500,
  keepMs: 90 * 24 * 3600 * 1000, slack: 65536 });
const toolId = value => typeof value === 'string' && /^[A-Za-z0-9_:-]{1,128}$/.test(value) && cleanStream(value, 128) === value ? { toolId: value } : {};
const cleanStream = (value, max) => maskSecrets(String(value ?? '').slice(0, STREAM.slack)).slice(0, max);

export const streamLog = {
  // 서버를 시작할 때 보존 기간(90일)이 지난 항목을 지운다(저장소 이상은 삼킨다).
  pruneStreams() {
    try { return this.store.pruneStream(this.now() - STREAM.keepMs); } catch { return 0; }
  },
  // 한 항목을 저장하고 구독자에게 신호를 보낸다. 반환: 저장했는가.
  recordStream(deliveryId, entry) {
    try {
      const known = this.streamState.get(deliveryId) ?? { bytes: this.store.streamBytes(deliveryId), closed: false, ctx: null };
      this.streamState.set(deliveryId, known);
      if (known.closed) return false;
      const delivery = known.ctx ? null : this.store.get('deliveries', deliveryId);
      known.ctx ??= delivery ? { runId: delivery.runId ?? null, sessionId: delivery.sessionId ?? null, projectId: delivery.projectId ?? this.store.get('runs',
        delivery.runId)?.projectId ?? null } : {};
      const shaped = this.shapeStream(entry);
      if (!shaped) return false;
      const size = JSON.stringify(shaped).length;
      const over = known.bytes + size > STREAM.deliveryBytes;
      const omitted = m('srverrors.stream.omitted');
      const stored = over ? { type: 'omitted', text: String(omitted), textMsg: omitted } : shaped;
      known.bytes += JSON.stringify(stored).length;
      if (over) known.closed = true;
      if ((this.streamAdds = (this.streamAdds ?? 0) + 1) % 100 === 1
        && this.store.streamSize() > STREAM.totalBytes) this.streamFull = true;      // 전체 상한은 가끔만 다시 잰다
      if (this.streamFull) return false;
      const seq = this.store.addStream(deliveryId, this.now(), stored);
      if (seq === null || seq === undefined) return false;
      this.progressFold?.(deliveryId, stored, this.now());
      this.store.emit('stream', { kind: 'delivery.event', deliveryId, projectId: known.ctx.projectId ?? null, runId: known.ctx.runId ?? null, sessionId: known.ctx.sessionId ?? null,
        seq });      // 본문 없는 신호만(본문은 이어받기 API)
      return true;
    } catch {
      return false;
    }
  },
  // 항목을 저장 형태로: 글 2KB, 도구 대상 300자, 출력 1KB, 최종 요약. 알 수 없는 종류는 버린다.
  shapeStream(entry) {
    if (!entry || typeof entry !== 'object') return null;
    switch (entry.type) {
      case 'text': {
        const raw=String(entry.text ?? ''),masked=maskSecrets(raw.slice(0,STREAM.slack));
        return {type:'text',text:masked.slice(0,STREAM.entryChars),
          ...((entry.truncated===true || raw.length>STREAM.slack || masked.length>STREAM.entryChars)?{truncated:true}:{})};
      }
      case 'plan': {
        const row = item => ({ ...(item.id ? { id: cleanStream(item.id, 40) } : {}), ...(item.text ? { text: cleanStream(item.text, 300) } : {}), ...(item.activeText ? { activeText: cleanStream(item.activeText, 300) } : {}), ...(item.status ? { status: String(item.status).slice(0, 20) } : {}) });
        return Array.isArray(entry.items) ? { type: 'plan', items: entry.items.slice(0, 30).map(row) } : entry.task ? { type: 'plan', task: row(entry.task) } : null;
      }
      case 'tool': return { type: 'tool', tool: cleanStream(entry.tool, 60), target: cleanStream(entry.target, 300).split('\n')[0], ...toolId(entry.toolId) };
      case 'tool_result': return { type: 'tool_result', text: cleanStream(entry.text, STREAM.outputChars), ...(Number.isInteger(entry.code) ? { code: entry.code }
        : {}), ...(typeof entry.error==='boolean' ? {error:entry.error} : {}), ...toolId(entry.toolId) };
      case 'approval': return { type: 'approval', text: cleanStream(entry.text, 300), ...(isMsg(entry.text) ? { textMsg: maskMessage(entry.text) } : {}), ...(APPROVAL_STATES.includes(entry.state) ? { state: entry.state } : {}) };
      case 'user': return { type: 'user', text: cleanStream(entry.text, STREAM.entryChars), ...(entry.targetRole ? { targetRole: cleanStream(entry.targetRole, 30) } : {}) };
      case 'supervisor': return { type: 'supervisor', subtype: cleanStream(entry.subtype || 'prompt', 40), summary: cleanStream(entry.summary || '', 300),
        ...(isMsg(entry.summary) ? { summaryMsg: maskMessage(entry.summary) } : {}), text: cleanStream(entry.text || '', STREAM.entryChars) };
      case 'final': return { type: 'final', summary: entry.summary ?? null, text: cleanStream(entry.text, 400),...(entry.textMsg?{textMsg:maskMessage(entry.textMsg)}:{}),...(entry.exactText===true?{exactText:true}:{}) };
      default: return null;
    }
  },
  // 전달이 끝나면 상태를 정리하고 최종 회신 항목을 남긴다(요약 3줄은 이미 마스킹돼 있다).
  finishStream(deliveryId, delivery) {
    const raw=String(delivery.result ?? delivery.reason ?? ''),first=raw.split('\n').find(line => line.trim()) ?? '';
    // 답이 없어 멈춤 이유를 보이는 줄에는 이유의 키를 함께 둔다(화면 언어로 읽힌다).
    const why = delivery.result === undefined || delivery.result === null || delivery.result === '' ? delivery.reasonMsg : null;
    this.recordStream(deliveryId, { type: 'final', summary: delivery.summary ?? null, ...(why ? { textMsg: why } : {}),
      text:first,...(!delivery.summary && raw===first && raw.length<=400?{exactText:true}:{}) });
    this.streamState?.delete(deliveryId);
  },
  // 이어받기: after 뒤의 항목. 본인 확인을 거치지 않은 외부 요청에는 도구 입력·출력을 빼고 표식만 준다(저장분은 이미 마스킹·1KB 절단).
  streamView(deliveryId, options = {}) {
    const { after = 0 } = options, redact = !allow(actorFrom(options), 'streamDetail');      // 실행 상세를 줄일지는 권한 표(streamDetail)가 정한다
    check(this.store.get('deliveries', deliveryId), m('srverrors.delivery.notFound'), 404);
    const rows = this.store.streamSince(deliveryId, after, STREAM.readLimit);
    return { deliveryId, entries: redact ? rows.map(row => ({ seq: row.seq, at: row.at, entry: publicEntry(row.entry) })) : rows };
  }
};
