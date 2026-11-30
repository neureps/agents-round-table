// 목표 짧은 제목 채우기: 제목(title)이 없는 목표를 프로젝트마다 총괄에게 한 번에 묶어(읽기 전용 일회성 요청) 짧은 제목을 받아 저장한다. 원문 목표는 바꾸지 않는다.
// 실패하면 임시 제목(원문에서 걷어 낸 것)이 그대로 쓰이고, 시도는 프로젝트당 최대 3번·30분 간격이다. 총괄이 다른 일을 하고 있거나 방해금지 루프가 도는 중에는 다음 tick으로 미룬다.
import { id, check, jsonReply } from '../core/util.js';
import { cleanLine } from '../core/text.js';
import { runlessDelivery } from './delivery/pipeline.js';
import { titleRule, plainText } from './plain-report.js';
import { projectText } from '../core/reply-language.js';
import { titleKey } from './autopilot/common.js';
import { m } from '../../public/i18n/index.js';

// 제목 규칙 버전: 올리면 앞서 이 작업이 정해 둔 제목(tried에 있는 목표)을 새 규칙으로 한 번 다시 받는다(총괄이 목표를 만들 때 직접 준 제목은 건드리지 않는다).
export const TITLE_RULE_VERSION = 2;
const BATCH = 40, RETRY_MS = 30 * 60_000, MAX_ATTEMPTS = 3, EVERY_MS = 60_000;
const markerKey = projectId => `title-backfill:${projectId}`;
const BAD = [/§/, /\bprep\//i, /[#＃]\s*\d/, /\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}/i, /\.(?:m?js|py|md|json|sh|ts|ya?ml)\b/i];
// 총괄이 준 제목을 받아도 되는가: 2~40자, 금지 모양 없음.
export const acceptableTitle = title => typeof title === 'string' && (() => { const t = title.trim();return t.length >= 2 && t.length <= 40 && !BAD.some(re => re.test(t)) && plainText(t) === t; })();

// 제목이 겹치거나(같은 프로젝트 안) 너무 짧아(공백 뺀 4자 이하) 구별되지 않는 목표. 한 번 다시 물은 것(refined)은 뺀다.
export function collidingRuns(runs, refined = new Set()) {
  const titled = runs.filter(r => r.title), counts = new Map();
  for (const r of titled) { const k = titleKey(r.title);counts.set(k, (counts.get(k) || 0) + 1); }
  return titled.filter(r => !refined.has(r.id) && (counts.get(titleKey(r.title)) > 1 || r.title.replace(/\s/g, '').length <= 4));
}
export function titlePrompt(runs, { distinct = false, project = null } = {}) {
  const say = (korean, english) => projectText(project, korean, english);
  const list = runs.map((run, i) => `${i + 1}. ${distinct ? say(`(지금 제목: ${run.title}) `, `(current title: ${run.title}) `) : ''}${cleanLine(String(run.goal || '').split('\n')[0], 200)}${run.description ? ` — ${cleanLine(run.description, 120)}` : ''}`).join('\n');
  const limit = say('', ' Each title must be 2 to 40 characters.');      // 영어 제목은 저장 상한(40자)에 걸리기 쉬워 글자 수를 알려 준다
  const answer = `${say('JSON 하나만 답하세요', 'Answer with a single JSON only')}: {"titles":[{"n":1,"title":"…"}]}\n${say('목표', 'Goals')}:\n${list}`;
  if (distinct) return say(`[Agent Roundtable · 목표 제목 다시 정리]\n작업하지 말고 읽기 전용으로 답하세요. 아래 목표들은 제목이 서로 같거나 너무 짧아 구별되지 않습니다. 목표마다 다른 목표와 구별되는 제목을 만들어 주세요(무엇에 대해 무엇을 하는지 드러나게, 예: 「초안에 결정 반영」, 「초안에 앱 팀 답 반영」). 제목은 ${titleRule(project)}.\n`,
    `[Agent Roundtable · Redo goal titles]\nDo not do any work; answer read-only. The titles of the goals below are the same as each other or too short to tell apart. For each goal write a title that sets it apart from the others (showing what is done to what, for example "Apply decision to draft", "Add app team reply to draft"). A title is ${titleRule(project)}.${limit}\n`) + answer;
  return say(`[Agent Roundtable · 목표 제목 정리]\n작업하지 말고 읽기 전용으로 답하세요. 아래 목표들의 사용자용 짧은 제목을 한 줄씩 만들어 주세요. 제목은 ${titleRule(project)}. 원문이 번호·약어로 시작해도 무엇을 하는 일인지 풀어서 쓰세요.\n`,
    `[Agent Roundtable · Goal titles]\nDo not do any work; answer read-only. Write one short title for the user for each goal below. A title is ${titleRule(project)}.${limit} Even if the original text starts with a number or abbreviation, spell out what the work does.\n`) + answer;
}

export const titleBackfill = {
  async titleBackfillTick() {
    if (this.closed || this.draining || this.holdingNew || this.titleBackfilling) return;
    if (!this.titleBackfillAt) { this.titleBackfillAt = this.now();return; }      // 시작 직후 한 번은 건너뛴다(서버가 안정된 뒤 시작)
    if (this.titleBackfillAt + EVERY_MS > this.now()) return;
    this.titleBackfillAt = this.now();
    this.titleBackfilling = true;
    try {
      for (const project of this.store.peekAll('projects')) {
        const lead = project.intake?.lead?.sessionId;
        if (!lead || this.quietLoopJobs.has(project.id)) continue;
        const marker = this.store.get('meta', markerKey(project.id)) || { id: markerKey(project.id), kind: 'title-backfill', projectId: project.id, attempts: 0, tried: [], ruleVersion: TITLE_RULE_VERSION };      // 새로 만드는 기록은 현재 규칙 버전(앞선 규칙으로 받은 제목이 없다)
        if (marker.attempts >= MAX_ATTEMPTS || (marker.failedAt && this.now() - marker.failedAt < RETRY_MS)) continue;
        const tried = new Set(marker.tried), redoDone = new Set(marker.redoDone || []), redoing = marker.ruleVersion !== TITLE_RULE_VERSION;
        const mine = this.store.peekAll('runs').filter(r => r.projectId === project.id);
        const fresh = mine.filter(r => !r.title && !tried.has(r.id) && String(r.goal || '').trim());
        const redo = redoing ? mine.filter(r => r.title && tried.has(r.id) && !redoDone.has(r.id) && String(r.goal || '').trim()) : [];
        if (redoing && !fresh.length && !redo.length) {      // 새 규칙으로 다시 받을 것이 없다: 이 프로젝트는 현재 규칙 버전으로 표시한다
          this.store.put('meta', { ...marker, ruleVersion: TITLE_RULE_VERSION, redoDone: [] });continue; }
        const runs = [...fresh, ...redo].slice(-BATCH);
        const refine = runs.length ? [] : collidingRuns(this.store.peekAll('runs').filter(r => r.projectId === project.id), new Set(marker.refined || [])).slice(-BATCH);
        if (!runs.length && !refine.length) continue;
        let session;try { session = this.session(lead); } catch { continue; }
        if (!this.intakeSessionFree(session)) continue;
        if (runs.length) await this.runTitleBackfill(project, marker, runs, session);
        else await this.runTitleBackfill(project, marker, refine, session, { distinct: true });
        return;      // 한 tick에 프로젝트 하나
      }
    } finally { this.titleBackfilling = false; }
  },
  async runTitleBackfill(project, marker, runs, session, { distinct = false } = {}) {
    const body = titlePrompt(runs, { distinct, project }), controller = new AbortController();
    session = this.session(session.id);
    const delivery = runlessDelivery(this, { id: id(), projectId: project.id, sessionId: session.id, session, kind: 'title_backfill', origin: { projectId: project.id, role: 'lead', runId: null, runVersion: null }, body });
    delivery.requestedModel = session.model ?? null;
    this.store.transaction(() => { this.store.put('deliveries', delivery);this.store.event('delivery.queued', { deliveryId: delivery.id, runId: null, kind: delivery.kind }, this.now()); });
    const result = await this.oneShotSend({ delivery, session, controller, timeoutMs: 120_000, stream: m('srverrors.title.request'), bind: true, running: { runId: null, kind: 'title_backfill', projectId: project.id } });
    const ok = result?.status === 'succeeded';
    this.oneShotClose(delivery, { status: ok ? 'succeeded' : 'abandoned', result: ok ? String(result.result ?? '').slice(0, 16000) || null : null, usage: result?.usage ?? null,
      reason: ok ? null : (result?.reason || String(m('srverrors.title.failed'))), ...(!ok && !result?.reason ? { reasonMsg: m('srverrors.title.failed') } : {}), finishedAt: this.now() }, { result });
    if (ok && result?.nativeId) this.intakeBind(session.id, result.nativeId);
    const redoIds = new Set(distinct ? [] : runs.filter(r => r.title).map(r => r.id));      // 새 규칙으로 다시 받는 목표(이미 제목이 있는 것)
    let applied = 0;
    if (ok) {
      const data = jsonReply(result.result), titles = Array.isArray(data?.titles) ? data.titles : [];
      this.store.transaction(() => {
        for (const row of titles) {
          const run = runs[Number(row?.n) - 1], title = typeof row?.title === 'string' ? row.title.trim() : '';
          if (!run || !acceptableTitle(title)) continue;
          const fresh = this.store.get('runs', run.id);
          if (!fresh) continue;
          if (distinct) {      // 다시 받은 제목은 이 프로젝트의 다른 목표 제목과 달라야 한다
            const others = new Set(this.store.all('runs').filter(r => r.projectId === project.id && r.id !== fresh.id).map(r => titleKey(r.title || '')));
            if (others.has(titleKey(title))) continue;
            fresh.title = title;this.store.put('runs', fresh);applied++;
          } else if (!fresh.title || redoIds.has(fresh.id)) { fresh.title = title;this.store.put('runs', fresh);applied++; }
        }
      });
    }
    const current = this.store.get('meta', markerKey(project.id)) || marker;
    const ids = runs.map(r => r.id);
    this.store.put('meta', { ...current, attempts: ok ? current.attempts : (current.attempts || 0) + 1, ...(ok ? {} : { failedAt: this.now() }), lastAt: this.now(),
      tried: ok && !distinct ? [...new Set([...(current.tried || []), ...ids])].slice(-500) : current.tried || [],
      refined: ok && distinct ? [...new Set([...(current.refined || []), ...ids])].slice(-500) : current.refined || [],
      redoDone: ok && redoIds.size ? [...new Set([...(current.redoDone || []), ...redoIds])].slice(-500) : current.redoDone || [], lastApplied: applied });
    this.store.event('project.titles_backfilled', { projectId: project.id, asked: runs.length, applied, ok, distinct }, this.now());
    return { asked: runs.length, applied, ok };
  }
};
