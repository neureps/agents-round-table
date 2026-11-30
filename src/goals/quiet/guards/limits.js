// 4) 같은 실패 3회·막힌 목표·시간표 대기 6시간·연속 카운터: 한도에 닿으면 목표를 skipped로 두고 기록한다.
import { runTitle } from '../../plain-report.js';
import { id } from '../../../core/util.js';
import { quietLoopKey } from '../loop-key.js';
import { quietRunning } from '../../quiet-v2.js';
import { SAME_FAILURE_LIMIT } from '../../autonomy-policy.js';
import { executionEnded } from '../../states.js';
import { failureCategory, reasonKindOf, scopeRunCounts, manualOnlyRemaining } from '../../quiet-classify.js';
import { cleanLine, sha256 as sha } from '../../../core/text.js';
import { BLOCKED_GRACE_MS, ACCESS_WAIT_MS, HARDWARE_WAIT_MS, HW_GAP_MS } from '../constants.js';
import { recordMsg, part, kept } from '../labels.js';
import { m, isMsg, render } from '../../../../public/i18n/index.js';
import { inEnglish } from '../../../core/reply-language.js';
import { isHardwareWait } from '../../../core/reason-codes.js';
import { canAutoResume } from '../../run-lifecycle.js';
export { failureCategory };

