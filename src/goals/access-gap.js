// 결함 68: 막혀 사용자 결정을 기다리는 목표에, 계획에 적혀 있었지만 아직 허용되지 않은 접근(needsGap)이 남아 있으면 「필요한 접근」 카드를 올린다.
// Claude의 도구 거절 이벤트에 기대지 않으므로 공급자와 무관하다(Codex는 거절을 앱에 알리지 않는다). 방해금지가 꺼진 프로젝트용이다(켜진 프로젝트는 건너뜀 기록이 같은 카드를 만든다).
// 카드는 방해금지 결정 기록(access_denied · 다시 진행할 것)과 같은 모양이라 「허용하고 다시 시작」·「거절」이 기존 처리를 그대로 쓴다.
import { m, setMsg, isMsg, render } from '../../public/i18n/index.js';
import { inEnglish } from '../core/reply-language.js';
import { clipKeep } from '../core/clip-msg.js';
import { skipDropped } from './hard-stop-pass.js';
import { id } from '../core/util.js';
import { cleanLine } from '../core/text.js';
import { executionEnded } from './states.js';
import { transition } from './run-state.js';
import { quietEnabled, runTimeReached } from './quiet-v2.js';
import { normalizeNeeds, needsGap, needText, needTextMsg } from './quiet/needs.js';

const BLOCKED_STATUSES = new Set(['awaiting_user', 'blocked']);
// 실행 결과가 막혔다고 말하는가: 작업 폴더 밖·권한·네트워크처럼 접근 때문에 못 했다는 표현(없으면 정상 결과를 확인하는 것이라 카드를 만들지 않는다).
const BLOCK_WORDS = /폴더 밖|권한|허용되지|허용이 필요|막혀|막힘|막혔|못 함|못했|하지 못|할 수 없|샌드박스|sandbox|read-only|읽기 전용|denied|permission|not permitted|blocked|네트워크|network|push/i;
// 영어 프로젝트의 보고가 같은 뜻을 영어로 적는 표현(폴더 밖·허용되지 않음·못 함).
const BLOCK_WORDS_EN = /outside (?:of )?the (?:work |read |write )?folder|not allowed|not authori[sz]ed|(?:needs?|requires?) (?:access|approval)|access (?:is )?(?:needed|required)|\bcannot\b|\bcan(?:'|’)t\b|could not|couldn(?:'|’)t|unable to|failed to|was not able to/i;
const saysBlocked = (project, text) => BLOCK_WORDS.test(text) || inEnglish(project) && BLOCK_WORDS_EN.test(text);

// 목표(run) 객체를 제자리에서 고친다: 막힘 보고를 비우고 무진척을 0으로, 시간 상한이 지났으면 지금까지 쓴 시간 + 60분(최대 24시간)으로 올린다. 바뀌었으면 true.
export function releaseStaleBlock(engine, run) {
  let changed = false;
  if (run.blockedOutcome) { run.blockedOutcome = null; changed = true; }
  if (run.noProgress) { run.noProgress = 0; changed = true; }
  const before = run.limits?.durationMs;
  if (run.startedAt != null && Number.isFinite(before) && runTimeReached(engine, run)) {
    run.limits = { ...run.limits, durationMs: Math.min(1440 * 60000, Math.max(before, engine.elapsed(run)) + 60 * 60000) };
    changed = true;
  }
  if (changed) engine.store.event('run.explicit_resume', { runId: run.id, version: run.version, before, after: run.limits?.durationMs }, engine.now());
  return changed;
}

