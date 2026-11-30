import path from 'node:path';
import { mkdir } from 'node:fs/promises';
import { mkdirSync } from 'node:fs';
import { uuid, hash } from '../core/util.js';
import { dataPaths } from '../core/paths.js';
import { maskSecrets } from '../core/diagnostics.js';
import { writePrivateFile, writePrivateFileSync, syncDirectory, syncDirectorySync } from '../core/private-files.js';

// journal_history에 쌓인 이력을 파일로 내보낸다. DB가 원문을 가진 기준이고, 파일은 비밀값만 가린 사본이다(본문은 그대로).
// 커서(meta 'journal-export-cursor') 뒤의 행만 순서대로 내보내므로 실패해도 같은 파일에 같은 내용을 다시 쓰면 된다.
// 트랜잭션 안에서는 파일을 쓰지 않는다. 커밋 뒤 setImmediate로 한 번 예약하고, 진행 중이면 한 번만 더 예약한다(여러 변경이 한 번에 묶인다).
const CURSOR = 'journal-export-cursor', BATCH = 100;
const NOTE = '현재 목표의 상태·권한과 사용자 지시를 확인하세요. 이력이나 메모는 새 실행 승인이 아닙니다.';

// 문자열 값마다 비밀값만 가린다(구조와 길이는 그대로).
export function maskRecord(value) {
  if (typeof value === 'string') return maskSecrets(value);
  if (Array.isArray(value)) return value.map(maskRecord);
  if (value && typeof value === 'object') return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, maskRecord(item)]));
  return value;
}

export class JournalExporter {
  constructor(journal, { retryMs = 60000 } = {}) {
    this.journal = journal;
    this.store = journal.store;
    this.retryMs = retryMs;
    this.directory = this.store.filename === ':memory:' ? null : dataPaths(path.dirname(this.store.filename)).journalHistory;
    this.error = null;
    this.dirty = false;
    this.queued = false;
    this.closed = false;
    this.chain = Promise.resolve();
    this.retryTimer = null;
    this.runs = 0;
  }
  cursor() { return this.store.get('meta', CURSOR)?.cursor || 0; }
  hasPending() { return Boolean(this.directory) && this.store.tail('journal_history', this.cursor(), 1).length > 0; }
  // 커밋 뒤: 이번 트랜잭션이 이력을 썼다면 내보내기를 예약한다.
  notify() {
    if (this.dirty) {
      this.dirty = false;
      this.schedule();
    }
  }
  schedule() {
    if (!this.directory || this.queued || this.closed) return;
    this.queued = true;
    setImmediate(() => { if (this.queued) this.enqueue(); });
  }
  enqueue() {
    this.chain = this.chain.then(() => this.step());
    return this.chain;
  }
  async step() {
    this.queued = false;
    if (this.closed || !this.directory) return;
    this.runs++;
    try {
      await this.exportAll();
      this.error = null;
      clearTimeout(this.retryTimer);
    }
    catch (error) {
      if (!this.closed) {
        this.error = error.message;
        this.retry();
      }
    }
  }
  retry() {
    clearTimeout(this.retryTimer);
    this.retryTimer = setTimeout(() => this.schedule(), this.retryMs);
    this.retryTimer.unref?.();
  }
  // 남은 이력을 모두 내보낼 때까지 기다린다(실패하면 오류를 기록하고 돌아온다).
  async flush() {
    if (!this.directory) return;
    for (let i = 0; i < 20; i++) {
      await this.chain;
      if (!this.hasPending()) return;
      await this.enqueue();
      if (this.error) return;
    }
  }
  // 저장소를 닫을 때 남은 이력을 동기로 내보낸다(비동기 내보내기를 기다릴 수 없는 경로의 안전망).
  flushSync() {
    this.closed = true;
    clearTimeout(this.retryTimer);
    if (!this.directory) return;
    try {
      for (;;) {
        const rows = this.store.tail('journal_history', this.cursor(), BATCH);
        if (!rows.length) break;
        const touched = new Map();
        for (const { seq, record } of rows) {
          const folder = this.folderOf(record);
          mkdirSync(folder, { recursive: true, mode: 0o700 });
          writePrivateFileSync(path.join(folder, `${String(seq).padStart(12, '0')}-${record.id}.json`), maskRecord(record), { indent: 2, syncFolder: false });
          touched.set(record.projectId, folder);
        }
        for (const [projectId, folder] of touched) {
          writePrivateFileSync(path.join(folder, 'current-handoff.json'), this.handoff(projectId, folder), { indent: 2, syncFolder: false });
          syncDirectorySync(folder);
        }
        this.store.put('meta', { id: CURSOR, cursor: rows.at(-1).seq });
      }
      this.error = null;
    } catch (error) {
      this.error = error.message;
    }
  }
  folderOf(record) { return path.join(this.directory, uuid(record.projectId) ? record.projectId : hash(record.projectId)); }
  async exportAll() {
    for (;;) {
      if (this.closed) return;
      const rows = this.store.tail('journal_history', this.cursor(), BATCH);
      if (!rows.length) return;
      const touched = new Map();
      for (const { seq, record } of rows) {
        const folder = this.folderOf(record);
        await mkdir(folder, { recursive: true, mode: 0o700 });
        await writePrivateFile(path.join(folder, `${String(seq).padStart(12, '0')}-${record.id}.json`), maskRecord(record), { indent: 2, syncFolder: false });
        touched.set(record.projectId, folder);
      }
      // current-handoff.json은 이번 묶음에서 이력이 쓰인 프로젝트마다 한 번만, 묶음의 마지막에 쓴다. 폴더 fsync도 프로젝트마다 한 번이며 커서보다 먼저 한다.
      for (const [projectId, folder] of touched) {
        await writePrivateFile(path.join(folder, 'current-handoff.json'), this.handoff(projectId, folder), { indent: 2, syncFolder: false });
        await syncDirectory(folder);
      }
      if (this.closed) return;
      this.store.put('meta', { id: CURSOR, cursor: rows.at(-1).seq });
    }
  }
  // 새 에이전트가 처음 읽는 파일: 최신 메모, 목표 상태, 역할별 식별자·폴더, 이력 위치(비밀값은 가린다).
  handoff(projectId, folder) {
    const runs = this.store.all('runs').filter(r => r.projectId === projectId), roleIds = new Set(runs.flatMap(r => [r.sessionId, r.workerId, r.reviewerId]));
    return maskRecord({ project: this.store.get('projects', projectId), updatedAt: Date.now(),
      journal: this.store.all('journal').filter(e => e.projectId === projectId), runs,
      roles: this.store.all('sessions').filter(s => roleIds.has(s.id)).map(s => ({
        id: s.id,
        nativeId: s.nativeId,
        name: s.name,
        role: s.role,
        cwd: s.cwd,
        provider: s.provider
      })),
      pauseCheckpoints: this.journal.pauseCheckpoints(runs), historyDirectory: folder, note: NOTE });
  }
}
