// 결정 묶음의 배경·근거 파일·추천 이유를 대화 전용 총괄이 채운다(C6). 틀(번호·선택지·추천 후보)은 proactive.js가 결정적으로 만들고, 여기서는 읽기 전용으로 한 번 물어 같은 카드를 갱신한다.
// 대화 세션이 쓰이는 중이면 기다리지 않는다: 결정적 본문이 먼저 나가 있고, 다음 tick에서 다시 시도한다(3번까지, 묶음이 열려 있는 동안).
import { id } from '../../core/util.js';
import { parseJson } from '../../core/text.js';
import { maskSecrets } from '../../core/diagnostics.js';
import { requestedModel } from '../../agents/model-evidence.js';
import { buildChatContext, recordsDirOf } from './context.js';
import { chatRunOf } from './binding.js';
import { readBundleEnrichment, renderBundleText, bundleMsg } from './proactive.js';
import { inEnglish, projectText } from '../../core/reply-language.js';
import { clipKeep } from '../../core/clip-msg.js';
import { sendReadOnly, runlessBase } from '../delivery/pipeline.js';
import { m, render, isMsg } from '../../../public/i18n/index.js';

export const BUNDLE_ASK_KIND = 'chat_bundle', BUNDLE_ASK_TIMEOUT_MS = 120_000, BUNDLE_ENRICH_TRIES = 3, BUNDLE_ENRICH_MAX_AGE_MS = 30 * 60_000;

// 틀의 글(영어 프로젝트): 묶음을 쓸 때 알던 문장의 키가 그 글과 맞으면 영어로 푼다.
const englishShown = (shown, msg) => { const kept = clipKeep(shown, msg);return isMsg(kept) ? render(kept, 'en') : shown; };
export function bundleAskPrompt(context, row, project = null) {
  const english = inEnglish(project), frame = row.items.map((i, index) => {
    const keys = english ? row.partsMsg?.rows?.[index] ?? {} : null, say = (value, msg) => (english ? englishShown(value, msg) : value);
    return { n: i.n, id: i.id, title: say(i.title, keys?.title), detail: say(i.detail, keys?.detail), options: i.options.map(o => o.id), recommendation: say(i.recommendation, keys?.recommendation) };
  });
  return `${context}\n\n${projectText(project, `[결정 묶음 정리 요청]\n아래 항목은 앱이 정한 틀입니다. 번호·id·선택지·추천은 바꾸지 마세요. 항목마다 「배경」(왜 이 결정이 필요한가, 지금 상황)과 「근거 파일」(읽은 파일·기록의 경로)과 「추천 이유」만 채우세요. 기록과 파일을 읽을 수 있으면 직접 읽으세요. 배경·추천 이유는 사용자가 그대로 읽으므로 쉬운 말로 쓰세요(문서·절 번호, id, 해시, 내부 코드명, 영어 약어 금지. 근거 파일 경로는 evidence에만).\n`
    + `틀: ${JSON.stringify(frame)}\nJSON 하나만 답하세요(이 요청에서는 위 [회신 형식] 대신 이것만 씁니다): {"items":[{"n":1,"background":"…","evidence":["경로"],"why":"…"}],"summary":"전체 한 줄 요약"}`,
  `[Decision bundle write-up request]\nThe items below are a frame set by the app. Do not change the numbers, ids, options or recommendations. For each item fill in only the background (why this decision is needed and the current situation), the evidence files (paths of the files and records you read) and why it is recommended. If you can read records and files, read them yourself. The user reads the background and the reason as written, so use plain language (no document or section numbers, ids, hashes, internal code names or abbreviations. Put evidence file paths only in evidence).\n`
    + `Frame: ${JSON.stringify(frame)}\nAnswer with a single JSON only (in this request use this instead of the [Reply format] above): {"items":[{"n":1,"background":"…","evidence":["path"],"why":"…"}],"summary":"one-line summary of the whole"}`)}`;
}

