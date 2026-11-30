// 9) 목표 시작·끝 체크포인트: git 폴더면 새 파일까지 담은 스냅샷 커밋을 숨은 ref(refs/roundtable/checkpoints/<프로젝트>/<목표>/start|end)에 보관하고 변경 해시를 남긴다.
// git이 아니면 파일 목록·크기·mtime 해시만 남긴다(되살릴 내용은 없다). 끝 상태와 비교해 변경이 없는지도 본다.
// 되살리기(사람이 직접): git show <ref>:<파일>  또는  git checkout <ref> -- <파일>
import { mkdtemp, readdir, rm, stat } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { execute } from '../../agents/process.js';
import { quietRunning } from '../quiet-v2.js';
import { sha256 as sha } from '../../core/text.js';
import { GIT_TIMEOUT_MS, GIT_MAX_BYTES, SNAPSHOT_MAX_ROWS, SNAPSHOT_MAX_DEPTH } from './constants.js';

// ---------- 체크포인트(9) ----------
export const git = (cwd, args) => gitWith(execute, cwd, args);
// git 한 번: 성공이면 출력, git이 아니거나 실패(code≠0)면 null, 시간 초과·실행 실패(code null)면 undefined(「모름」).
async function gitWith(exec, cwd, args, env) {
  const r = await exec('git', args, { cwd, timeoutMs: GIT_TIMEOUT_MS, maxBytes: GIT_MAX_BYTES, ...(env ? { env } : {}) });
  if (r.code === null || r.code === undefined) return undefined;
  return r.code === 0 ? r.stdout.trim() : null;
}
async function fileStateHash(root) {
  const rows = [];
  const walk = async (dir, depth) => {
    if (rows.length > SNAPSHOT_MAX_ROWS || depth > SNAPSHOT_MAX_DEPTH) return;
    for (const entry of await readdir(dir, { withFileTypes: true }).catch(() => [])) {
      if (['.git', 'node_modules'].includes(entry.name)) continue;
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) await walk(full, depth + 1);
      else if (entry.isFile()) { const s = await stat(full).catch(() => null);if (s) rows.push(`${path.relative(root, full)}|${s.size}|${Math.floor(s.mtimeMs)}`); }
    }
  };
  await walk(root, 0);
  return sha(rows.sort().join('\n'));
}
// 스냅샷에 담지 않는 것: 설치 폴더와 흔한 비밀 파일(.gitignore에 없어도). 로컬 저장소 안이지만 ref를 통째로 내보내는 일(mirror push)에 대비한다.
const SKIP = ['**/node_modules/**', '**/.env', '**/.env.*', '**/*.pem', '**/*.key', '**/*.p12', '**/id_rsa*', '**/id_ed25519*'].map(pattern => `:(exclude,glob)${pattern}`);
export const CHECKPOINT_GOALS = 20;      // 프로젝트마다 최근 목표 20개의 시작·끝만 남긴다
// 작업 트리 전체(추적하지 않는 파일 포함, .gitignore는 따름)의 스냅샷 커밋. 사용자의 index·작업 트리·HEAD는 건드리지 않는다: 임시 index 파일에만 담는다.
// 바뀐 것이 없으면 HEAD를 그대로 돌려준다. 못 만들면 null.
async function snapshot(exec, folder, head) {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'roundtable-checkpoint-'));
  const env = { ...process.env, GIT_INDEX_FILE: path.join(dir, 'index'), GIT_AUTHOR_NAME: 'Agent Roundtable', GIT_AUTHOR_EMAIL: 'roundtable@localhost', GIT_COMMITTER_NAME: 'Agent Roundtable', GIT_COMMITTER_EMAIL: 'roundtable@localhost' };
  const run = args => gitWith(exec, folder, args, env);
  try {
    if (head && await run(['read-tree', head]) !== '') return null;
    if (await run(['add', '-A', '--', '.', ...SKIP]) === null) return null;
    const tree = await run(['write-tree']);
    if (!tree) return null;
    if (head && tree === await run(['rev-parse', `${head}^{tree}`])) return head;
    return await run(['commit-tree', tree, ...(head ? ['-p', head] : []), '-m', 'Agent Roundtable checkpoint']) || null;
  } finally { await rm(dir, { recursive: true, force: true }); }
}
// 체크포인트의 스냅샷을 숨은 ref에 보관하고 오래된 목표의 것을 정리한다. 보관한 ref 이름 또는 null.
export async function keepCheckpoint(folder, point, { projectId, runId, at }, { exec = execute } = {}) {
  const safe = value => /^[A-Za-z0-9._-]{1,80}$/.test(String(value || '')) && !String(value).includes('..');
  if (point?.kind !== 'git' || !point.snapshot || !safe(projectId) || !safe(runId) || !['start', 'end'].includes(at)) return null;
  const run = args => gitWith(exec, folder, args), root = `refs/roundtable/checkpoints/${projectId}`, ref = `${root}/${runId}/${at}`;
  if (await run(['update-ref', ref, point.snapshot]) !== '') return null;
  const listed = await run(['for-each-ref', '--sort=-refname', '--format=%(refname)%09%(committerdate:unix)', `${root}/`]);
  const goals = new Map();
  for (const line of String(listed || '').split('\n').filter(Boolean)) {
    const [name, date] = line.split('\t'), goal = name.slice(root.length + 1).split('/')[0];
    const row = goals.get(goal) || { names: [], date: 0 };
    row.names.push(name);row.date = Math.max(row.date, Number(date) || 0);goals.set(goal, row);
  }
  // 가장 새 목표부터: 커밋 시각, 같으면 방금 쓴 목표와 이름 역순.
  const ordered = [...goals.entries()].sort(([a, x], [b, y]) => (b === runId) - (a === runId) || y.date - x.date || b.localeCompare(a));
  for (const [, row] of ordered.slice(CHECKPOINT_GOALS)) for (const name of row.names) await run(['update-ref', '-d', name]);
  return ref;
}
// 목표 시작 전 상태 표지: git이면 stash create 결과(없으면 HEAD)와 변경 전체의 해시, 아니면 파일 목록·크기·mtime 해시.
export async function takeCheckpoint(folder, { exec = execute } = {}) {
  if (!folder) return null;
  const git = (cwd, args) => gitWith(exec, cwd, args);
  const inside = await git(folder, ['rev-parse', '--is-inside-work-tree']);
  if (inside === undefined) return null;      // 시간 초과: 체크포인트 없음(무진척 판정에서는 「모름」)
  if (inside === 'true') {
    const head = await git(folder, ['rev-parse', '--verify', '-q', 'HEAD']);
    const status = await git(folder, ['status', '--porcelain']), diff = await git(folder, ['diff', 'HEAD']);
    if ([head, status, diff].includes(undefined)) return null;
    const kept = await snapshot(exec, folder, head).catch(() => null);
    // fsId: git이 무시하는 폴더(.local 등)까지 포함한 파일 목록·크기·mtime 해시. 에이전트가 무시된 폴더에 쓴 산출물도 「변경」으로 잡는다.
    return { kind: 'git', ref: kept || head || 'none', ...(kept ? { snapshot: kept } : {}), head: head || 'none', stateId: sha(`${head}\n${status || ''}\n${diff || ''}`), fsId: (await fileStateHash(folder).catch(() => null)) || undefined };
  }
  const hash = await fileStateHash(folder);
  return { kind: 'files', ref: `files:${hash.slice(0, 16)}`, stateId: hash };
}
export const quietCheckpointRef = run => run?.quietCheckpoint?.ref || null;


