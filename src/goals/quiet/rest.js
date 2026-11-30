// 6) idle 보호 조건과 7) 깨우기, 쉴 때 한 번 쓰는 서술 요약, 쉼 판정(연속 무진척).
import { quietEnabled, quietRunning, GOAL_HARD_STATES } from '../quiet-v2.js';
import { executionEnded } from '../states.js';
import { awaitsUserNow } from '../run-lifecycle.js';
import { cleanLine, parseJson } from '../../core/text.js';
import { setQuietIdle, setQuietRunning } from './state.js';
import { git, takeCheckpoint } from './checkpoint.js';
import { NO_PROGRESS_STREAK } from './constants.js';
import { recordMsg, idleMsg, part } from './labels.js';
import { m, render } from '../../../public/i18n/index.js';
import { inEnglish, storedText } from '../../core/reply-language.js';
import { IDLE } from '../../core/reason-codes.js';
import { WAIT_REASON } from './deferred.js';

export const quietRest = {
  quietIdle(projectId, reason) {
    const project = this.store.get('projects', projectId);
    if (!quietRunning(project)) return false;
    const shown = reason === WAIT_REASON ? m('srvquiet.idle.wait') : idleMsg(reason) ?? reason;      // 판정에 쓰는 쉼 이유는 글자를 그대로 저장하고 키를 옆에 둔다
    setQuietIdle(project, part(shown, 200));
    this.store.put('projects', project);
    this.store.event('project.quiet_idle', { projectId, reason: cleanLine(reason, 100) }, this.now());
    this.quietRecord(project, { kind: 'idle', followUp: 'none', summary: recordMsg.idleRest(shown), goalTitle: m('srvquiet.word.rest') });
    this.guardJob(`narrate:${projectId}`, () => this.quietNarrate(projectId, project.quietMode.generation));
    return true;
  },
  quietWake(projectId, source) {
    const project = this.store.get('projects', projectId);
    if (!quietEnabled(project) || project.quietMode.state !== 'idle') return false;
    // D1: 자동 진행이 시스템 이유(실패 한도·반복·완료 충돌·남은 목표 없음)로 멈춘 쉼도 깨운다. 예산이 사용자 결정을 기다리는 멈춤과 사용자가 멈춘 것은 깨우지 않는다.
    const systemStop = project.quietMode.stopIdle === true && project.autopilot?.stopped && !project.autopilot.stopped.budget && !project.autopilot.stoppedByUser;
    if (project.quietMode.guardIdle !== true && !systemStop) return false;
    if (systemStop) project.autopilot.stopped = null;
    setQuietRunning(project);
    if (project.autopilot) { project.autopilot.failures = 0;project.autopilot.repeats = 0; }
    delete project.quietCounters;      // 깨어나면 연속 실패·의견 불일치 카운터를 비운다
    for (const run of this.store.all('runs')) if (run.projectId === projectId && run.quietHwWait) this.store.transaction(() => { const cur = this.store.get('runs', run.id);delete cur.quietHwWait;this.store.put('runs', cur); });      // 시간표 대기 시간도 처음부터
    this.store.put('projects', project);
    this.store.event('project.quiet_wake', { projectId, source }, this.now());
    return true;
  },
  // 결함 109: 사람이 목표를 직접 이어 가면(일회 허용·다시 시도·고치기) 쉬던 방해금지를 깨운다. 깨우지 않으면 그 목표의 도구 요청이 모두 「쉬는 중」으로 거절된다. 사용자가 멈춘 것(stopped_by_user)과 예산 결정 대기는 건드리지 않는다.
  quietResumeByPerson(projectId) {
    const project = this.store.get('projects', projectId), stopped = project?.autopilot?.stopped;
    if (!quietEnabled(project) || project.quietMode.state !== 'idle' || project.autopilot?.stoppedByUser || stopped?.budget) return false;
    if (stopped) project.autopilot.stopped = null;
    setQuietRunning(project);
    delete project.quietCounters;delete project.quietStall;
    this.store.put('projects', project);
    this.store.event('project.quiet_wake', { projectId, source: 'person' }, this.now());
    return true;
  },
  // 쉬는 중인데 결정할 새 계획 후보(proposed)가 있으면 깨운다(서버를 올리기 전에 도착해 「도착 시 깨움」을 못 받은 계획도 같다). 같은 후보 묶음으로는 한 번만 깨워 쉼과 깨움이 맴돌지 않는다.
  quietPlanWakeTick(project) {
    const intake = project.intake;
    if (!intake || intake.status !== 'confirmed') return false;
    if (intake.planDeferred && !this.store.where('runs', 'status', 'awaiting_user').some(r => r.projectId === project.id && awaitsUserNow(project, r))) return false;
    const proposed = (intake.goalChoices || []).filter(c => c.status === 'proposed');
    // 사용자 확인·결정을 기다리는 열린 목표(임시 완료 표시 없음)도 대신 결정할 대상이다: 쉬는 중이면 깨운다.
    const waiting = this.store.where('runs', 'status', 'awaiting_user').filter(r => r.projectId === project.id && awaitsUserNow(project, r)).map(r => `run:${r.id}`);
    if (!proposed.length && !waiting.length) return false;
    const key = [...proposed.map(c => c.id || c.index), ...waiting].sort().join(',');
    if (project.quietPlanWoke?.generation === project.quietMode.generation && project.quietPlanWoke.key === key) return false;
    if (!this.quietWake(project.id, 'plan')) return false;
    const fresh = this.store.get('projects', project.id);
    if (fresh) { fresh.quietPlanWoke = { generation: fresh.quietMode.generation, key, at: this.now() };this.store.put('projects', fresh); }
    return true;
  },
  quietWakeHook() {
    if (this.quietWakeHooked) return;
    this.quietWakeHooked = true;
    this.store.on('event', event => {      // 시간표 슬롯이 시작되면 그 예약의 에이전트를 쓰는 프로젝트만 깨운다(예약을 못 찾으면 아무도 깨우지 않는다)
      if (event.kind !== 'resource.started') return;
      const reservation = this.resources?.snapshot?.()?.reservations?.find(r => r.id === event.data?.reservationId);
      if (!reservation?.sessionId) return;
      const runs = this.store.all('runs');
      for (const p of this.store.where('projects', 'autopilot.mode', 'auto')) {
        if (p.quietMode?.guardIdle !== true) continue;
        const uses = this.quietSeats(p).some(([, sid]) => sid === reservation.sessionId) || runs.some(r => r.projectId === p.id && this.runSessionIds(r).includes(reservation.sessionId));
        if (uses) this.quietWake(p.id, 'slot');
      }
    });
  },
  // idle로 갈 때 총괄에게 서술 요약을 한 번 요청한다. 현재 generation의 요약 카드가 있으면 넣고, 없으면 프로젝트에 두었다가 끌 때 카드에 합친다.
  async quietNarrate(projectId, generation) {
    const project = this.store.get('projects', projectId);
    if (!quietEnabled(project) || project.quietMode.generation !== generation || project.quietNarrative?.generation === generation) return;
    const rows = this.store.where('meta', 'projectId', projectId).filter(m => m.kind === 'quiet-decision' && m.quietGeneration === generation);
    const counts = {};
    for (const r of rows) counts[r.decisionKind] = (counts[r.decisionKind] || 0) + 1;
    const reason = project.quietMode.idleReason, reasonMsg = reason === WAIT_REASON ? m('srvquiet.idle.wait') : idleMsg(reason);
    const english = inEnglish(project) ? `[Agent Roundtable · Quiet Mode summary]\nWrite a narrative summary, in English and within 600 characters, of what happened during Quiet Mode, for the user to read. Read-only; answer with one JSON only.\nCounts by record kind: ${JSON.stringify(counts)}\nRecent records: ${JSON.stringify(rows.slice(-12).map(r => ({ kind: r.decisionKind, summary: storedText(project, r, 'summary'), goal: storedText(project, r, 'goalTitle') })))}\nReason for resting: ${reasonMsg ? render(reasonMsg, 'en') : reason}\nReply JSON: {"narrative":"summary"}` : null;
    const body = english ?? `[Agent Roundtable · 방해금지 요약]\n방해금지 동안 일어난 일을 사용자가 읽을 서술 요약(한국어, 600자 이내)으로 써 주세요. 읽기 전용이며 JSON 하나만 답하세요.\n기록 종류별 수: ${JSON.stringify(counts)}\n최근 기록: ${JSON.stringify(rows.slice(-12).map(r => ({ kind: r.decisionKind, summary: r.summary, goal: r.goalTitle })))}\n쉬는 이유: ${project.quietMode.idleReason}\n응답 JSON: {"narrative":"요약"}`;
    const job = { controller: this.quietJobController(projectId) };
    const ctx = { projectId, generation, live: () => { const p = this.store.get('projects', projectId);return quietEnabled(p) && p.quietMode.generation === generation; }, job, item: { runId: null }, evidence: [] };
    const sent = await this.quietSend(ctx, 'lead', body);
    const text = sent.status === 'succeeded' ? (parseJson(sent.text)?.narrative) : null;
    if (typeof text !== 'string' || !text.trim() || !ctx.live()) return;
    const fresh = this.store.get('projects', projectId);
    fresh.quietNarrative = { generation, text: cleanLine(text, 1200), at: this.now() };
    this.store.put('projects', fresh);
    const card = this.store.get('meta', `quiet-summary:${projectId}:${generation}`);
    if (card) { card.leadNarrative = fresh.quietNarrative.text;this.store.put('meta', card); }
  },
  // 연속 skip 3개 또는 체크포인트 diff가 빈 완료 목표 3개: 쉰다.
  quietIdleCheck(project, runs) {
    if (!quietRunning(project)) return false;
    if (project.autopilot?.asking) return false;      // 총괄에게 「남은 일 확인」을 보낸 뒤 그 답이 오기 전에는 쉬지 않는다(답으로 다음 목표가 올 수 있다)
    const ended = runs.filter(r => executionEnded(r.status) || GOAL_HARD_STATES.includes(r.status) || r.provisionalDone).sort((a, b) => (a.createdAt || 0) - (b.createdAt || 0));
    const last3 = ended.slice(-NO_PROGRESS_STREAK);
    if (last3.length === NO_PROGRESS_STREAK && last3.every(r => r.status === 'skipped')) return this.quietIdle(project.id, IDLE.noProgress);
    if (last3.length === NO_PROGRESS_STREAK && last3.every(r => r.status === 'completed' && r.quietDiff?.empty === true && !this.quietReportedChanges(r))) return this.quietIdle(project.id, '연속 무진척');
    return false;
  },
  // 변경 없는 완료인가를 git 상태만으로 보지 않는다: 실행 에이전트가 결과 보고에 바뀐 파일(changes)을 적었으면(작업 폴더 밖·git 무시 폴더에 쓴 산출물 포함) 진척으로 센다.
  quietReportedChanges(run) {
    // 실제 저장 모양: 결과 보고는 resultPacket.claim.changes(문장 배열). 실행(work) 전달만 센다(리뷰·판단의 「파일은 고치지 않았다」는 변경이 아니다).
    // 경로 모양(/나 확장자가 있는 토큰)이고 부정문이 아닌 항목만 센다. 결과 보고가 비어 있어도 본문에 「수정 파일: <경로>」가 있으면 센다.
    const NEGATED = /(고치지|수정하지|바꾸지|변경하지)\s*(않|못)|없습니다|없음|파일은 고치지|\b(no|not|nothing|without)\b[^\n]{0,40}?\b(chang\w*|modif\w*|edit\w*)|\bunchanged\b|\bdid(n't| not) (change|modify|edit)/i;
    const PATHLIKE = /(?:[\w.-]+\/[\w./-]+|[\w-]+\.[A-Za-z0-9]{1,6}\b)/;
    const english = Boolean(run.projectId) && inEnglish(this.store.get('projects', run.projectId));      // 영어 프로젝트의 실행 에이전트는 「Changed files:」로 적는다
    return this.store.where('deliveries', 'runId', run.id).some(d => {
      if (d.kind !== 'work' || d.status !== 'succeeded') return false;
      const listed = (d.resultPacket?.claim?.changes || d.resultPacket?.changes || []).some(c => typeof c === 'string' && PATHLIKE.test(c) && !NEGATED.test(c));
      return listed || /수정 파일\s*[:：]\s*\S*[./]\S*/.test(String(d.result || ''))
        || english && /\b(?:modified|changed) files?\s*[:：]\s*\S*[./]\S*/i.test(String(d.result || ''));
    });
  },

  // 목표 끝의 diff 판정: 완료 처리 직후(finalizeCompletion의 커밋 뒤)에 바로 잰다. 나중 tick에서 지연 측정하지 않는다.
  // 시작 전 체크포인트와 상태가 같으면 empty, git 시간 초과 등으로 못 쟀으면 unknown(무진척 판정에서 「모름」은 빈 diff로 세지 않는다).
  quietOnRunCompleted(runId) {
    const run = this.store.get('runs', runId), owner = run?.projectId && this.store.get('projects', run.projectId);
    if (!run?.quietCheckpoint || run.quietDiff || !quietRunning(owner)) return;
    this.guardJob(`diff:${runId}`, async () => {
      const project = this.store.get('projects', run.projectId);
      const point = await takeCheckpoint(project?.intake?.folder).catch(() => null);
      if (point) await this.quietKeepCheckpoint(runId, point, 'end');      // 끝난 상태도 보관한다: 이 목표가 만든 파일이 지켜지는 것은 이 스냅샷이다
      const cur = this.store.get('runs', runId);
      if (!cur || cur.quietDiff) return;
      cur.quietDiff = point ? { empty: point.stateId === cur.quietCheckpoint.stateId && (!point.fsId || !cur.quietCheckpoint.fsId || point.fsId === cur.quietCheckpoint.fsId), at: this.now() } : { unknown: true, at: this.now() };
      this.store.put('runs', cur);
      this.quietIdleCheck(this.store.get('projects', cur.projectId), this.store.all('runs').filter(r => r.projectId === cur.projectId));
    });
  },
};
