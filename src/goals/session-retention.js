// 세션 수명(구조 개선 9번, 2단계): 마지막 사용 뒤 30일이 지났고 아무도 참조하지 않는 세션을 「보관 후보」로 계산해 하루에 한 번 이벤트로만 남긴다. 처리(보관 표시·삭제)는 하지 않는다(바뀐 옛 대화 세션의 보관 표시만 예외) —
// 보관 처리는 총괄과 합의한 뒤 켜고(3단계), 실제 삭제는 이 단계에 넣지 않는다.
import { sessionUsageBlockers } from '../agents/session-usage.js';

export const RETENTION_DAYS = 30, DAY_MS = 86_400_000;
const lastUseOf = (engine, session) => {
  let last = Math.max(Number(session.lastSeen) || 0, Number(session.createdAt) || 0);
  for (const d of engine.store.where('deliveries', 'sessionId', session.id)) last = Math.max(last, Number(d.finishedAt) || 0, Number(d.createdAt) || 0);
  return last;
};
// 후보 조건: 보관 표시 없음 + 쓰이는 곳이 하나도 없음(열린 목표·진행 전달·프로젝트 역할·접수 총괄·대화 묶음·하드웨어 예약 등 sessionUsageBlockers 전부) + 대화 세션으로 지금 연결돼 있지 않음 + 마지막 사용이 days일 전.
export function sessionRetentionCandidates(engine, { days = RETENTION_DAYS, now = engine.now() } = {}) {
  const chatBound = new Set(engine.store.all('projects').map(p => p.chatSession?.sessionId).filter(Boolean));
  const out = [];
  for (const session of engine.store.all('sessions')) {
    if (session.archivedAt || chatBound.has(session.id)) continue;
    const last = lastUseOf(engine, session);
    if (!last || now - last < days * DAY_MS) continue;
    if (sessionUsageBlockers(engine, session).length) continue;
    out.push({ id: session.id, role: session.role || null, provider: session.provider || null, lastUse: last, ageDays: Math.floor((now - last) / DAY_MS) });
  }
  return out;
}
export const sessionRetention = {
  // 새 세션으로 바뀐 옛 대화 전용 세션은 지우지 않고 보관 표시(archivedAt)만 해 목록에서 숨긴다. 행·전달·대화 기록은 그대로다.
  // 프로젝트에 지금 연결된 것과 아직 쓰이는 것(진행·불확실한 전달 등 sessionUsageBlockers)은 건드리지 않는다. 처음 tick, 새 대화 세션을 만든 뒤, 하루 한 번 부른다.
  archiveReplacedChatSessions() {
    const archived = [];
    for (const session of this.store.all('sessions')) {
      if (!session.chatFor || session.archivedAt) continue;
      const current = this.store.get('projects', session.chatFor)?.chatSession?.sessionId;
      if (!current || current === session.id || !this.store.get('sessions', current) || sessionUsageBlockers(this, session).length) continue;
      this.store.update('sessions', session.id, row => { row.archivedAt = this.now(); });
      archived.push({ sessionId: session.id, projectId: session.chatFor });
    }
    if (archived.length) this.store.event('session.chat_archived', { count: archived.length, sessions: archived }, this.now());
    return archived;
  },
  sessionRetentionTick() {
    if (this.closed || this.draining) return;
    if (!this.sessionRetentionAt) { this.sessionRetentionAt = this.now();return; }      // 서버를 띄운 직후 한 번은 건너뛴다
    if (this.now() - this.sessionRetentionAt < DAY_MS) return;
    this.sessionRetentionAt = this.now();
    this.archiveReplacedChatSessions();
    const candidates = sessionRetentionCandidates(this), byRole = {};
    for (const c of candidates) byRole[c.role || '-'] = (byRole[c.role || '-'] || 0) + 1;
    this.store.event('session.retention_candidates', { days: RETENTION_DAYS, total: this.store.all('sessions').length, count: candidates.length, byRole, sampleIds: candidates.slice(0, 5).map(c => c.id) }, this.now());
    return candidates;
  }
};