export const quietCheckpoint = {
  // 목표 시작 체크포인트: 목표를 만들기 전에 재고(quietTakeCheckpoint), 만든 뒤 붙인다(quietAttachCheckpoint). 못 쟀으면 null(체크포인트 없음).
  async quietTakeCheckpoint(project) {
    return quietRunning(project) ? takeCheckpoint(project.intake?.folder).catch(() => null) : null;
  },
  // 목표 갱신은 저장소 트랜잭션 안의 읽기-수정-쓰기로 한다(다른 필드 갱신과 같은 방식): 읽은 뒤 다른 쪽이 바꾼 필드를 되돌리지 않는다.
  quietAttachCheckpoint(runId, point) {
    if (!point) return null;
    const attached = this.store.transaction(() => {
      const cur = this.store.get('runs', runId);
      if (!cur || cur.quietCheckpoint) return cur?.quietCheckpoint || null;
      cur.quietCheckpoint = { ...point, at: this.now() };
      this.store.put('runs', cur);
      return cur.quietCheckpoint;
    });
    // 스냅샷을 ref에 보관한다(이름에 목표 번호가 필요해 목표를 만든 뒤다). 실패해도 목표는 이어 간다.
    if (attached?.snapshot) this.guardJob(`keep:${runId}`, () => this.quietKeepCheckpoint(runId, attached, 'start'));
    return attached;
  },
  async quietKeepCheckpoint(runId, point, at) {
    const run = this.store.get('runs', runId), project = run?.projectId && this.store.get('projects', run.projectId);
    const ref = await keepCheckpoint(project?.intake?.folder, point, { projectId: run?.projectId, runId, at }).catch(() => null);
    if (ref) this.store.transaction(() => {
      const cur = this.store.get('runs', runId);
      if (!cur) return;
      cur.checkpointRefs = { ...(cur.checkpointRefs || {}), [at]: ref };this.store.put('runs', cur);
    });
    return ref;
  },
  async quietCheckpointStart(runId) {
    const run = this.store.get('runs', runId), project = run?.projectId && this.store.get('projects', run.projectId);
    if (!run || !quietRunning(project)) return null;
    return this.quietAttachCheckpoint(runId, await this.quietTakeCheckpoint(project));
  }
};