// 실패 키: 실행 ID·범주·정규화한 오류 요약(숫자·ID·따옴표 값을 지워 같은 원인을 한 키로 묻는다). 분류는 quiet-classify.js(루프와 공유).
export const failureKey = (runId, category, message) => sha(`${runId}|${category}|${String((isMsg(message) ? render(message, 'ko') : message) ?? '').toLowerCase()
  .replace(/[0-9a-f]{8}-[0-9a-f-]{27}/g, '#').replace(/\d+/g, '#').replace(/["'`][^"'`]*["'`]/g, '"…"').replace(/\s+/g, ' ').trim().slice(0, 160)}`);


export const quietGuardsLimits = {
  // 같은 키의 실패를 세고, 한도에 닿으면 목표를 skipped로 둔다. 돌려주는 값: {count, skipped}.
  quietNoteFailure(runId, category, message) {
    const run = this.store.get('runs', runId), project = run?.projectId && this.store.get('projects', run.projectId);
    if (!run || !quietRunning(project)) return { count: 0, skipped: false };
    scopeRunCounts(run, project.quietMode.generation);
    const key = failureKey(runId, category, message), limit = project.autonomyPolicy?.sameFailureLimit ?? SAME_FAILURE_LIMIT;
    run.quietFailures = { ...(run.quietFailures || {}), [key]: (run.quietFailures?.[key] || 0) + 1 };
    this.store.put('runs', run);
    const count = run.quietFailures[key];
    if (count < limit) return { count, skipped: false };
    this.quietSkipRun(project, run, m('srvquiet.skip.sameFailure', category, count, part(message, 120)));
    return { count, skipped: true };
  },
  // 막힌 목표(끝은 진행 / skip / idle 중 하나): 연결 복구가 맡는 것(connectionCheck 실패)과 결정 루프가 검토 중인 것은 건드리지 않는다.
  // 접근 부족 사유는 루프가 처리하지 않았다면 30분까지만 기다린 뒤 건너뛰고, 루프가 처리했는데 같은 이유로 다시 막히면 같은 실패(access)로 세어 3번째에 건너뛴다.
  // 그 밖의 막힘은 60초 뒤 한 번 다시 이어 보고 같은 사유가 3번째면 건너뛴다.
  // 방해금지 중에는 사용자가 끝냈거나 건너뛴 목표의 「미완 범위 확인」을 사용자 결정함으로 올리지 않는다: 시스템이 범위에서 제외하고 기록(되돌릴 수 있게 「확인」 후속)만 남긴다.
  // 대체 근거가 있는 것은 이미 원장이 대체됨으로 닫는다. 여기서는 건너뜀·취소·중단으로 끝난 목표와 사용자가 건너뛴 후보만 다룬다.
  quietCloseScopeItems(project) {
    const ledger = this.syncContinuation(project.id)?.continuation;
    if (!ledger) return;
    const generation = project.quietMode.generation, ENDED_BY = new Set(['cancelled', 'skipped', 'stopped_hard']);
    // 방해금지가 접근 부족 등으로 건너뛰어 「다시 진행할 것」 기록이 아직 열려 있는 목표는 사용자가 정책에 더하고 다시 시작할 수 있게 그대로 둔다.
    const openResume = new Set(this.store.where('meta', 'projectId', project.id).filter(m => m.kind === 'quiet-decision' && m.followUp === 'resume' && !m.resolvedAt && m.runId).map(m => m.runId));
    const rows = ledger.items.filter(i => ['skipped', 'unresolved'].includes(i.status) && !(i.runId && openResume.has(i.runId)) && (i.runId ? ENDED_BY.has(this.store.get('runs', i.runId)?.status) : i.status === 'skipped'));
    if (!rows.length) return;
    const fresh = this.store.get('projects', project.id), at = this.now();
    for (const row of rows.slice(0, 20)) {
      const target = fresh.continuation.items.find(i => i.id === row.id);
      if (!target || !['skipped', 'unresolved'].includes(target.status)) continue;
      if (target.exclusion?.quiet && target.exclusion.contentDigest === target.contentDigest && target.exclusion.at && at - target.exclusion.at < 3_600_000) continue;      // 같은 항목을 방금 정리했다(범위가 바뀌어 다시 열렸어도 매 tick 같은 기록을 반복하지 않는다)
      const run = target.runId ? this.store.get('runs', target.runId) : null;
      const whyMsg = m(`srvquiet.scope.${run ? run.status : 'candidate'}`), why = String(whyMsg);
      const reason = inEnglish(fresh) ? `Cleaned up automatically during Quiet Mode: excluded from this completion scope because it is ${render(whyMsg, 'en')}.` : `방해금지 중 자동 정리: ${why}라 이번 완료 범위에서 제외합니다.`;
      target.exclusion = { at, by: 'quiet', reason, contentDigest: target.contentDigest, contractDigest: ledger.contractDigest, quiet: true };
      target.status = 'excluded';
      this.store.event('project.scope_excluded', { projectId: project.id, itemId: target.id, quiet: true }, at);
      this.recordQuietDecision(project.id, { kind: 'scope_choice', decidedBy: 'system', followUp: 'confirm', quietGeneration: generation, goalTitle: cleanLine(target.title, 200), runId: target.runId ?? undefined,
        summary: m('srvquiet.scope.summary', cleanLine(target.title, 80), whyMsg), rationale: m('srvquiet.scope.rationale'), review: [], evidence: [] });
    }
    this.store.put('projects', fresh);
  },
  // 대신 결정 루프가 「처리함」으로 표시했는데 항목이 그대로 열려 있고(목표는 사용자 확인·막힘 상태) 10분이 지났으면 한 번씩 다시 올린다(최대 2번). 도구 거절·재시작으로 버려진 전달 뒤에 아무도 다시 보지 않아 멈춘 채 남는 것을 막는다.
  quietStuckItemTick(project) {
    const generation = project.quietMode.generation;
    if (project.quietLoopHandled?.generation !== generation) return;
    const handled = project.quietLoopHandled.keys, now = this.now();
    let items;
    try { items = this.collectDecisionsShared().items; } catch { return; }
    const again = project.quietReraised?.generation === generation ? { ...project.quietReraised.keys } : {};
    let changed = false;
    for (const item of items) {
      if (!item.runId || item.info || !item.here || !['confirm', 'decision', 'blocked'].includes(item.kind)) continue;
      const run = this.store.get('runs', item.runId);
      if (run?.projectId !== project.id || !['awaiting_user', 'blocked'].includes(run.status)) continue;
      const key = quietLoopKey(item), at = handled[key];
      if (!at || now - at < 600_000 || (again[key] || 0) >= 2) continue;
      delete handled[key];again[key] = (again[key] || 0) + 1;changed = true;
      this.quietRecord(project, { kind: 'retry', itemKey: key, followUp: 'none', runId: run.id, goalTitle: cleanLine(runTitle(run), 200), summary: m('srvquiet.stuck.reraised', again[key]) });
    }
    if (!changed) return;
    const fresh = this.store.get('projects', project.id);
    fresh.quietLoopHandled = { ...fresh.quietLoopHandled, keys: handled };fresh.quietReraised = { generation, keys: again };
    this.store.put('projects', fresh);
  },
  // 이전 처리로 「아침 확인 대기」만 표시되고 임시 완료 표시가 없는 목표(사용자 확인만 남음)를 임시 완료로 바꾼다(배포 전에 총괄이 pause를 골라 끝난 목표 포함).
  quietBackfillProvisional(project) {
    const generation = project.quietMode.generation;
    for (const run of this.store.all('runs').filter(r => r.projectId === project.id && r.status === 'awaiting_user' && r.quietMorningWait === generation && !r.provisionalDone)) {
      if (!manualOnlyRemaining(run)) continue;
      const criterion = run.criteria.find(c => c.status !== 'passed');
      this.markProvisionalDone(run.id, { generation, criterionId: criterion.id, itemId: null, resultId: run.lastDeliveryId ?? null });
      this.recordQuietDecision(project.id, { kind: 'provisional_done', decidedBy: 'system', followUp: 'confirm', quietGeneration: generation, goalTitle: cleanLine(runTitle(run), 200), runId: run.id,
        summary: recordMsg.provisionalDone(cleanLine(runTitle(run), 200), criterion.label), rationale: '', review: [], evidence: [], provisional: { criterionId: criterion.id } });
    }
  },
  quietBlockedTick(project) {
    const handled = project.quietLoopHandled?.generation === project.quietMode.generation ? project.quietLoopHandled.keys : {};
    for (const run of this.store.all('runs').filter(r => r.projectId === project.id)) {
      if (run.quietResume && ['paused', 'blocked'].includes(run.status)) { if (this.now() >= (run.quietResume.nextAt || 0)) this.quietResumeRun(project.id, run.id);continue; }
      if (run.status !== 'blocked' || run.connectionCheck === 'failed') continue;
      if (!canAutoResume(this.store.get('projects', project.id), run)) continue;      // 사용자가 멈춰 둔 동안에는 다시 시도하지도 건너뛰지도 않는다
      if (project.quietLoop?.itemId?.includes(run.id)) continue;      // 루프가 검토 중
      const stamp = `${run.version}:${run.iteration ?? 0}:${run.reason}`, category = reasonKindOf(run), now = this.now();
      if (run.quietBlockedSeen === stamp) continue;
      const cur = this.store.get('runs', run.id);
      if (cur.quietBlockedAt?.stamp !== stamp) { cur.quietBlockedAt = { stamp, at: now };this.store.put('runs', cur);continue; }
      const waited = now - cur.quietBlockedAt.at, byLoop = Object.keys(handled).some(key => key.includes(run.id));
      if (category === 'access' && !byLoop) {      // 루프가 아직 집지 못했다: 오래 기다리지 않는다
        if (waited < ACCESS_WAIT_MS) continue;
        cur.quietBlockedSeen = stamp;this.store.put('runs', cur);
        this.quietSkipRun(project, cur, m('srvquiet.skip.accessNoAlternative', part(kept(run, 'reason'), 160)), 'access_denied');
        continue;
      }
      if (waited < BLOCKED_GRACE_MS) continue;
      cur.quietBlockedSeen = stamp;this.store.put('runs', cur);
      const noted = this.quietNoteFailure(run.id, category, kept(run, 'reason'));
      if (noted.skipped) continue;
      this.quietRecord(project, { kind: 'retry', runId: run.id, goalTitle: cleanLine(runTitle(run), 200), summary: recordMsg.blockedRetry(kept(run, 'reason'), noted.count) });
      this.quietResumeRun(project.id, run.id);
      const after = this.store.get('runs', run.id);
      if (after) { delete after.quietBlockedSeen;delete after.quietBlockedAt;this.store.put('runs', after); }
    }
  },

  // 공유 하드웨어 예약 단계를 건너뛰었다(하드웨어가 없는 엔진·등록된 공유 하드웨어가 없음): 방해금지 기록(none)을 목표당 한 번 남긴다.
  quietNoteHardwareSkipped(runId) {
    const run = this.store.get('runs', runId), project = run?.projectId && this.store.get('projects', run.projectId);
    const key = `quiet-hwnote:${runId}`;      // 스케줄러가 읽어 둔 목표를 나중에 다시 쓰므로 목표 필드가 아니라 별도 기록으로 중복을 막는다
    if (!run || this.store.get('meta', key) || !quietRunning(project)) return;
    this.store.put('meta', { id: key, kind: 'quiet-hwnote', projectId: project.id, runId, at: this.now() });
    this.quietRecord(project, { kind: 'recovery', followUp: 'none', runId, goalTitle: cleanLine(runTitle(run), 200), summary: recordMsg.hardwareSkipped });
  },
  // 시간표 충돌로 기다리는 목표(코드가 예약 상태를 확인할 뿐 모델을 부르지 않는다): 방해금지가 running인 동안 기다린 시간만 세고(이번 generation, 틱 사이가 10분을 넘는 공백·쉬는 동안은 세지 않는다)
  // 6시간이 넘으면 그 목표만 건너뛴다(끝: 진행 또는 skip). 깨우기·새로 켜기는 처음부터 다시 센다.
  quietHardwareWaitTick(project) {
    const generation = project.quietMode.generation, now = this.now();
    for (const run of this.store.all('runs')) {
      if (run.projectId !== project.id || executionEnded(run.status)) continue;
      const waiting = isHardwareWait(run.reason);
      const mutate = change => this.store.transaction(() => { const cur = this.store.get('runs', run.id);if (cur) { change(cur);this.store.put('runs', cur); } });
      if (!waiting) { if (run.quietHwWait) mutate(cur => { delete cur.quietHwWait; });continue; }
      const state = run.quietHwWait;
      if (!state || state.generation !== generation) { mutate(cur => { cur.quietHwWait = { generation, last: now, waitedMs: 0 }; });continue; }
      const delta = now - state.last, waitedMs = state.waitedMs + (delta >= 0 && delta <= HW_GAP_MS ? delta : 0);
      mutate(cur => { cur.quietHwWait = { generation, last: now, waitedMs }; });
      if (waitedMs < HARDWARE_WAIT_MS) continue;
      this.quietSkipRun(project, run, m('srvquiet.skip.hardwareWait', HARDWARE_WAIT_MS / 3_600_000));
    }
  },
  // generation별 카운터(방해금지를 새로 켜면 0부터, 깨어나면 0으로 비운다). 이름: askFormat(연속 형식 실패) · doneDisputes · doneFails · loopRetry:<항목>.
  quietCounter(projectId, name, delta = 1) {
    const project = this.store.get('projects', projectId);
    if (!project) return 0;
    const generation = project.quietMode?.generation;
    if (project.quietCounters?.generation !== generation) project.quietCounters = { generation };
    project.quietCounters[name] = (project.quietCounters[name] || 0) + delta;
    this.store.put('projects', project);
    return project.quietCounters[name];
  },
  quietCounterGet(project, name) { return project?.quietCounters?.generation === project?.quietMode?.generation ? (project.quietCounters[name] || 0) : 0; },
  quietCounterReset(projectId, name = null) {
    const project = this.store.get('projects', projectId);
    if (!project?.quietCounters) return;
    if (name === null) delete project.quietCounters;else if (project.quietCounters[name]) delete project.quietCounters[name];else return;
    this.store.put('projects', project);
  },
};
