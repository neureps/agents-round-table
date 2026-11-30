// 남은 일 확인의 방해금지 처리: JSON 질문, 형식 수정, 형식 실패 기록, 중복 후보 기록, 「남은 일 없음」 의견 일치 확인.
import { quietRunning } from '../quiet-v2.js';
import { SAME_FAILURE_LIMIT } from '../autonomy-policy.js';
import { cleanLine } from '../../core/text.js';
import { askWithFormatRetries } from './readonly-ask.js';
import { DONE_DISPUTE_LIMIT, ASK_FORMAT_RETRIES } from './constants.js';
import { recordMsg } from './labels.js';
import { m } from '../../../public/i18n/index.js';
import { IDLE } from '../../core/reason-codes.js';
import { inEnglish, projectText } from '../../core/reply-language.js';

export const quietRemainingWork = {
  // 총괄(또는 리뷰)에게 JSON 하나를 묻는다. 형식이 틀리면 형식 수정 요청을 최대 2회 보낸다. 반환: {value} | {busy: true}(세션이 바쁨: 모델 호출 없음) | {failed: true}.
  async quietAskJson(projectId, role, body, validate, { retries = ASK_FORMAT_RETRIES } = {}) {
    const project = this.store.get('projects', projectId), generation = project?.quietMode?.generation;
    const job = { controller: this.quietJobController(projectId) };
    const live = () => { const p = this.store.get('projects', projectId);return quietRunning(p) && p.quietMode.generation === generation; };
    const ctx = { projectId, generation, live, job, item: { runId: null }, evidence: [] };
    const english = inEnglish(project);
    const r = await askWithFormatRetries(text => this.quietSend(ctx, role, text), { prompt: body, retries, english, suffix: english ? 'Answer again with one JSON only.' : 'JSON 하나만으로 다시 답하세요.',
      accept: value => (value && validate(value) ? { value } : { error: english ? 'Check the JSON format and fields.' : 'JSON 형식 또는 필드를 확인하세요.' }) });
    if (r.value) return { value: r.value };
    return r.busy ? { busy: true } : { failed: true };
  },
  async quietRepairJson(projectId, badText, validate, shape) {
    const body = projectText(this.store.get('projects', projectId), `[Agent Roundtable · 형식 수정] 직전 응답을 읽을 수 없습니다. 같은 내용을 아래 JSON 형식으로만 다시 쓰세요. 읽기 전용입니다.\n직전 응답: ${cleanLine(badText, 3000)}\n형식: ${shape}`,
      `[Agent Roundtable · format fix] The previous reply could not be read. Write the same content again in the JSON format below only. Read-only.\nPrevious reply: ${cleanLine(badText, 3000)}\nFormat: ${shape}`);
    return this.quietAskJson(projectId, 'lead', body, validate, { retries: ASK_FORMAT_RETRIES - 1 });      // 이 요청 자체가 첫 형식 수정 요청이라 다시 보내는 것은 한 번까지(D7: 형식 수정 요청은 모두 2번)
  },
  // 형식을 고치지 못한 남은 일 확인: 이 단계를 건너뛰고 기록한다. 「연속」 3번이면 쉰다(성공 파싱이 카운터를 비운다).
  quietAskFormatFailed(projectId) {
    const project = this.store.get('projects', projectId);
    if (!quietRunning(project)) return null;
    const count = this.quietCounter(projectId, 'askFormat');
    this.quietRecord(this.store.get('projects', projectId), { kind: 'skipped', followUp: 'none', summary: recordMsg.askFormatFailed(count), goalTitle: m('srvquiet.word.remaining') });
    if (count >= (project.autonomyPolicy?.sameFailureLimit ?? SAME_FAILURE_LIMIT)) this.quietIdle(projectId, IDLE.sameFailure);
    return null;
  },
  quietRecordDuplicates(projectId, titles) {
    const project = this.store.get('projects', projectId);
    if (!quietRunning(project)) return;
    this.quietRecord(project, { kind: 'skipped', followUp: 'none', goalTitle: m('srvquiet.word.remaining'), summary: recordMsg.duplicatesRejected(titles) });
  },
  // 총괄이 「남은 일 없음」이라 했다: 리뷰가 동의하면 쉰다. 반대가 두 번이거나 리뷰 응답을 세 번 받지 못하면 쉰다(바쁨은 기다리기만 한다).
  async quietConsultDone(projectId, reason) {
    const project = this.store.get('projects', projectId);
    const body = projectText(project, `[Agent Roundtable · 남은 일 없음 검토]\n총괄이 더 할 일이 없다고 했습니다: ${cleanLine(reason, 600)}\n프로젝트: ${cleanLine(project.name, 120)}\n읽기 전용으로 동의하는지 판단하고 JSON 하나만 답하세요. 반대하면 구체적 남은 일을 notes에 적으세요.\n응답 JSON: {"agree":true,"notes":"의견"}`,
      `[Agent Roundtable · review of “nothing left to do”]\nThe Coordinator said there is nothing more to do: ${cleanLine(reason, 600)}\nProject: ${cleanLine(project.name, 120)}\nJudge, read-only, whether you agree and answer with one JSON only. If you disagree, write the concrete remaining work in notes.\nReply JSON: {"agree":true,"notes":"opinion"}`);
    const result = await this.quietAskJson(projectId, 'reviewer', body, v => typeof v.agree === 'boolean');
    const fresh = this.store.get('projects', projectId);
    if (!quietRunning(fresh)) return null;
    if (result.busy) return null;      // 세션이 바쁘다: 모델을 부르지 않고 다음 tick에 다시 확인한다
    const limit = fresh.autonomyPolicy?.sameFailureLimit ?? SAME_FAILURE_LIMIT;
    if (result.failed) {
      const n = this.quietCounter(projectId, 'doneFails');
      this.quietRecord(this.store.get('projects', projectId), { kind: 'retry', followUp: 'none', summary: recordMsg.doneReviewMissing(n), goalTitle: m('srvquiet.word.remaining') });
      if (n >= limit) this.quietIdle(projectId, IDLE.remainingCheckFailed);
      return null;
    }
    this.quietCounterReset(projectId, 'doneFails');
    const answer = result.value;
    if (answer.agree === true) {
      this.quietRecord(fresh, { kind: 'idle', followUp: 'none', decidedBy: 'reviewer', summary: recordMsg.doneAgreed(reason), goalTitle: m('srvquiet.word.rest') });
      this.quietIdle(projectId, IDLE.nothingLeft);
      return fresh;
    }
    const n = this.quietCounter(projectId, 'doneDisputes');
    this.quietRecord(this.store.get('projects', projectId), { kind: 'disagreement', followUp: 'confirm', decidedBy: 'reviewer', summary: recordMsg.doneDisputed(answer.notes), goalTitle: m('srvquiet.word.remaining') });
    if (n >= DONE_DISPUTE_LIMIT) this.quietIdle(projectId, IDLE.remainingCheckDisputed);
    return this.store.get('projects', projectId);
  },
};
