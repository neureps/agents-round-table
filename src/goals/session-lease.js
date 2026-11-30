// 에이전트 사용 현황 한 곳(구조만: 지금은 읽기 전용 질의이고 빌리고 돌려주는 규칙은 C4에서 얹는다).
// 「이 에이전트를 지금 누가 쓰는가」를 이유 코드의 목록으로 답한다. 비어 있으면 쓸 수 있다.
//   state    : 세션 상태가 쓸 수 있는 상태(prepared·idle)가 아니다
//   running  : 진행 중 작업 등록부에 올라 있다(ignoreRunning이면 보지 않는다)
//   run      : 끝나지 않은 목표가 이 세션을 쓴다(allowedRunId의 목표는 제외)
//   delivery : 대기·실행 중이거나 불확실한 전달이 있다(allowQueuedChat이면 대기 중인 대화는 제외)
import { executionEnded } from './states.js';
import { reviveIfRestarted } from './delivery/pipeline.js';

const OPEN_DELIVERY = ['queued', 'waiting_for_binding', 'claimed', 'running', 'uncertain'];

export function sessionHolders(engine, session, { allowQueuedChat = false, allowedRunId = null, ignoreRunning = false } = {}) {
  const holders = [];
  session = reviveIfRestarted(engine, session);      // 재시작 표식만 있는 세션은 되살린다(결함 43)
  if (!['prepared', 'idle'].includes(session.state)) holders.push('state');
  if (!ignoreRunning && engine.running.has(session.id)) holders.push('running');
  if (engine.store.all('runs').some(r => r.id !== allowedRunId && !executionEnded(r.status) && engine.runSessionIds(r).includes(session.id))) holders.push('run');
  if (engine.store.where('deliveries', 'sessionId', session.id).some(d => OPEN_DELIVERY.includes(d.status) && !(allowQueuedChat && d.kind === 'user_chat' && d.status === 'queued'))) holders.push('delivery');
  return holders;
}
export const sessionFree = (engine, session, options) => sessionHolders(engine, session, options).length === 0;
