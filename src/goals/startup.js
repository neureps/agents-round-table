// 서버가 올라올 때의 복구 절차(재시작): 열려 있던 전달·목표·세션을 자동 재전송 없이 보류·확인 대기로 옮긴다. 도메인 규칙은 goals와 agents의 restart-policy가 정하고, 이 모듈은 순서대로 부를 뿐이다.
// 저장소(core/store.js)는 도메인을 모르므로 이 처리기를 Store.recovery에 등록해 둔다: store.recover()는 이 함수를 부른다.
import { Store } from '../core/store.js';
import { id } from '../core/util.js';
import { recoveredSession } from '../agents/restart-policy.js';
import { expiredQuickGoalIds, recoveredDelivery, recoveredRunChanges } from './restart-policy.js';
import { recoverOwnedBinding } from './lifecycle/recover-binding.js';
import { normalizeLegacyQuietModes } from './quiet-v2.js';
import { transition } from './run-state.js';
import { m, setMsg } from '../../public/i18n/index.js';

export function recoverStore(store, now = Date.now(), { id: nextId = id } = {}) {
  store.transaction(() => {
    const recoveryId=nextId();
    for (const key of expiredQuickGoalIds(store.all('meta'), now)) store.db.prepare('DELETE FROM meta WHERE id=?').run(key);
    for (const original of store.all('deliveries')) {
      const delivery = recoveredDelivery(original);
      if (delivery) store.put('deliveries', delivery);
    }
    // 방해금지 v1을 걷어내며 닫을 카드가 없어진 전달·목표를 정리한다(일반 모드의 runless 불확실 규칙은 그대로).
    for (const d of store.all('deliveries')) if (d.status === 'uncertain' && !d.runId
      && ['work_order_review', 'work_order_scope_review'].includes(d.kind)) {
      d.status = 'abandoned';setMsg(d, 'reason', m('srverrors.startup.v1Closed'));store.put('deliveries', d);
    }
    for (const run of store.all('runs')) if (run.status === 'parked') {
      if (run.startedAt !== null && run.startedAt !== undefined) run.pausedAt ??= now;
      transition(run, 'paused');setMsg(run, 'reason', m('srverrors.startup.v1Paused'));store.put('runs', run);
    }
    for (const row of store.all('meta').filter(row => row.kind === 'conversation-message')) {
      if (row.status === 'queued') { row.status = 'held'; setMsg(row, 'reason', m('srverrors.restart.chatHeld')); store.put('meta', row); }
      else if (row.status === 'sending') { row.status = 'uncertain'; store.put('meta', row); }
    }
    const originalSessions=store.all('sessions');
    for (const session of originalSessions) store.put('sessions', recoverOwnedBinding(store,session,recoveredSession(session, { id: nextId }),recoveryId));
    normalizeLegacyQuietModes(store);      // 방해금지는 재시작 뒤에도 유지된다(옛 모양 데이터만 꺼진 것으로 읽는다)
    const deliveries = store.all('deliveries');
    for (const run of store.all('runs')) {
      for (const change of recoveredRunChanges(run, { deliveries, now, id: nextId })) store.put('runs', change);
    }
    store.event('recovery', { reason: 'active work held; no automatic redelivery' }, now);
  });
}

Store.recovery = recoverStore;

// 엔진 시작 절차(저장소 복구와 엔진 생성이 끝난 뒤, 서버가 요청을 받기 전): 데이터 폴더를 알리고 결정 기록 내보내기와 사양 내보내기 폴더를 켠다.
// 프로젝트 접수(WO-10b)의 확정 사양(spec.json)과 사람이 읽는 문서는 데이터 폴더의 projects/<id>/ 에 쓴다(저장소를 더럽히지 않는다). specExportDir를 정했을 때만 같은 문서를 그 폴더에도 내보낸다.
export const startup = {
  // 프로젝트별 고정 목표 번호: 지워져도 다시 쓰지 않도록 프로젝트에 마지막 번호를 둔다(project.runSeq).
  nextRunSeq(projectId) {
    const project = this.store.get('projects', projectId);
    if (!project) return undefined;
    const top = Math.max(project.runSeq || 0, ...this.store.peekWhere('runs', 'projectId', projectId).map(r => r.seq || 0)) + 1;
    project.runSeq = top;
    this.store.put('projects', project);
    return top;
  },
  backfillRunSeq() {
    const byProject = new Map();
    for (const run of this.store.peekAll('runs')) if (run.projectId && !run.seq) (byProject.get(run.projectId) || byProject.set(run.projectId, []).get(run.projectId)).push(run.id);
    if (!byProject.size) return 0;
    let filled = 0;
    this.store.transaction(() => {
      for (const [projectId, ids] of byProject) {
        const project = this.store.get('projects', projectId);
        if (!project) continue;
        let top = Math.max(project.runSeq || 0, ...this.store.peekWhere('runs', 'projectId', projectId).map(r => r.seq || 0));
        const rows = ids.map(id => this.store.get('runs', id)).sort((a, b) => (a.createdAt || 0) - (b.createdAt || 0) || (a.id < b.id ? -1 : 1));
        for (const run of rows) { run.seq = ++top;this.store.put('runs', run);filled++; }
        project.runSeq = top;
        this.store.put('projects', project);
      }
    });
    return filled;
  },
  start({ dataDir, specExportDir = null } = {}) {
    this.dataDir = dataDir;
    this.startDecisionRecords();
    this.backfillRunSeq();      // 번호 없는 옛 목표에 만든 순서대로 번호를 한 번 채운다
    this.intakeRecoverStale();      // 서버가 죽어 남은 접수 표시를 첫 요청보다 먼저 바로잡는다(조회가 대신 고치지 않는다, D33)
    this.specExportDir = specExportDir;
    return this;
  }
};