export const chatBundleEnrich = {
  // 열린 묶음 중 아직 정리가 안 온 것을 하나씩 시도한다(이미 돌고 있으면 건너뜀)
  async chatBundleEnrichTick() {
    if (process.env.RT_CHAT_BUNDLE_ENRICH === '0') return;      // 스위치: 0이면 총괄이 묶음 배경을 채우지 않는다(결정적 본문만, 모델 호출 없음). 기본은 켬
    if (this.chatBundleEnriching) return;
    this.chatBundleEnriching = true;
    try {
      for (const row of this.store.peekWhere('meta', 'kind', 'chat-bundle')) {      // 공유 행: 읽기만 한다(고칠 때는 새 객체를 만들고 enrichBundle은 최신 복사를 읽는다)
        if (row.enrich !== 'pending' || row.status !== 'open' || this.now() - row.at > BUNDLE_ENRICH_MAX_AGE_MS) { if (row.enrich === 'pending' && row.status !== 'open') this.store.put('meta', { ...row, enrich: 'none' });continue; }
        await this.enrichBundle(row.id);
      }
    } finally { this.chatBundleEnriching = false; }
  },
  async enrichBundle(rowId) {
    const row = this.store.get('meta', rowId);
    if (!row || row.enrich !== 'pending') return 'skipped';
    const project = this.store.get('projects', row.projectId);
    if (!project || this.closed || this.draining) return 'skipped';
    let session = null;
    try { await this.ensureChatSession(project.id); session = this.store.get('sessions', this.chatSessionIdFor(this.store.get('projects', project.id))); } catch { return 'skipped'; }
    if (!session || !['prepared', 'idle', 'working'].includes(session.state)) return 'skipped';
    const free = !this.running.has(session.id) && !this.intakeLeadClaims?.has(session.id) && !this.chatSessionPreparing(session.id)
      && !this.store.where('deliveries', 'sessionId', session.id).some(d => ['claimed', 'running', 'uncertain', 'waiting_for_binding', 'queued'].includes(d.status));
    if (!free) return 'busy';      // 기다리지 않는다: 결정적 본문이 이미 나가 있고 다음 tick에 다시 본다
    const activeRun = chatRunOf(this.store.where('runs', 'projectId', project.id));
    const body = bundleAskPrompt(buildChatContext(this, { project, run: activeRun, message: '', recordsDir: recordsDirOf(this, project.id), withFormat: false }).text, row, project);
    const delivery = { ...runlessBase(this, { id: id(), projectId: project.id, sessionId: session.id, session, kind: BUNDLE_ASK_KIND }), targetRole: 'coordinator', startedAt: this.now(), body, requestedModel: requestedModel(session), bundleId: row.id };
    const controller = new AbortController(), job = { controller, promise: null, runId: null, sessionId: session.id, deliveryId: delivery.id, kind: BUNDLE_ASK_KIND, projectId: project.id };
    this.running.set(session.id, job);      // 사용자 대화가 같은 에이전트를 쓰지 못하게 먼저 잡는다
    this.store.put('deliveries', delivery);
    let outcome, denied = null;
    try {
      const scope = this.chatReadScope(project, session);
      const sent = sendReadOnly(this, session, delivery, { signal: controller.signal, timeoutMs: BUNDLE_ASK_TIMEOUT_MS, readDirs: scope.readRoots,
        onEvent: event => { if (event.kind === 'stream') denied ||= this.chatStreamCheck(delivery, controller, event.entry); } });
      job.promise = sent.catch(() => {});outcome = await sent;
      if (outcome?.nativeId && this.running.get(session.id) === job) this.intakeBind(session.id, outcome.nativeId);      // 다음 호출이 같은 공급자 세션을 이어 쓰게 한다(Claude는 같은 session-id를 두 번 새로 쓸 수 없다)
    } catch (error) { outcome = { status: 'not_sent', reason: error.message, ...(error.msg ? { reasonMsg: error.msg } : {}) }; }
    finally { if (this.running.get(session.id) === job) this.running.delete(session.id); }
    const status = !denied && outcome?.status === 'succeeded' ? 'succeeded' : 'abandoned';
    this.oneShotClose(delivery, { status, result: status === 'succeeded' ? maskSecrets(String(outcome.result ?? '')).slice(0, 16000) || null : null, reason: status === 'succeeded' ? null : (outcome?.reason || '결정 묶음 정리를 받지 못했습니다.'), ...(status === 'succeeded' ? {} : outcome?.reason ? (outcome.reasonMsg ? { reasonMsg: outcome.reasonMsg } : {}) : { reasonMsg: m('srvcards.bundle.noEnrich') }),
      usage: outcome?.usage ?? null, finishedAt: this.now(), ...(status === 'succeeded' || !outcome?.diagnostic ? {} : { diagnostic: String(outcome.diagnostic).slice(0, 1000) }) }, { result: outcome, drain: false });
    const enriched = status === 'succeeded' ? readBundleEnrichment(parseJson(outcome.result), row.items) : null;
    const fresh = this.store.get('meta', row.id);
    if (!fresh) return 'skipped';
    if (enriched) this.store.put('meta', { ...fresh, enriched, enrich: 'done', text: renderBundleText(fresh.parts, fresh.items, enriched), ...(fresh.partsMsg ? { textMsg: bundleMsg(fresh.parts, fresh.items, enriched, fresh.partsMsg) } : {}) });
    else { const tries = (fresh.enrichTries ?? 0) + 1;this.store.put('meta', { ...fresh, enrichTries: tries, enrich: tries >= BUNDLE_ENRICH_TRIES ? 'failed' : 'pending' }); }
    this.drainProjectChatQueue();
    return enriched ? 'done' : 'failed';
  }
};
