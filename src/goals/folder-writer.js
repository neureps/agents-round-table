// 같은 작업 폴더를 쓰는 목표가 동시에 파일을 고치지 않게 한다(2026-11-30 운영: 두 목표의 작업이 한 폴더에서 같이 돌았다).
// 쓰는 요청(작업·리마인드)은 ① 같은 폴더의 다른 목표가 지금 쓰는 요청을 돌리고 있거나 ② 먼저 만든 다른 목표가 진행 중이면 대기한다.
// 사용자 확인·결정, 일시정지, 막힘, 감시 중인 목표는 진행 중이 아니다. 서로 기다리는 일은 없다: ①은 요청이 끝나면 풀리고, ②는 만든 순서라 한쪽만 기다린다.
import path from 'node:path';
import { m, setMsg } from '../../public/i18n/index.js';
import { closeFolderWait } from './run-state.js';
import { heldByProjectPause } from './run-lifecycle.js';

const WRITES = new Set(['work', 'nudge']);
const GOING = new Set(['ready', 'waiting_result', 'evaluating', 'waiting_review', 'pausing']);
export function folderBlocker(engine, run, delivery) {
  if (!WRITES.has(delivery.kind) || !run.cwd) return null;
  const where = path.resolve(run.cwd), same = other => Boolean(other) && other.id !== run.id && Boolean(other.cwd) && path.resolve(other.cwd) === where;      // 프로젝트와 상관없이 같은 폴더를 본다
  for (const busy of engine.store.peekWhere('deliveries', 'status', ['claimed', 'running'])) {
    if (!WRITES.has(busy.kind) || !busy.runId) continue;
    const other = engine.store.peek('runs', busy.runId);
    if (same(other)) return other;
  }
  return engine.store.peekWhere('runs', 'status', [...GOING]).find(other => same(other) && other.startedAt != null && !other.projectPause && (other.createdAt || 0) < (run.createdAt || 0)
    && !heldByProjectPause(engine.store.peek('projects', other.projectId), other)) || null;      // 일시정지한 프로젝트에서 기다리기만 하는 목표는 막지 않는다
}
// 다른 목표를 기다리는 동안의 이유: 다른 프로젝트의 목표면 프로젝트 이름을 함께 적는다.
function waitReason(engine, run, blocker) {
  const title = String(blocker.title || blocker.goal || '').split('\n')[0].slice(0, 40);
  const other = blocker.projectId && blocker.projectId !== run.projectId && engine.store.peek('projects', blocker.projectId);
  return other ? m('srverrors.run.folderWaitOther', String(other.name || '').slice(0, 40), title) : m('srverrors.run.folderWait', title);
}
export const folderWriter = {
  // 이 요청이 지금 기다려야 하는 목표(없으면 null). 읽기 전용 에이전트에게 가는 요청은 파일을 고치지 않는다.
  folderBusy(run, delivery) {
    return this.store.get('sessions', delivery.sessionId)?.mode === 'read-only' ? null : folderBlocker(this, run, delivery);
  },
  // 대기해야 하면 true. 기다린 시간은 시간 한도에 넣지 않고(사용자·자원을 기다린 시간처럼), 이유를 목표에 보인다.
  holdForFolder(runId, deliveryId) {
    const run = this.store.get('runs', runId), delivery = this.store.get('deliveries', deliveryId);
    if (!run || !delivery) return false;
    const blocker = this.folderBusy(run, delivery);
    if (!blocker) {
      if (run.folderWait) {
        closeFolderWait(run, this.now());setMsg(run, 'reason', m('srverrors.run.folderResumed'));this.store.put('runs', run);
      }
      return false;
    }
    if (run.folderWait !== blocker.id) {
      if (run.startedAt != null) run.folderWaitSince ??= this.now();      // 폴더를 기다린 시간은 사용자를 기다린 시간과 따로 잰다(둘이 같은 칸을 쓰면 구간이 먼저 닫혔다)
      run.folderWait = blocker.id;
      setMsg(run, 'reason', waitReason(this, run, blocker));
      this.store.put('runs', run);
      this.store.event('run.folder_wait', { runId: run.id, blockerId: blocker.id, deliveryId }, this.now());
    }
    return true;
  }
};
