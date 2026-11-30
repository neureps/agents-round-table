import { id, jsonReply } from '../../core/util.js';
import { settings } from '../shared-hardware.js';
import { isManagedTransport } from '../../agents/providers/index.js';
import { m, setMsg, isMsg } from '../../../public/i18n/index.js';
import { projectText } from '../../core/reply-language.js';

const projectOfRun = (c, runId) => { const run = runId ? c.store.get('runs', runId) : null;return run?.projectId ? c.store.get('projects', run.projectId) : null; };

// 약속 기반(honor) 예약의 요청 안내, 통보 처리, 반납 확인 질의. task-resources.js에서 옮겼다(동작은 같다).
// 첫 인자 c는 TaskResourceController(scheduler, store, now, nodeId, actor()를 쓴다).

// The promised interval, the reporting format, and (after a hand-over) who handed the hardware over, for the agent's work request.
export function honorNotice(c, run) {
  const plan = run.resourcePlan;
  if (plan?.scope !== 'honor') return '';
  const snapshot = c.scheduler.snapshot(), when = ms => `${new Date(ms).toLocaleString('sv-SE', { timeZone: 'Asia/Seoul' })} KST`;
  const rows = plan.reservationIds.map(key => snapshot.reservations.find(r => r.id === key)).filter(Boolean);
  if (!rows.length) return '';
  const project = run.projectId ? c.store.get('projects', run.projectId) : null, say = (korean, english) => projectText(project, korean, english);
  const lines = rows.map(r => {
    const hardware = snapshot.resources.find(x => x.id === r.resourceId), start = r.grantedAt || r.startAt;
    const previous = r.handoff ? String(r.handoff.fromReservationId).slice(0, 8) : null, at = r.handoff ? when(r.handoff.at) : null;
    const handoff = r.handoff ? (r.handoff.by === 'revoked'
      ? say(` 앞 예약(${previous})은 ${at}에 시작하지 않아 회수됐습니다. 지금 시작할 수 있습니다.`, ` The earlier booking (${previous}) did not start and was taken back at ${at}. You can start now.`)
      : r.handoff.by === 'user'
      ? say(` 앞 예약(${previous})은 ${at}에 사용자 확인으로 반납됐습니다(에이전트 확인 없음). 하드웨어가 아직 점유 중일 수 있으니 시작하기 전에 확인하세요.`,
        ` The earlier booking (${previous}) was released at ${at} on the user’s confirmation (no confirmation from the agent). The hardware may still be in use, so check before you start.`)
      : say(` 앞 예약(${previous})이 ${at}에 반납 확인됐습니다. 지금 시작할 수 있습니다.`, ` The release of the earlier booking (${previous}) was confirmed at ${at}. You can start now.`)) : '';
    const node = String(hardware?.nodeId || '').slice(0, 8);
    return say(`- 예약 ${r.id}: ${hardware?.name || r.resourceId} (${hardware?.kind || '하드웨어'}, 기기 ${node}) 구간 [${when(start)}`,
      `- Booking ${r.id}: ${hardware?.name || r.resourceId} (${hardware?.kind || 'hardware'}, device ${node}) slot [${when(start)}`)
      + `, ${when(r.estimatedEndAt)}].${handoff}`;
  });
  return say(`\n[공유 하드웨어 사용 허가 · 약속 기반]\n${lines.join('\n')}\n위 구간 안에서만 이 하드웨어를 사용하고, 구간이 끝나기 전에 작업을 마치세요. `
    + `감독기는 실행이나 종료를 강제하거나 검증하지 않고 약속을 믿습니다.\n이 요청의 회신 JSON에 "timetable" 필드로 통보하세요. `
    + `작업이 이 회신 뒤에도 계속되면 {"timetable":{"reservationId":"예약 ID","event":"started"}}, `
    + `작업을 모두 마쳤으면 {"timetable":{"reservationId":"예약 ID","event":"finished"}}를 넣습니다. 필드가 없으면 완료로 봅니다. `
    + `완료를 통보하면 감독기가 정말 끝났는지 한 번 더 확인하고, 확인되면 다음 예약에 시작을 알립니다.\n`,
  `\n[Shared hardware use granted · promise-based]\n${lines.join('\n')}\nUse this hardware only within the slot above, and finish the work before the slot ends. `
    + `Roundtable does not enforce or verify the run or its end; it trusts the promise.\nReport with the "timetable" field in the reply JSON of this request. `
    + `If the work continues after this reply, put {"timetable":{"reservationId":"booking ID","event":"started"}}; `
    + `if all the work is finished, put {"timetable":{"reservationId":"booking ID","event":"finished"}}. Without the field it counts as finished. `
    + `When you report that you finished, Roundtable checks once more that it really ended, and once confirmed it tells the next booking to start.\n`);
}
// ---- Promise-based reservations: notices and the hand-over confirmation ----------------------------
// A work reply is the agent's notice: `started` (use continues), `finished`, or nothing (the turn ended = finished).
// A finish notice only starts the return procedure; the reservation is returned when the agent confirms (or the user does).
export function honorReply(c, delivery, session) {
  const gate = delivery.resourceGate;
  if (gate?.scope !== 'honor' || delivery.status !== 'succeeded' || !['work', 'review', 'nudge'].includes(delivery.kind)) return;
  const actor = c.actor(session), notice = jsonReply(delivery.result)?.timetable;
  let ids = gate.reservationIds, event = 'finish_reported';
  if (notice && typeof notice === 'object' && gate.reservationIds.includes(notice.reservationId) && ['started', 'finished'].includes(notice.event)) {
    ids = [notice.reservationId];
    event = notice.event === 'started' ? 'started' : 'finish_reported';
  }
  for (const key of ids) {
    try {
      c.scheduler.honorEvent(actor, key, event, { at: c.now(), delivery: delivery.id });
    }
    catch (error) {
      c.store.event('timetable.notify_failed', { reservationId: key, event, reason: String(error.message).slice(0, 200) }, c.now());
    }
  }
}
// Reservations of this device's agents that reported they finished and still need the one confirmation question.
export function confirmCandidates(c) {
  // A goal that ended (completed, cancelled, limit reached) while its agent only reported `started` is treated as a finish
  // notice: the hand-over confirmation follows. Nothing is returned by itself; only a confirmation (or the user) returns it.
  for (const r of c.scheduler.snapshot().reservations) {
    if (r.mode !== 'honor' || r.nodeId !== c.nodeId || !['running', 'uncertain'].includes(r.status) || r.honor?.state !== 'in_use') continue;
    const run = c.store.get('runs', r.taskId);
    if (!run || !['completed', 'cancelled', 'limit_reached'].includes(run.status)) continue;
    try {
      c.scheduler.honorEvent({ kind: 'agent', nodeId: c.nodeId, sessionId: r.sessionId }, r.id, 'finish_reported', { reason: 'goal ended' });
    }
    catch (error) {
      c.store.event('timetable.notify_failed', { reservationId: r.id, event: 'finish_reported', reason: String(error.message).slice(0, 200) }, c.now());
    }
  }
  const limits = settings(c.store), now = c.now();
  const openAsks = c.store.where('deliveries', 'status', ['waiting_for_binding', 'queued', 'claimed', 'running', 'uncertain']);
  const asked = new Set(openAsks.filter(d => d.kind === 'timetable_confirm').flatMap(d => d.timetable?.reservationIds || []));
  return c.scheduler.snapshot().reservations.filter(
    r => r.mode === 'honor' && r.nodeId === c.nodeId && ['running', 'uncertain'].includes(r.status) && r.honor?.state === 'finishing' && !asked.has(r.id)
  )
    .map(r => ({
      reservation: r,
      exhausted: (r.honor.confirmAsks || 0) >= limits.confirmMaxAsks,
      due: !r.honor.confirmAsks || now - r.honor.lastConfirmAt >= limits.confirmGapMs
    }));
}
export function confirmBody(c, r, askId) {
  const hardware = c.scheduler.snapshot().resources.find(x => x.id === r.resourceId), name = hardware?.name || r.resourceId;
  const done = `{"timetable":{"reservationId":"${r.id}","event":"confirmed","askId":"${askId}"}}`;
  const still = reason => `{"timetable":{"reservationId":"${r.id}","event":"still_running","askId":"${askId}","reason":"${reason}"}}`;
  return projectText(projectOfRun(c, r.taskId), `[Agent Roundtable · 사용 종료 확인]\n예약 ${r.id}의 ${name} 사용이 정말 끝났는지(실행 중인 프로세스·점유 메모리 없음) 확인하세요. 다른 작업은 하지 마세요. `
    + `아래 JSON으로만 답하세요.\n끝났으면 ${done}\n아직 실행 중이면 ${still('이유')}`,
  `[Agent Roundtable · Confirm end of use]\nCheck that the use of ${name} under booking ${r.id} has really ended (no running process, no memory held). Do no other work. `
    + `Answer only with the JSON below.\nIf it has ended: ${done}\nIf it is still running: ${still('reason')}`);
}
// The answer to the confirmation question. No answer, a failed or uncertain request, or an unreadable answer is never a
// confirmation: the reservation is left for the user.
export function honorConfirmReply(c, delivery, session) {
  const ids = delivery.timetable?.reservationIds || [];
  if (!ids.length) return;
  const actor = c.actor(session), notice = delivery.status === 'succeeded' ? jsonReply(delivery.result)?.timetable : null, askId = delivery.timetable?.askId;
  // 회신이 질의 ID를 되풀이했다면 이 질문의 ID와 같아야 한다(다르면 다른 질문에 대한 회신이므로 읽지 못한 것으로 본다).
  const echoed = notice?.askId === undefined || notice.askId === askId;
  for (const key of ids) {
    const why = delivery.status === 'succeeded'
      ? (echoed ? m('srvdevices.honor.unreadableReply') : m('srvdevices.honor.otherAskId'))
      : delivery.reason ? String(delivery.reason).slice(0, 200) : m('srvdevices.honor.askEnded', delivery.status);
    let event = 'unconfirmed', data = { reason: String(why), ...(isMsg(why) ? { reasonMsg: why } : {}) };
    if (echoed && notice?.reservationId === key && notice.event === 'confirmed') {
      event = 'confirmed';
      data = { askId };
    }
    else if (echoed && notice?.reservationId === key && notice.event === 'still_running') {
      event = 'still_running';
      data = { askId, reason: String(notice.reason || '').slice(0, 200) };
    }
    try {
      c.scheduler.honorEvent(actor, key, event, { ...data, at: c.now(), delivery: delivery.id });
    }
    catch (error) {
      c.store.event('timetable.notify_failed', { reservationId: key, event, reason: String(error.message).slice(0, 200) }, c.now());
    }
  }
}

