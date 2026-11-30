import { id } from '../core/util.js';
import { Store } from '../core/store.js';
import { JournalExporter } from './exporter.js';
import '../goals/startup.js';      // Store.recovery(재시작 복구 처리기)를 등록한다

// 프로젝트 저널의 기록 규칙. 목표(runs)와 발송·회신(deliveries)이 바뀔 때마다 같은 DB 트랜잭션 안에서 journal_history에 스냅샷을 남기고,
// 프로젝트 화면의 저널 항목(journal)을 갱신한다. 파일로 내보내는 일은 exporter.js가 트랜잭션 밖에서 비동기로 한다.
// Store는 저널을 모른다. Store가 보내는 change(변경)·committed(커밋)·closing(닫기) 알림만 구독한다.
const journals = new WeakMap();
// 저장소마다 저널을 하나만 붙인다(Engine이 만들 때와 서버가 시작할 때 같은 것을 돌려준다).
export function attachJournal(store, options) {
  let journal = journals.get(store);
  if (!journal) {
    journal = new Journal(store, options);
    journals.set(store, journal);
  }
  return journal;
}
export const journalOf = attachJournal;
// 서버가 저장소를 여는 순서: 저널을 먼저 붙인 뒤 복구한다. 재시작 복구가 바꾼 목표·발송도 프로젝트 이력에 남기 위해서다.
export function openJournaledStore(file) {
  const store = new Store(file);
  attachJournal(store);
  store.recover();
  return store;
}

// 일시정지를 확정한 시점에 각 에이전트가 어디서 멈췄는지(요약만, 요청 본문과 비밀값 없음).
export function pauseCheckpoints(runs) {
  return runs.filter(r => r.pauseCheckpoint).map(r => ({
    runId: r.id,
    goal: r.goal,
    status: r.status,
    projectPause: r.projectPause || null,
    checkpoint: r.pauseCheckpoint
  }));
}

export class Journal {
  constructor(store, { retryMs } = {}) {
    this.store = store;
    this.exporter = new JournalExporter(this, { retryMs });
    store.watch(['runs', 'deliveries']);
    store.on('change', change => this.record(change));
    store.on('committed', () => this.exporter.notify());
    store.on('closing', () => this.exporter.flushSync());
    this.exporter.schedule();      // 이전 실행에서 내보내지 못한 이력이 있으면 이어서 내보낸다
  }
  get directory() { return this.exporter.directory; }
  set directory(value) { this.exporter.directory = value; }
  get error() { return this.exporter.error; }
  status() { return { directory: this.directory, error: this.error }; }
  flush() { return this.exporter.flush(); }
  pauseCheckpoints(runs) { return pauseCheckpoints(runs); }

  // 이력 한 줄을 같은 트랜잭션 안에서 남기고 내보낼 것이 생겼다고 표시한다.
  history(record) {
    this.store.put('journal_history', { id: id(), at: Date.now(), ...record });
    this.exporter.dirty = true;
  }
  record({ table, previous, next }) {
    if (table === 'runs') {
      if (next.projectId && JSON.stringify(previous) !== JSON.stringify(next))
        this.history({ projectId: next.projectId, entryId: 'run:' + next.id, action: 'run_snapshot', run: next });
      this.syncRun(next);
    }
    if (table === 'deliveries') {
      const run = typeof next.runId === 'string' ? this.store.get('runs', next.runId) : null;
      if (run?.projectId && JSON.stringify(previous) !== JSON.stringify(next))
        this.history({ projectId: run.projectId, entryId: 'run:' + run.id, action: 'delivery_updated', delivery: next });
    }
  }
  save(entry, action, context) {
    return this.store.transaction(() => {
      this.store.put('journal', entry);
      this.history({ entryId: entry.id, projectId: entry.projectId, action, entry, context });
      this.store.event('journal.changed', { projectId: entry.projectId, entryId: entry.id });
      return entry;
    });
  }
  // 목표의 진행 상황을 프로젝트 저널 항목에 반영한다(바뀐 것이 없으면 아무것도 쓰지 않는다).
  syncRun(run) {
    if (!run.projectId) return;
    const key = 'run:' + run.id, old = this.store.get('journal', key);
    const progress = { status: run.status, reason: run.reason, iteration: run.iteration,
      criteria: (run.criteria || []).map(c => ({ label: c.label, status: c.status })) };
    if (old && JSON.stringify(old.progress) === JSON.stringify(progress) && old.runGoal === run.goal) return;
    const roles = [
      run.sessionId,
      run.workerId,
      run.reviewerId
    ]
      .filter(Boolean).map(sessionKey => {
        const session = this.store.get('sessions', sessionKey);
        return session && { id: session.id, name: session.name, nativeId: session.nativeId, role: session.role, cwd: session.cwd };
      });
    this.save({ ...old, id: key, projectId: run.projectId, runId: run.id,
      title: old?.title || (run.goal || '').split('\n')[0].slice(0, 160), notes: old?.notes || '',
      runGoal: run.goal, progress, status: old?.status || 'in_progress', archived: old?.archived || false,
      createdAt: old?.createdAt || Date.now(), updatedAt: Date.now(), revision: (old?.revision || 0) + 1 }, 'run_updated', { run, roles });
  }
  // 서버를 시작할 때: 저널이 없던 기존 목표를 가져오고, 기존 발송·회신을 이력으로 한 번만 가져온 뒤 모두 내보낸다.
  async startup() {
    for (const run of this.store.all('runs')) if (!this.store.get('journal', 'run:' + run.id)) this.syncRun(run);
    if (!this.store.get('meta', 'journal-deliveries-imported')) this.store.transaction(() => {
      // 복구가 이미 이력으로 남긴 발송(delivery_updated)은 같은 내용을 한 번 더 가져오지 않는다.
      const updates = this.store.all('journal_history').filter(entry => entry.action === 'delivery_updated');
      const recorded = new Map(updates.map(entry => [entry.delivery.id, JSON.stringify(entry.delivery)]));
      for (const delivery of this.store.all('deliveries')) {
        const run = this.store.get('runs', delivery.runId);
        if (recorded.get(delivery.id) === JSON.stringify(delivery)) continue;
        if (run?.projectId)
          this.history({ id: 'import-' + delivery.id, projectId: run.projectId, entryId: 'run:' + run.id, action: 'delivery_imported', delivery });
      }
      this.store.put('meta', { id: 'journal-deliveries-imported', done: true });
    });
    await this.flush();
  }
}