export const accessGap = {
  // 한 목표가 막힌 채 사용자를 기다리면서 계획의 접근이 남았는가: 남은 접근(needs) 목록 또는 null.
  accessGapOf(project, run) {
    if (!BLOCKED_STATUSES.has(run.status)) return null;
    const choice = (project.intake?.goalChoices || []).find(c => c.runId === run.id);
    if (!choice) return null;
    const gap = needsGap(project, project.intake?.firstGoals?.[choice.index]?.needs);
    if (!gap.length) return null;
    if (run.status !== 'blocked') {
      const last = run.lastDeliveryId ? this.store.peek('deliveries', run.lastDeliveryId) : null;
      if (!saysBlocked(project, String(last?.result ?? '').slice(0, 20000))) return null;
    }
    return gap;
  },
  // 허용해서 다시 시작한 뒤 같은 목표가 또 막혔는데 계획에 남은 접근이 없다: 계획이 접근을 잘못 적었을 수 있다(읽기로 적은 쓰기 폴더 등). 총괄에게 다시 묻게 하는 카드의 근거.
  accessRecheckOf(project, run) {
    if (!BLOCKED_STATUSES.has(run.status)) return false;
    const rows = this.store.peekWhere('meta', 'projectId', project.id).filter(r => r.accessGap && r.runId === run.id && !r.recheck);
    if (!rows.some(r => r.resolution?.action === 'needs_added')) return false;
    const last = run.lastDeliveryId ? this.store.peek('deliveries', run.lastDeliveryId) : null;
    return run.status === 'blocked' || saysBlocked(project, String(last?.result ?? '').slice(0, 20000));
  },
  // 결함 91: 반드시 멈춤·건너뜀으로 서 있던 목표와 같은 제목의 새 목표가 시작됐으면 옛 것은 대체됐다 — 닫고, 그 목표의 「다시 진행할 것」 기록도 닫는다.
  // 제목은 글자 그대로 같아야 한다(「1단계」「2단계」처럼 숫자만 다른 목표는 다른 일이다). 방해금지가 켜진 프로젝트는 총괄·기록의 흐름에 맡긴다.
  closeReplacedStoppedRuns() {
    const title = run => String(run.goal || '').split('\n')[0].replace(/\s+/g, ' ').trim();
    for (const old of this.store.peekWhere('runs', 'status', ['stopped_hard', 'skipped'])) {      // 읽기만: 공유 행(한가한 tick에서 다시 해석하지 않음)
      if (!old.projectId || !title(old) || quietEnabled(this.store.peek('projects', old.projectId))) continue;
      const next = this.store.peekWhere('runs', 'projectId', old.projectId).find(r => r.id !== old.id && r.startedAt != null && (r.createdAt || 0) > (old.createdAt || 0)
        && !['stopped_hard', 'skipped', 'cancelled'].includes(r.status) && title(r) === title(old));
      if (!next) continue;
      this.store.transaction(() => {
        const run = this.store.get('runs', old.id), at = this.now();
        transition(run, 'cancelled');run.supersededBy = next.id;setMsg(run, 'reason', m('srvgoals.gap.replaced', `${next.seq ? `${next.seq}. ` : ''}${cleanLine(title(next), 80)}`));
        this.store.put('runs', run);
        const project = this.store.get('projects', run.projectId);
        for (const row of this.store.where('meta', 'projectId', run.projectId).filter(r => r.kind === 'quiet-decision' && r.followUp === 'resume' && !r.resolvedAt && r.runId === run.id)) {
          const before = { ...row };row.resolvedAt = at;row.resolution = { action: 'goal_replaced', at, runId: next.id };
          this.store.put('meta', row);this.adjustQuietCounts(project, before, row);
        }
        this.store.put('projects', project);
        this.store.event('run.superseded', { runId: run.id, by: next.id, projectId: run.projectId }, at);
      });
    }
  },
  // 결함 84: 접근 부족·건너뜀으로 남긴 「다시 진행할 것」은 그 목표가 완료되면 할 일이 없다(끝난 프로젝트에 개수만 남아 사용자가 헷갈린다) — 닫고 개수를 맞춘다.
  // 반드시 멈춤 기록은 닫지 않는다(실행된 위험한 일을 알리는 기록일 수 있다). 지운 목표·중지한 목표의 기록은 새 목표 후보로 이어 갈 수 있어 그대로 둔다.
  closeFinishedResumeRecords() {
    // 결함 111: 예전에 「빼기」를 해 놓고 멈춤 상태로 남은 목표를 건너뜀으로 닫는다.
    for (const old of this.store.peekWhere('runs', 'status', ['stopped_hard'])) {
      if (old.hardStop || !old.projectId) continue;
      const last = this.store.peekWhere('meta', 'projectId', old.projectId).filter(r => r.kind === 'quiet-decision' && r.decisionKind === 'hard_stop' && r.runId === old.id).sort((a, b) => (a.at || 0) - (b.at || 0)).at(-1);
      if (last?.resolution?.action === 'dropped') this.store.put('runs', skipDropped(this.store.get('runs', old.id)));
    }
    for (const project of this.store.peekAll('projects')) {
      if (!project.quietRecord?.resumeOpen) continue;
      const done = this.store.peekWhere('meta', 'projectId', project.id).filter(r => r.kind === 'quiet-decision' && r.followUp === 'resume' && !r.resolvedAt && r.runId
        && ['access_denied', 'skipped'].includes(r.decisionKind) && this.store.peek('runs', r.runId)?.status === 'completed').map(r => r.id);
      if (!done.length) continue;
      this.store.transaction(() => {
        const owner = this.store.get('projects', project.id), at = this.now();
        for (const rowId of done) {
          const row = this.store.get('meta', rowId), before = { ...row };
          row.resolvedAt = at;row.resolution = { action: 'goal_completed', at };
          this.store.put('meta', row);this.adjustQuietCounts(owner, before, row);
        }
        this.store.put('projects', owner);
        this.store.event('project.quiet_records_closed', { projectId: project.id, count: done.length }, at);
      });
    }
  },
  // tick: 방해금지가 꺼진 프로젝트의 막힌 목표마다 같은 회차에 한 번만 카드 기록을 만든다.
  accessGapTick() {
    for (const run of this.store.where('runs', 'status', ['awaiting_user', 'blocked'])) {
      if (!run.projectId || executionEnded(run.status)) continue;
      const project = this.store.peek('projects', run.projectId);
      if (!project || quietEnabled(project)) continue;
      const done = this.store.peekWhere('meta', 'projectId', project.id).filter(r => r.accessGap && r.runId === run.id && !r.recheck && r.resolution?.action === 'needs_added').length;
      const base = `access-gap-${run.id}-v${run.version}-i${run.iteration ?? 0}`, key = done ? `${base}-g${done}` : base;      // 한 번 허용한 뒤 다시 막히면 새 회차로 센다(일부만 허용했을 때 남은 것의 카드)
      if (!this.store.peek('meta', `quiet-decision:${key}`)) {
        const gap = this.accessGapOf(project, run);
        if (gap) { this.recordAccessGap(run.projectId, run, key, gap);continue; }
      }
      const recheckKey = `${base}-recheck${done}`;
      if (done && !this.store.peek('meta', `quiet-decision:${recheckKey}`) && !this.accessGapOf(project, run) && this.accessRecheckOf(project, run)) {
        const previous = this.store.peekWhere('meta', 'projectId', project.id).filter(r => r.accessGap && r.runId === run.id && !r.recheck).at(-1);
        this.recordAccessGap(run.projectId, run, recheckKey, previous?.needs || [], { recheck: true });
      }
    }
  },
  recordAccessGap(projectId, run, key, gap, { recheck = false } = {}) {
    const needs = normalizeNeeds(gap), at = this.now();
    const row = { id: `quiet-decision:${key}`, kind: 'quiet-decision', projectId, quietGeneration: 0, at, decisionKind: 'access_denied', decidedBy: 'system', followUp: 'resume',
      summary: '',
      rationale: '', goalTitle: cleanLine(run.title || run.goal || '', 200), runId: run.id, review: [], evidence: [], reversible: null, needs, provisional: null, itemKey: null, accessGap: true, ...(recheck ? { recheck: true } : {}) };
    const summary = m('srvgoals.gap.summary', m('srvcards.dot', ...needs.map(needTextMsg)));
    if (recheck) setMsg(row, 'summary', m('srvgoals.gap.blockedAgain'));
    else { row.summary = cleanLine(String(summary), 300);const msg = clipKeep(row.summary, summary);if (isMsg(msg)) row.summaryMsg = msg; }      // 잘린 문장은 화면 언어로 옮긴 뒤 자른다
    this.store.transaction(() => {
      this.store.put('meta', row);
      const project = this.store.get('projects', projectId);
      this.adjustQuietCounts(project, null, row);this.store.put('projects', project);
    });
    this.store.event('project.access_gap', { projectId, runId: run.id, needs: needs.length }, at);
    return row;
  },
  // 다시 막힌 목표 카드(결정함): 계획에 남은 접근은 없는데 막혔다 — 총괄에게 막힌 이유를 읽고 필요한 접근을 다시 올리게 한다.
  accessRecheckItems(project) {
    return this.store.peekWhere('meta', 'projectId', project.id).filter(r => r.accessGap && r.recheck && !r.resolvedAt).flatMap(row => {
      const owner = row.runId ? this.store.peek('runs', row.runId) : null;
      if (!owner || !BLOCKED_STATUSES.has(owner.status)) return [];
      const key = row.id.slice('quiet-decision:'.length), named = cleanLine(owner.title || owner.goal, 60), title = owner.title || owner.goal ? named : m('srvgoals.common.goal');
      const who = m('srvgoals.common.coordinator'), head = m('srvgoals.gap.recheckTitle'), summary = m('srvgoals.gap.recheckSummary', title), detail = m('srvgoals.gap.recheckDetail'), ask = m('srvgoals.gap.askLead'), ack = m('srvgoals.gap.ack');
      return [{ id: `quietneed:${project.id}:${key}`, projectId: project.id, runId: row.runId, who: String(who), whoMsg: who, here: true, quietRecordId: key, kind: 'accessneed', title: String(head), titleMsg: head, notify: true, info: false,
        summary: String(summary), summaryMsg: summary,
        detail: String(detail), detailMsg: detail,
        recommendation: 'asklead',
        options: [{ id: 'asklead', label: String(ask), labelMsg: ask, text: 'none' }, { id: 'ack', label: String(ack), labelMsg: ack, text: 'none' }] }];
    });
  },
  async askLeadAboutAccess(item, services = {}) {
    const row = this.store.get('meta', `quiet-decision:${item.quietRecordId}`), run = row?.runId ? this.store.get('runs', row.runId) : null;
    if (!row || row.resolvedAt || !row.recheck || !run) return { asked: false };
    const last = run.lastDeliveryId ? this.store.get('deliveries', run.lastDeliveryId) : null;
    const excerpt = cleanLine(String(last?.result ?? '').replace(/\s+/g, ' '), 800);
    const english = inEnglish(this.store.get('projects', row.projectId));
    const text = english ? `Even after the access was allowed, the goal “${cleanLine(run.title || run.goal || '', 80)}” is blocked for the same reason. Read why it is blocked in the executing agent's last report and request the missing access with request_access (if files must be written in a folder, use writeFolder, not readFolder).${excerpt ? `\nPart of the last report: ${excerpt}` : ''}` : `허용한 접근 뒤에도 목표 「${cleanLine(run.title || run.goal || '', 80)}」이(가) 같은 이유로 막혔습니다. 실행 에이전트의 마지막 보고에서 막힌 이유를 읽고, 모자란 접근을 request_access로 올려 주세요(폴더에 파일을 써야 하면 readFolder가 아니라 writeFolder로 적습니다).${excerpt ? `\n마지막 보고 일부: ${excerpt}` : ''}`;
    await this.sendProjectChat(row.projectId, { requestId: id(), text, targetRole: 'coordinator' }, { actor: services.actor });
    const fresh = this.store.get('meta', row.id), at = this.now(), before = { ...fresh };
    fresh.resolvedAt = at;fresh.resolution = { action: 'asked_lead', at };
    this.store.put('meta', fresh);
    const owner = this.store.get('projects', row.projectId);this.adjustQuietCounts(owner, before, fresh);this.store.put('projects', owner);
    return { asked: true };
  },
  // 사용자의 명시적 재개(접근 허용 뒤 다시 시작·수정 요청·다시 시도)는 공통으로 이 함수를 쓴다(결함 72·74): 막힘 보고·연속 무진척·사용자 대기로 쌓인 시간은 재개 전의 일이라 다시 세지 않는다.
  clearAccessBlock(run) {
    const fresh = this.store.get('runs', run.id);
    if (!fresh || executionEnded(fresh.status)) return;
    if (releaseStaleBlock(this, fresh)) this.store.put('runs', fresh);
    if (fresh.projectId) this.quietResumeByPerson?.(fresh.projectId);
  },
  // 「허용하고 다시 시작」 뒤 막힌 목표를 다시 진행시킨다: 사용자 결정을 기다리는 중이면 그 확인 결정에 「수정 요청」(허용한 내용 안내)을 넣어 다음 회차를 시작하고, 아니면 일반 재개.
  async restartAfterAccess(run, needs, services = {}) {
    const note = run.projectId && inEnglish(this.store.get('projects', run.projectId))
      ? `Access was allowed (${needs.map(need => render(needTextMsg(need), 'en')).join(' · ')}). Try the blocked work again from where it stopped.`
      : `접근을 허용했습니다(${needs.map(needText).join(' · ')}). 막혔던 일을 이어서 다시 시도하세요.`;
    const fresh = this.store.get('runs', run.id);
    if (!fresh || executionEnded(fresh.status)) return { result: 'not_resumable', status: fresh?.status };
    this.clearAccessBlock(fresh);
    if (fresh.status === 'awaiting_user') {
      const item = this.decisions({ actor: services.actor }).items.find(i => i.kind === 'confirm' && i.runId === fresh.id && i.here);
      if (item) {
        try {
          await this.answerDecision({ id: item.id, option: 'reject', text: note, ...Object.fromEntries(Object.entries({ planDigest: item.planDigest, goalDigest: item.goalDigest, seen: item.resultId, decisionVersion: item.decisionVersion }).filter(([, v]) => v !== undefined)) }, { actor: services.actor });
          return { result: 'revision_requested' };
        } catch (error) { const reason = cleanLine(error.message, 300);return { result: 'not_resumed', reason, ...(error.msg && String(error.msg) === reason ? { reasonMsg: error.msg } : {}) }; }
      }
    }
    return this.resumeBlockedGoal(fresh);
  }
};
void id;