// Promise-based reservations whose agent reported it finished: ask it once whether the use really ended (a model call that does
// not count as a work message). A busy agent is asked later; a request that fails or goes unanswered is never resent.
export function askConfirmations(engine) {
  if (!engine.resources?.confirmCandidates || engine.draining || engine.closed) return;
  for (const { reservation: r, exhausted, due } of engine.resources.confirmCandidates()) {
    try {
      const session = engine.store.all('sessions').find(s => s.nativeId === r.sessionId && isManagedTransport(s)), run = engine.store.get('runs', r.taskId);
      if (!session || !run) continue;
      const actor = engine.resources.actor(session);
      if (exhausted) {
        engine.resources.scheduler.honorEvent(actor, r.id, 'unconfirmed', setMsg({}, 'reason', m('srvdevices.honor.askLimit')));
        continue;
      }
      if (!due || !['prepared', 'idle'].includes(session.state) || engine.running.has(session.id)) continue;
      engine.store.transaction(() => {
        const askId = id();      // 질의마다 새 ID. 질문 본문과 delivery에 싣고, 같은 ID를 confirm_asked로 알린다(참여 기기에서는 outbox에 실린다).
        const delivery = engine.enqueue(run, session.id, 'timetable_confirm', id(), engine.resources.confirmBody(r, askId));
        delivery.timetable = { reservationIds: [r.id], askId };
        engine.store.put('deliveries', delivery);
        const asked = engine.resources.scheduler.honorEvent(actor, r.id, 'confirm_asked', { at: engine.now(), askId });
        // 로컬에서 질의가 기록되지 않았다면(예약이 이미 finishing이 아님) 질문을 보내지 않고 이번 시도를 되돌린다.
        if (asked?.honor && asked.honor.lastAskId !== askId) throw new Error('확인 질의를 기록하지 못했습니다.');
      });
    } catch { /* try again on the next tick */ }
  }
}
