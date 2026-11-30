// 목표 결과·리뷰·결정 안내 회신의 형식 오류를 고쳐 받는 일반 경로 공통 도우미(Q2-6 G).
import { runTitle } from '../plain-report.js';
import { id, report } from '../../core/util.js';
import { quietRunning } from '../quiet-v2.js';
import { cleanLine } from '../../core/text.js';
import { RESULT_FORMAT_REPAIRS } from './constants.js';
import { recordMsg } from './labels.js';
import { m } from '../../../public/i18n/index.js';
import { inEnglish } from '../../core/reply-language.js';

export const quietFormatGate = {
  // 요구한 JSON 모양인가: 결정 안내는 decision 객체, 작업·리뷰는 해당 조건(actor·reviewer)이 있으면 criteria 목록. 펜스 벗기기·재파싱은 report()가 이미 한다.
  quietReplyShapeOk(run, kind, text) {
    const parsed = report(String(text ?? ''), { allowEvidenceFences: kind !== 'decision' });
    if (kind === 'decision') {
      const d = parsed.decision;
      return Boolean(d) && ['ask_user', 'approve', 'revise'].includes(d.action) && ['summary', 'reason', 'recommendation', 'nextAction'].every(k => typeof d[k] === 'string' && d[k].trim())
        && Array.isArray(d.options) && d.options.length > 0;
    }
    const need = kind === 'review' ? 'reviewer' : 'actor';
    return !(run.criteria || []).some(c => c.type === need) || parsed.criteria.length > 0;
  },
  async quietFormatGate(run, delivery, signal = null) {
    const project = run?.projectId && this.store.get('projects', run.projectId);
    if (!quietRunning(project) || delivery.quietFormat || this.quietReplyShapeOk(run, delivery.kind, delivery.quietRepairedResult ?? delivery.result)) return;
    const generation = project.quietMode.generation, job = { controller: this.quietJobController(project.id) };
    if (signal) { if (signal.aborted) job.controller.abort();else signal.addEventListener('abort', () => job.controller.abort(), { once: true }); }      // 평가 작업을 취소하면 형식 수정 요청도 취소된다
    const live = () => { const p = this.store.get('projects', project.id);return quietRunning(p) && p.quietMode.generation === generation; };
    const shape = delivery.kind === 'decision' ? '{"criteria":[],"decision":{"action":"ask_user|approve|revise","summary":"","reason":"","options":[{"label":"","impact":""}],"recommendation":"","nextAction":""}}'
      : inEnglish(project) ? '{"criteria":[{"id":"criterion ID","passed":true,"reason":"evidence"}],"summary":"result","blocked":false}'
      : '{"criteria":[{"id":"조건 ID","passed":true,"reason":"근거"}],"summary":"결과","blocked":false}';
    const ctx = { projectId: project.id, generation, live, job, item: { runId: run.id }, evidence: [], sessionId: delivery.sessionId, kind: 'quiet_format', originRole: 'lead', ignoreRunning: true };
    const update = patch => { const cur = this.store.get('deliveries', delivery.id);if (cur) { Object.assign(cur, patch);this.store.put('deliveries', cur); } };
    let note = '', busy = false;
    for (let attempt = 0; attempt < RESULT_FORMAT_REPAIRS; attempt++) {
      const body = inEnglish(project) ? `[Agent Roundtable · format fix] The previous reply is not in the required JSON format. Do no new work, runs or file edits (read-only); write the same content again as one JSON in the format below only.\nRequired format: ${shape}\n${note ? `Problem with the previous attempt: ${note}\n` : ''}Previous reply: ${cleanLine(delivery.result, 4000)}` : `[Agent Roundtable · 형식 수정] 직전 응답이 요구한 JSON 형식이 아닙니다. 새 작업·실행·파일 수정은 하지 말고(읽기 전용) 같은 내용을 아래 형식의 JSON 하나로만 다시 쓰세요.\n요구 형식: ${shape}\n${note ? `직전 시도의 문제: ${note}\n` : ''}직전 응답: ${cleanLine(delivery.result, 4000)}`;
      const sent = await this.quietSend(ctx, 'lead', body);
      if (sent.aborted) return;
      if (sent.status === 'busy') { busy = true;break; }
      if (sent.status === 'succeeded' && this.quietReplyShapeOk(run, delivery.kind, sent.text)) {
        update({ quietRepairedResult: String(sent.text).slice(0, 16000), quietFormat: { repaired: true, attempts: attempt + 1 } });
        this.quietRecord(this.store.get('projects', project.id), { kind: 'recovery', followUp: 'none', runId: run.id, goalTitle: cleanLine(runTitle(run), 200), summary: recordMsg.formatRepaired(delivery.kind, attempt), evidence: [delivery.id] });
        return;
      }
      note = inEnglish(project) ? 'The required JSON fields are missing.' : '요구한 JSON 필드가 없습니다.';
    }
    if (busy) return;      // 세션이 바쁘다: 모델을 다시 부르지 않고 이번 평가는 원문 그대로 진행한다(세지 않음)
    update({ quietFormat: { repaired: false } });
    this.quietRecord(this.store.get('projects', project.id), { kind: 'skipped', followUp: 'none', runId: run.id, goalTitle: cleanLine(runTitle(run), 200), summary: recordMsg.formatGaveUp(delivery.kind), evidence: [delivery.id] });
    this.quietNoteFailure(run.id, 'format', m('srvquiet.fail.format', delivery.kind));
  },
};
