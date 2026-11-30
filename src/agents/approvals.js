// 실행 허가 요청 대기열(WO-4 ④): Codex 관리 세션이 명령 실행·파일 변경 허가를 물으면 여기에 올려 두고 사용자가 결정함에서 답한다.
// 기본은 지금처럼 자동 거절이고, 목표별로 켠 목표만 이 대기열을 쓴다. 답이 10분 안에 없으면 거절하고, 목표를 일시정지·종료하면 바로 거절한다.
// "세션 동안 허용" 같은 넓은 허가는 만들지 않는다(이번 한 건만 허용하거나 거절한다). 요청 내용은 메모리에만 있고 서버가 다시 시작되면 사라진다.
import { Fault, id } from '../core/util.js';
import { maskSecrets } from '../core/diagnostics.js';
import { m } from '../../public/i18n/index.js';

export const APPROVAL_TIMEOUT_MS = 10 * 60000;
export const APPROVAL_METHODS = new Set(['item/commandExecution/requestApproval', 'item/fileChange/requestApproval']);
export const TOOL_METHOD = 'agent/tool';      // Claude CLI의 승인 도구 요청(WO-12): 도구 이름과 입력 요약
// 명령·이유·폴더는 저장하기 전에 비밀값(Authorization 헤더, token=, URL 사용자 정보 등)을 가린 값만 쓴다.
// 가린 뒤에 자른다(경계에 걸린 비밀이 남지 않게). bounded는 명령 원문용: 가리는 범위가 값 하나로 끝난다.
const clip = (value, max, bounded = false) => (typeof value === 'string' ? maskSecrets(value, { bounded }).slice(0, max) : null);

export class ApprovalQueue {
  constructor({ now = Date.now, timeoutMs = APPROVAL_TIMEOUT_MS, event = () => {} } = {}) {
    Object.assign(this, { now, timeoutMs, event });
    this.pending = new Map();
    this.expired = [];      // 답이 없어 거절한 요청(메모리에만, 최근 20건): 사용자가 「확인함」으로 지우기 전까지 결정함에 남는다
  }
  // 요청 하나를 올린다. 반환된 answer는 'accept'(이번 한 건 허용) 또는 'decline'으로 한 번만 정해진다.
  request({ runId, deliveryId, sessionId, method, params = {} }) {
    const entry = {
      id: id(), runId, deliveryId, sessionId, kind: method === TOOL_METHOD ? 'tool' : method === 'item/fileChange/requestApproval' ? 'file' : 'command',
      ...(method === TOOL_METHOD ? { tool: clip(params.tool, 80) } : {}),
      command: clip(params.command, method === TOOL_METHOD ? 8000 : 2000, method === TOOL_METHOD),      // 도구 요청은 원문 그대로(비밀 값만 가린다)
      // 가리기가 글을 바꿨으면(비밀이 들어 있다) '항상 허용'으로 저장하지 않는다: 원문을 파일에 남기지 않기 위해서다.
      ...(method === TOOL_METHOD ? { always: params.always === true } : {}),      // '항상 허용'이 가능한 요청인가(일반 명령만)
      redacted: typeof params.command === 'string' && clip(params.command, 1e9, method === TOOL_METHOD) !== params.command,
      cwd: clip(typeof params.cwd === 'string' ? params.cwd : null, 500), reason: clip(params.reason, 1000),
      grantRoot: clip(params.grantRoot, 500), createdAt: this.now(), expiresAt: this.now() + this.timeoutMs
    };
    let settled = null;
    const answer = new Promise(resolve => {
      entry.settle = (decision, outcome) => {
        if (!this.pending.delete(entry.id)) return false;
        settled = outcome;
        clearTimeout(entry.timer);
        if (outcome === 'timeout' || outcome === 'disconnected') this.expired = [...this.expired, { id: entry.id, runId, deliveryId, kind: entry.kind, tool: entry.tool ?? null, command: entry.command, cwd: entry.cwd, at: this.now() }].slice(-20);
        this.event('approval.settled', { runId, kind: entry.kind, outcome, summary: (entry.command ?? entry.grantRoot ?? '').slice(0, 120) });
          // 감사용 요약(이미 마스킹됨)
        resolve(decision);
        return true;
      };
    });
    entry.timer = setTimeout(() => entry.settle('decline', 'timeout'), this.timeoutMs);
    entry.timer.unref();
    this.pending.set(entry.id, entry);
    this.event('approval.requested', { runId, kind: entry.kind });
    return { id: entry.id, answer, outcome: () => settled };
  }
  // 기다리던 쪽(에이전트의 승인 서버)이 답을 받기 전에 끊겼다.
  giveUp(key) { this.pending.get(key)?.settle('decline', 'disconnected'); }
  expiredList() { return [...this.expired]; }
  dismissExpired(key) {
    if (!this.expired.some(entry => entry.id === key)) throw new Fault(m('srvagents.approval.handled'), 409);
    this.expired = this.expired.filter(entry => entry.id !== key);
  }
  peek(key) {
    const entry = this.pending.get(key);
    if (!entry) return null;
    const { settle, timer, ...view } = entry;
    return view;
  }
  list() {
    return [...this.pending.values()].map(({ settle, timer, ...view }) => view);
  }
  // 사용자의 답. 이미 정해진(시간 초과·목표 중지 포함) 요청이면 409.
  answer(key, decision) {
    const entry = this.pending.get(key);
    if (!entry) throw new Fault(m('srvagents.approval.handled'), 409);
    entry.settle(decision === 'accept' ? 'accept' : 'decline', decision === 'accept' ? 'accepted' : 'declined');
  }
  declineRun(runId, outcome) {
    for (const entry of [...this.pending.values()]) if (entry.runId === runId) entry.settle('decline', outcome);
  }
  declineDelivery(deliveryId, outcome) {
    for (const entry of [...this.pending.values()]) if (entry.deliveryId === deliveryId) entry.settle('decline', outcome);
  }
  declineAll(outcome) {
    for (const entry of [...this.pending.values()]) entry.settle('decline', outcome);
  }
}
