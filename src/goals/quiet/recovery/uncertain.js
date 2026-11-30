// 1) 불확실한 전달: 대화 기록 조회 → 회신 수집 / 흔적 없음이면 새 ID로 1회 재전송 / 판단 불가면 현재 작업 폴더 상태와 함께 「현재 상태에서 이어가기」. 같은 ID로는 다시 보내지 않는다.
import { inEnglish, projectText } from '../../../core/reply-language.js';
import { runTitle } from '../../plain-report.js';
import { cleanLine } from '../../../core/text.js';
import { MAX_UNCERTAIN_PER_RUN } from '../constants.js';
import { scopeRunCounts } from '../../quiet-classify.js';
import { m } from '../../../../public/i18n/index.js';
import { msgFields, errorPart } from '../labels.js';

const LOOP_KINDS = new Set(['quiet_lead', 'quiet_review', 'autopilot_next']);
export const projectOfDelivery = (engine, d) => d.projectId || (d.runId ? engine.store.get('runs', d.runId)?.projectId : null) || null;

export const quietRecoveryUncertain = {
  quietUncertainTick(project) {
    for (const d of [...this.store.where('deliveries', 'status', 'uncertain'), ...this.store.where('deliveries', 'quietUncertainOpen', [1]).filter(d => d.projectId === project.id && d.quietUncertainOpen === true)]) {
      if (d.quietResolved || this.running.has(d.sessionId) || projectOfDelivery(this, d) !== project.id) continue;
      if (d.runId ? false : !LOOP_KINDS.has(d.kind)) continue;      // 접수·남은 일 외 목표 밖 전달은 건드리지 않는다
      this.guardJob(`uncertain:${d.id}`, () => this.quietResolveUncertain(project.id, d.id, project.quietMode.generation));
    }
  },
  async quietResolveUncertain(projectId, deliveryId, generation) {
    const live = () => this.quietLive(projectId, generation);
    let d = this.store.get('deliveries', deliveryId);
    const open = x => x && (x.status === 'uncertain' || x.quietUncertainOpen === true);      // quietUncertainOpen: 닫았지만 회신을 아직 확인하지 못한 루프 전달(D3)
    if (!open(d) || d.quietResolved || !live()) return;
    const session = this.store.get('sessions', d.sessionId), run = d.runId ? this.store.get('runs', d.runId) : null;
    const project = () => this.store.get('projects', projectId), title = cleanLine(runTitle(run), 200);
    const record = (kind, summary, extra = {}) => this.quietRecord(project(), { kind, followUp: 'none', runId: run?.id, goalTitle: title, summary, evidence: [deliveryId], ...extra });
    const mark = step => { const cur = this.store.get('deliveries', deliveryId);if (cur) { cur.quietResolved = { step, at: this.now() };delete cur.quietUncertainOpen;this.store.put('deliveries', cur); } };
    if (run && (run.quietCountsGen === generation ? (run.quietUncertain || 0) : 0) >= MAX_UNCERTAIN_PER_RUN) {
      try { this.reconcile(deliveryId, 'abandon', projectText(project(), '방해금지: 불확실한 전달이 반복돼 이 목표를 건너뜁니다.', 'Quiet Mode: requests with an unknown result kept repeating, so this goal is skipped.')); } catch { /* 닫지 못해도 목표는 건너뛴다 */ }
      mark('limit');
      await this.quietReleaseSession(d.sessionId);
      return this.quietSkipRun(project(), run, m('srvquiet.uncertain.skip', MAX_UNCERTAIN_PER_RUN));
    }
    const trace = session ? await this.adapters.deliveryTrace(session, d).catch(() => ({ state: 'unknown' })) : { state: 'unknown' };
    if (!live()) return;
    d = this.store.get('deliveries', deliveryId);
    if (!open(d) || this.running.has(d.sessionId)) return;
    // 회신 ①
    if (trace.state === 'replied' && trace.reply?.result) {
      if (run) {
        try {
          await this.recoverReply(deliveryId);
          mark('replied');
          this.bumpUncertain(run.id);
          record('recovery', m('srvquiet.uncertain.replyFound'));
          this.quietResumeRun(projectId, run.id);
          return;
        } catch { /* 일반 복구 경로가 받지 않았다: 판단 불가로 본다 */ }
      } else {
        const cur = this.store.get('deliveries', deliveryId);
        Object.assign(cur, { status: 'succeeded', result: String(trace.reply.result).slice(0, 16000), finishedAt: this.now(), reason: null });
        this.store.put('deliveries', cur);
        mark('replied');
        this.quietLoopRelease(d);
        return record('recovery', m('srvquiet.uncertain.requestReplyFound'));
      }
    }
    if (!live()) return;
    // 목표 밖 전달(루프·남은 일): 흔적이 없거나 판단 불가면 새 전달 ID로 한 번 다시 보낸다(루프가 다음 tick에 새 요청을 만든다).
    if (!run) {
      const cur = this.store.get('deliveries', deliveryId);
      Object.assign(cur, { status: 'abandoned', ...msgFields('reason', m('srvquiet.uncertain.abandonedRetry')), finishedAt: this.now() });
      this.store.put('deliveries', cur);
      mark(trace.state === 'absent' ? 'resent' : 'continued');
      await this.quietReleaseSession(d.sessionId);
      const ap = project()?.autopilot;
      if (d.kind === 'autopilot_next' && ap?.asking) { const p = project();p.autopilot.asking = false;this.store.put('projects', p); }
      this.quietLoopRelease(d);
      return record('retry', m(trace.state === 'absent' ? 'srvquiet.uncertain.resentAbsent' : 'srvquiet.uncertain.resentUnknown'));
    }
    // 목표 전달 ②③
    const brief = trace.state === 'absent' ? null : await this.quietWorkspaceBrief(run);
    if (!live()) return;
    try {
      this.reconcile(deliveryId, 'abandon', trace.state === 'absent' ? projectText(project(), '방해금지: 요청 흔적이 없어 새 전달 ID로 다시 보냅니다.', 'Quiet Mode: there is no trace of the request, so it is sent again as a new request.') : projectText(project(), '방해금지: 결과를 판단할 수 없어 현재 상태에서 이어 갑니다.', 'Quiet Mode: the result cannot be determined, so work continues from the current state.'));
    } catch (error) {
      return record('recovery', m('srvquiet.uncertain.closeFailed', errorPart(error, 120)));
    }
    mark(trace.state === 'absent' ? 'resent' : 'continued');
    this.bumpUncertain(run.id);
    await this.quietReleaseSession(d.sessionId);
    if (brief) {
      const cur = this.store.get('runs', run.id), target = this.workSession(cur);
      cur.handoff = { ...(cur.handoff || {}), brief: inEnglish(project()) ? `[Quiet Mode · continue from the current state]\nThe result of the previous request cannot be confirmed (the same request was not sent again). Look at the current state of the work folder below and continue.\n${brief}` : `[방해금지 · 현재 상태에서 이어가기]\n직전 전달의 결과를 확인할 수 없습니다(같은 요청을 다시 보내지 않았습니다). 아래 작업 폴더의 현재 상태를 보고 이어서 진행하세요.\n${brief}`, pendingFor: [...new Set([...(cur.handoff?.pendingFor || []), target])] };
      this.store.put('runs', cur);
    }
    record(trace.state === 'absent' ? 'retry' : 'recovery', m(trace.state === 'absent' ? 'srvquiet.uncertain.resentAbsent' : 'srvquiet.uncertain.continued'));
    this.quietResumeRun(projectId, run.id);
  },
  // 불확실 전달을 닫은 뒤 그 세션이 「알 수 없음」으로 남으면 재개가 영원히 막힌다. 실행 중인 일이 없음을 확인했으니(running 없음) 다시 연결을 확인하고, 안 되면 idle로 되돌린다.
  async quietReleaseSession(sessionId) {
    const session = sessionId && this.store.get('sessions', sessionId);
    if (!session || session.state !== 'unknown' || this.running.has(sessionId)) return;
    if (this.store.where('deliveries', 'sessionId', sessionId).some(x => x.status === 'uncertain')) return;
    try { await this.reconnect(sessionId, { by: 'quiet' }); } catch { /* 모델을 부르지 않는 확인이 안 되면 아래에서 idle로 되돌린다 */ }
    const cur = this.store.get('sessions', sessionId);
    if (cur && cur.state === 'unknown' && !this.running.has(sessionId)) { cur.state = 'idle';this.store.put('sessions', cur); }
  },
  bumpUncertain(runId) { const r = this.store.get('runs', runId), p = r?.projectId && this.store.get('projects', r.projectId);if (r) { if (p?.quietMode) scopeRunCounts(r, p.quietMode.generation);r.quietUncertain = (r.quietUncertain || 0) + 1;this.store.put('runs', r); } },
  // 풀린 루프 전달의 항목은 이번 방해금지 기간에 한 번 더 집을 수 있다.
  quietLoopRelease(d) {
    if (!d.quietItemId || !d.projectId) return;
    const project = this.store.get('projects', d.projectId);
    if (!project?.quietLoopHandled || project.quietLoopHandled.generation !== project.quietMode?.generation) return;
    if (this.quietCounterGet(project, `loopRetry:${d.quietItemId}`) >= 1) return;
    this.quietCounter(project.id, `loopRetry:${d.quietItemId}`);
    const fresh = this.store.get('projects', d.projectId);
    delete fresh.quietLoopHandled.keys[d.quietItemId];
    this.store.put('projects', fresh);
  },
};
