import { check } from '../../core/util.js';
import { m } from '../../../public/i18n/index.js';
import { projectText } from '../../core/reply-language.js';

// 약속 기반(honor) 예약이 계획·수락·단계·발송 준비에서 갈라지는 부분. task-resources.js에서 옮겼다(동작은 같다).
// c는 TaskResourceController. 약속 기반이 아닌 계획에서는 이 함수들이 아무것도 바꾸지 않는다.
export const isHonor = reservation => reservation?.mode === 'honor';
export const isHonorGate = delivery => delivery.resourceGate?.scope === 'honor';

// 에이전트에게 주는 예약 계획 요청에 덧붙이는 약속 기반 안내(공유 하드웨어가 없으면 비어 있다).
export function honorPrompt(shared, project = null) {
  return shared.length ? projectText(project, `\n약속 기반 예약(scope honor): 다른 기기의 실제 GPU를 포함해 아래 공유 하드웨어를 시간표에 예약할 수 있습니다: ${JSON.stringify(shared)}. 예약은 약속입니다. `
    + `허가된 구간 안에서만 사용하고 구간이 끝나기 전에 작업을 마친 뒤 결과를 보고해야 하며, 감독기는 실행이나 종료를 강제하거나 확인하지 않습니다. 수동 예약이나 다른 예약과 겹치면 코드가 대기시킵니다. `
    + `이 scope에는 execution이 필요 없고 durationMs가 필요합니다.`,
  `\nPromise-based booking (scope honor): you can book the shared hardware below on the timetable, including a real GPU on another device: ${JSON.stringify(shared)}. A booking is a promise. `
    + `Use it only within the granted slot, finish the work before the slot ends and then report the result; Roundtable does not enforce or check the run or its end. If it overlaps a manual booking or another booking, the code makes it wait. `
    + `This scope needs no execution but needs durationMs.`) : '';
}
// Promise-based: any online shared hardware (another device's real GPU included). No executor is involved and the
// supervisor never enforces or verifies the end of use.
export function checkHonorResource(resource, p) {
  check(resource?.online && resource.shared === true, m('srvdevices.honor.onlineShared'), 409);
  check(Number.isSafeInteger(p.durationMs) && p.durationMs > 0 && p.durationMs <= 7 * 86400000, m('srvdevices.honor.needDuration'));
}
export const honorRequestFields = p => p.scope === 'honor' ? { mode: 'honor' } : {};
// Promise-based: while the hardware is still held the agent either continues under the same reservation (it said it started)
// or the return procedure (finish notice, confirmation) is running and the next request simply waits. 해당 없으면 null.
export function honorStage(plan, reservations) {
  if (plan.scope === 'honor' && reservations.some(r => ['running', 'uncertain'].includes(r.status)))
    return reservations.every(r => r.status === 'running' && r.honor?.state === 'in_use') ? 'ready' : 'waiting';
  return null;
}
// 에이전트가 이미 시작한 예약 아래에서 다음 요청을 이어 보낸다(새 시작 기록이 없다).
export function honorContinue(c, plan, delivery, session) {
  return c.store.transaction(() => {
    delivery.resourceGate = {
      scope: 'honor',
      reservationIds: [...plan.reservationIds],
      nodeId: c.nodeId,
      nativeId: session.nativeId,
      executionId: plan.usedBy,
      continuing: true
    };
    c.store.put('deliveries', delivery);
  });
}
// A promise-based request is not executor-verified: after the reply nothing is asserted, before sending the hardware must still be held.
export function honorAssertActive(c, delivery, session) {
  if (['succeeded', 'refused'].includes(delivery.status)) return;
  const held = c.actor(session), rows = c.scheduler.snapshot().reservations, honorGate = delivery.resourceGate;
  check(
    honorGate.nativeId === held.sessionId
      && honorGate.reservationIds.length > 0
      && honorGate.reservationIds.every(key => rows.some(
        r => r.id === key && r.sessionId === held.sessionId && r.nodeId === held.nodeId && ['running', 'uncertain'].includes(r.status)
      )),
    m('srvdevices.honor.holdUnknown'),
    409
  );
  return;
}
