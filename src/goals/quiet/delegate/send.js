// 대신 결정 요청의 전송: 읽기 전용 전달 하나(quietSend), 형식 재요청을 겸한 질문(quietAsk), 리뷰 세션 확보(quietReviewerId).
import { id } from '../../../core/util.js';
import { AUTH_UNCONFIRMED } from '../../../agents/auth.js';
import { LOOP_FORMAT_RETRIES, LOOP_ASK_TIMEOUT_MS } from '../constants.js';
import { requestedModel } from '../../../agents/model-evidence.js';
import { quietDispatchGate } from '../send-gate.js';
import { askWithFormatRetries } from '../readonly-ask.js';
import { LEAD_KIND, REVIEW_KIND } from './protocol.js';
import { runlessDelivery, reviveIfRestarted, toolDenied, DENIED_RETRY_NOTE, DENIED_RETRY_NOTE_EN } from '../../delivery/pipeline.js';
import { m } from '../../../../public/i18n/index.js';
import { msgFields } from '../labels.js';
import { seatName, inEnglish } from '../../../core/reply-language.js';
const englishCtx = (engine, ctx) => inEnglish(engine.store.get('projects', ctx.projectId));

export const quietDelegateSend = {
  async quietAsk(ctx, role, prompt, validate) {
    const first = await this.quietAskOnce(ctx, role, prompt, validate);
    if (first.fail !== 'not_sent' || !toolDenied(first)) return first;
    // 읽기 전용 질문 중 도구 하나가 거절돼 전달이 통째로 끝난 경우: 파이프라인의 재시도 정책(한 조건·한 안내문)대로 한 번 다시 보낸다.
    const again = await this.quietAskOnce(ctx, role, `${prompt}${englishCtx(this, ctx) ? DENIED_RETRY_NOTE_EN : DENIED_RETRY_NOTE}`, validate);
    return again.fail === 'not_sent' && toolDenied(again) ? { ...again, fail: 'tool_denied' } : again;
  },
  async quietAskOnce(ctx, role, prompt, validate) {
    const english = englishCtx(this, ctx);
    const r = await askWithFormatRetries(body => this.quietSend(ctx, role, body), { prompt, retries: LOOP_FORMAT_RETRIES, english, suffix: english ? 'Answer the same question again with one JSON only.' : '같은 질문에 JSON 하나만으로 다시 답하세요.',
      accept: value => { const checked = validate(value);return checked.value ? checked : { error: checked.error || (english ? 'The reply could not be read.' : '응답을 읽을 수 없습니다.') }; } });
    if (r.value || r.aborted) return r.aborted ? { aborted: true } : { value: r.value };
    if (r.busy) return { fail: 'busy' };
    if (r.notSucceeded && String(r.sent?.reason || '').includes(AUTH_UNCONFIRMED)) return { fail: 'busy', transient: 'auth', reason: r.sent.reason };      // 로그인 확인 시간 초과: 사용자에게 넘기지 않고 다음 tick에 이 단계부터 다시 시도한다
    if (r.notSucceeded) return { fail: r.sent.uncertain ? 'uncertain' : 'not_sent', reason: r.sent.reason, denials: r.sent.denials, providerFailed: r.sent.providerFailed };
    return { fail: 'format', reason: r.note };
  },
  // 읽기 전용 전달 하나(autopilot의 남은 일 확인과 같은 방식). 모든 전달에 quietGeneration을 찍는다.
  async quietSend(ctx, role, body) {
    const { projectId, generation, live, job, item, evidence } = ctx;
    if (!live()) return { aborted: true };
    const project = this.store.get('projects', projectId);
    const sessionId = ctx.sessionId ?? (role === 'lead' ? (project.roles?.leadSessionId || project.intake?.lead?.sessionId) : await this.quietReviewerId(project));
    const session = sessionId && this.store.get('sessions', sessionId) && reviveIfRestarted(this, this.store.get('sessions', sessionId));      // 결함 54
    if (!session || !this.intakeSessionFree(session, { allowedRunId: item.runId || null, ignoreRunning: ctx.ignoreRunning === true })) return { status: 'busy' };      // 형식 수정은 그 회신을 평가하는 같은 작업 안에서 보내므로 그 작업의 running 표시는 무시한다
    const delivery = runlessDelivery(this, { id: id(), projectId, sessionId, session, kind: ctx.kind ?? (role === 'lead' ? LEAD_KIND : REVIEW_KIND),
      origin: { projectId, role: ctx.originRole ?? (role === 'lead' ? 'lead' : 'reviewer'), runId: null, runVersion: null }, body,
      extra: { quietGeneration: generation, quietItemId: ctx.itemKey ?? item.id ?? null, quietItem: ctx.view ?? null, requestedModel: requestedModel(session) } });
    this.store.transaction(() => { this.store.put('deliveries', delivery);this.store.event('delivery.queued', { deliveryId: delivery.id, runId: null, kind: delivery.kind }, this.now()); });
    evidence.push(delivery.id);
    const result = await this.oneShotSend({ delivery, session, controller: job.controller, timeoutMs: LOOP_ASK_TIMEOUT_MS, bind: true, restoreRunning: ctx.ignoreRunning === true,
      stream: role === 'lead' ? m('srvcards.stream.delegateLead') : m('srvcards.stream.delegateReview'),
      running: { runId: ctx.ignoreRunning === true ? (item.runId ?? null) : null, kind: delivery.kind, projectId },
      options: { beforeDispatch: quietDispatchGate(this, { projectId, generation, signal: job.controller.signal, fallback: m('srvquiet.send.delegate') }) } });
    const stillLive = live() && !job.controller.signal.aborted;
    if (stillLive && result?.nativeId) this.intakeBind(sessionId, result.nativeId);
    const ok = stillLive && result?.status === 'succeeded';
    const status = ok ? 'succeeded' : 'abandoned';      // 실행 중으로 남기지 않는다(runless uncertain은 세션을 영원히 busy로 만든다). 불확실이었다면 quietUncertainOpen을 달아 가드가 대화 기록으로 회신을 확인하게 한다(D3)
    const uncertainOpen = !ok && stillLive && result?.status === 'uncertain';
    const record = this.oneShotClose(delivery, { status, result: ok ? String(result.result ?? '').slice(0, 16000) || null : null, usage: result?.usage ?? null,
      ...(ok ? { reason: null } : result?.reason ? { reason: result.reason, ...(result.reasonMsg ? { reasonMsg: result.reasonMsg } : {}) } : msgFields('reason', m(stillLive ? 'srvquiet.send.delegateFailed' : 'srvquiet.send.quietChanged'))), finishedAt: this.now(), ...(uncertainOpen ? { quietUncertainOpen: true } : {}) }, { result });
    if (!stillLive) return { aborted: true };
    return { status, text: record.result, reason: record.reason, uncertain: !ok && result?.status === 'uncertain', denials: result?.denials, providerFailed: result?.providerFailed };
  },
  // 리뷰 세션: 역할 설정만 있고 세션이 아직 없으면(첫 목표 전) 설정대로 읽기 전용 세션을 만들어 연결한다. 첫 목표를 시작할 때 같은 세션을 쓴다.
  async quietReviewerId(project) {
    const boundOf = p => { const bound = p?.roles?.reviewerSessionId;return bound && this.store.get('sessions', bound) ? bound : null; };
    if (boundOf(project)) return boundOf(project);
    const config = project.roles?.reviewer;
    if (!config?.provider || project.roles?.preset !== 'lead') return null;
    const made = await this.createSession({ provider: config.provider, model: config.model ?? undefined, effort: config.effort ?? undefined, cwd: project.intake.folder, mode: 'read-only',
      role: 'reviewer', name: `${project.name} ${seatName(project, 'review')}`, language: project.language });
    const fresh = this.store.get('projects', project.id), winner = boundOf(fresh);      // 만드는 사이 다른 경로가 연결했으면 그것을 쓰고 새 세션은 버린다
    if (winner) { try { const extra = this.store.get('sessions', made.id);this.deleteSession(made.id, { confirm: true, instance: extra.instance, name: extra.name }, { by: 'quiet' }); } catch { /* 버리지 못해도 연결되지 않으므로 무해하다 */ }return winner; }
    const session = this.store.get('sessions', made.id);
    if (session && !session.createdFor) { session.createdFor = project.id;this.store.put('sessions', session); }
    fresh.roles.replaced = [...(fresh.roles.replaced || []), { role: 'reviewerSessionId', from: fresh.roles.reviewerSessionId ?? null, to: made.id, at: this.now() }].slice(-20);
    fresh.roles.reviewerSessionId = made.id;
    this.store.put('projects', fresh);
    return made.id;
  },
};
