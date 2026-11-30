import { sendReadOnly } from './delivery/pipeline.js';
// 한 번 묻고 끝나는 읽기 전용 모델 호출의 공통 부분: 보내기(진행 중 등록·스트림·세션 연결 UUID 반영)와 닫기(전달 기록 쓰기·스트림 닫기·대화 대기열 비우기).
// 전달 행 만들기와 저장(트랜잭션 안에서 다른 것도 같이 쓰는 곳이 있다), 회신 해석, 실패 처리는 호출하는 쪽이 한다.
// 재시작 처리(restart-policy)가 이 종류의 전달을 따로 알아야 하는 목록은 ONE_SHOT_KINDS 한 곳에 둔다.

// 서버가 도중에 죽으면 재시작 때 「확인하지 못한 채」 닫는(abandoned) 보조 전달의 종류. restart-policy가 이 목록을 쓴다.
export const ONE_SHOT_KINDS = Object.freeze(['handoff_summary', 'intake_suggest', 'intake', 'intake_goals', 'autopilot_next', 'title_backfill', 'card_cleanup', 'chat_bundle', 'chat_check']);

export const oneShot = {
  // 보내고 기다린다. 돌려주는 값: 결과(보냈는지 알 수 없으면 null).
  //   delivery: 이미 저장한 전달 행, sent: 실제로 보낼 모양(기억 문맥을 붙인 것, 없으면 delivery), session: 보낼 세션
  //   stream: 현황창에 「supervisor」 항목을 남길 때의 요약 글(없으면 스트림을 쓰지 않는다)
  //   bind: 회신의 앱 스레드 UUID를 이 세션에 연결할지(identity 이벤트)
  //   running: 진행 중 등록부에 넣을 항목의 나머지(runId·kind·projectId)
  async oneShotSend({ delivery, sent = delivery, session, controller, timeoutMs, stream = null, bind = null, running, options = {}, restoreRunning = false }) {
    if (stream) this.recordStream(delivery.id, { type: 'supervisor', subtype: delivery.kind, summary: stream, text: delivery.body || '' });
    const onEvent = stream || bind ? event => {
      if (stream && event.kind === 'stream') this.recordStream(delivery.id, event.entry);
      if (bind && event.kind === 'identity') this.intakeBind(session.id, event.nativeId);
    } : undefined;
    const pending = sendReadOnly(this, session, sent, { signal: controller.signal, timeoutMs, ...options, ...(onEvent ? { onEvent } : {}) });
    const prior = restoreRunning ? this.running.get(session.id) : null;      // 같은 작업 안에서 보내는 형식 수정 요청은 끝나고 앞의 진행 표시를 되돌린다
    const mine = { controller, promise: pending.catch(() => {}), sessionId: session.id, deliveryId: delivery.id, ...running };
    this.running.set(session.id, mine);
    let result = null;
    try {
      result = await pending;
    } catch {
      result = null;      // 보냈는지 알 수 없다
    } finally {
      // 앞의 진행 표시는 아직 내 표시가 그대로일 때만 되돌린다. 그동안 원래 작업이 끝나 표시를 지웠다면(D4) 끝난 작업을 되살리지 않는다.
      if (prior && this.running.get(session.id) === mine) this.running.set(session.id, prior);
      else if (this.running.get(session.id) === mine) this.running.delete(session.id);
    }
    return result;
  },
  // 전달 기록을 닫는다: fields를 덮어쓰고 actualModel을 채운 뒤 저장하고, 스트림을 닫고(stream), 대화 대기열을 비운다(drain). 둘 다 쓰지 않는 호출도 있다. 돌려주는 값: 기록.
  oneShotClose(delivery, fields, { result = null, stream = true, drain = true, diagnostic = false } = {}) {
    const record = this.store.get('deliveries', delivery.id);
    Object.assign(record, fields);
    record.actualModel = result?.actualModel ?? null;
    if (diagnostic) record.diagnostic = diagnostic(result);
    this.store.put('deliveries', record);
    if (stream) this.finishStream(delivery.id, record);
    if (drain) this.drainProjectChatQueue();
    return record;
  }
};
