// 접수 총괄이 작업 폴더 밖 파일을 읽으려다 거절됐을 때(2026-11-21 사용자 결정): 폴더 접근을 늘리지 않고, 사용자가 그 파일을 작업 폴더의 .roundtable/attachments/로 옮기게 한다.
// 흐름: 거절 감지(서버가 고정 선택지로 알림) → 「작업 폴더로 옮기기」(복사, git 저장소면 .git/info/exclude에 추가, 원본 경로·SHA 기록) → 「새로고침(다시 질문 만들기)」(복사한 파일을 반영해 이번 회차 질문을 다시 만든다).
// 복사만으로 회차를 자동으로 다시 보내지 않는다. 원본 경로는 서버 기록에만 있고 어떤 응답에도 나가지 않는다. 비밀 이름 파일·민감한 폴더의 파일은 거부한다.
import os from 'node:os';
import path from 'node:path';
import { constants } from 'node:fs';
import { lstat, mkdir, open, readFile, appendFile, stat, realpath, access } from 'node:fs/promises';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { check, id } from '../core/util.js';
import { writePrivateFile } from '../core/private-files.js';
import { sensitiveLocation, hiddenDirRefusal } from '../core/sensitive-paths.js';
import { cleanName, ATTACH_LIMITS } from './attachments.js';
import { sha256 as sha } from '../core/text.js';
import { isSecretName } from '../core/secret-rules.js';
import { hasIntakeRound, hasSuggestRequest } from './project-activity.js';
import { actorFrom } from '../core/actor.js';
import { require as requirePermission } from '../core/permissions.js';
import { m } from '../../public/i18n/index.js';
import { projectText } from '../core/reply-language.js';

export const OUTSIDE_DIR = '.roundtable/attachments';
const run = promisify(execFile);
export const isSecretFileName = name => isSecretName(String(name));
// 요청문·답에 사용자가 직접 적은 절대 경로(~ 펼침)만 후보로 본다: 총괄이 쓴 경로는 쓰지 않는다. 거절된 파일 이름과 같은 마지막 이름만 고른다.
export function candidatePaths(texts, name, home = os.homedir()) {
  const out = [];
  for (const text of texts) for (const m of String(text || '').matchAll(/(?:^|[\s"'`(<\[])((?:~|\/)[^\s"'`)>\]]+)/g)) {
    const raw = m[1].replace(/[.,;:]+$/, '');
    const abs = raw === '~' || raw.startsWith('~/') ? path.join(home, raw.slice(1)) : raw;
    if (path.isAbsolute(abs) && path.basename(abs) === name && !out.includes(abs)) out.push(abs);
  }
  return out;
}
// .git이 폴더이면 info/exclude를 직접, 파일(worktree·submodule)이면 `git rev-parse --git-path info/exclude`로 실제 경로를 찾는다. 찾지 못하면 null이고 호출한 쪽이 복사를 거부한다.
const hasGit = async folder => access(path.join(folder, '.git')).then(() => true, () => false);
async function excludeFileOf(folder) {
  try {
    const { stdout } = await run('git', ['-C', folder, 'rev-parse', '--git-path', 'info/exclude'], { timeout: 5000 });
    const file = stdout.trim();
    return file ? path.resolve(folder, file) : null;
  } catch { return null; }
}
async function addExclude(file) {
  await mkdir(path.dirname(file), { recursive: true });
  let current = '';
  try { current = await readFile(file, 'utf8'); } catch { /* 없으면 새로 만든다 */ }
  if (!current.split('\n').some(line => line.trim() === '.roundtable/' || line.trim() === '/.roundtable/')) await appendFile(file, `${current && !current.endsWith('\n') ? '\n' : ''}.roundtable/\n`);
}
async function readSource(file) {
  check(path.isAbsolute(file), m('srverrors.outside.sourcePath'));
  const info = await lstat(file).catch(() => null);
  check(info, m('srverrors.outside.sourceMissing'), 404);
  check(info.isFile() && !info.isSymbolicLink(), m('srverrors.outside.regularOnly'));
  check(info.size <= ATTACH_LIMITS.fileBytes, m('srverrors.outside.tooBig'), 413);
  check(!(await sensitiveLocation(file)) && !(await hiddenDirRefusal(file)), m('srverrors.outside.sensitive'), 403);      // 첨부 경로와 같은 목록·같은 검사(src/core/sensitive-paths.js)
  check(!isSecretFileName(path.basename(file)), m('srverrors.outside.secretName'), 403);
  const handle = await open(file, constants.O_RDONLY | constants.O_NOFOLLOW);
  try { const bytes = await handle.readFile();check(!bytes.includes(0), m('srverrors.outside.notText'));return bytes; } finally { await handle.close(); }
}

export const outsideFiles = {
  // 거절된 파일 이름마다 기록을 만든다(후보 경로는 사용자가 쓴 글에서만). 이미 있는 이름은 다시 만들지 않는다. intake.js가 회차 결과를 저장할 때 부른다.
  recordOutsideReads(project, denials) {
    const intake = project.intake, names = [...new Set((denials || []).map(d => d.target).filter(Boolean))].slice(0, 5);
    const texts = [intake.requirement, ...(intake.questions || []).map(q => q.answer)];
    intake.outsideReads ||= [];
    for (const name of names) {
      const safe = cleanName(name);
      if (!safe || intake.outsideReads.some(r => r.name === safe && r.status !== 'done')) continue;
      const paths = candidatePaths(texts, name);
      const rec = { id: id(), name: safe, round: intake.round, at: this.now(), status: 'denied', canMove: paths.length > 0 };
      intake.outsideReads.push(rec);
      // 원본 절대 경로는 프로젝트 기록(응답으로 나갈 수 있다) 밖의 서버 전용 meta에만 둔다.
      if (paths.length) this.store.put('meta', { id: `outside-read-path:${project.id}:${rec.id}`, kind: 'outside-read-path', projectId: project.id, recordId: rec.id, path: paths[0] });
    }
    intake.outsideReads = intake.outsideReads.slice(-10);
  },
  // 「작업 폴더로 옮기기」: 사용자가 누른 것만 한다(이 기기에서만).
  async moveOutsideFile(projectId, recordId, options = {}) {
    requirePermission(actorFrom(options), 'moveOutsideFile');
    check(!this.draining, m('srverrors.app.draining'), 409);
    const before = this.intakeOf(projectId), rec0 = (before.intake.outsideReads || []).find(r => r.id === recordId);
    check(rec0, m('srverrors.outside.recordMissing'), 404);
    const source = this.store.get('meta', `outside-read-path:${projectId}:${recordId}`)?.path;
    check(source, m('srverrors.outside.noPath'), 409);
    const folder = before.intake.folder;
    check(folder && path.isAbsolute(folder), m('srverrors.workFolder.unknown'), 409);
    const bytes = await readSource(source), digest = sha(bytes);
    const real = await realpath(folder), dir = path.join(real, '.roundtable', 'attachments');
    // git 저장소이면 제외 파일의 실제 위치를 먼저 찾는다: 찾지 못하면 제외되지 않은 채 복사하지 않고 거부한다.
    let exclude = null;
    if (await hasGit(real)) { exclude = await excludeFileOf(real);check(exclude, m('srverrors.outside.noExclude'), 409); }
    await mkdir(dir, { recursive: true, mode: 0o700 });
    const base = cleanName(rec0.name) || 'file', target = path.join(dir, base);
    check(path.dirname(target) === dir, m('srverrors.outside.fileName'));
    await writePrivateFile(target, bytes);
    if (exclude) await addExclude(exclude);
    const excluded = Boolean(exclude);
    return this.store.transaction(() => {
      const project = this.intakeOf(projectId), rec = (project.intake.outsideReads || []).find(r => r.id === recordId);
      check(rec, m('srverrors.outside.recordMissing'), 404);
      Object.assign(rec, { status: 'moved', movedAt: this.now(), movedRel: `${OUTSIDE_DIR}/${base}`, sha: digest, size: bytes.length, excluded, applied: false });
      this.store.put('projects', project);
      this.store.event('project.intake_outside_moved', { projectId, name: rec.name, size: bytes.length }, this.now());
      return project;
    });
  },
  // 원본이 바뀌었는지(SHA 비교). 자동으로 덮어쓰지 않고 화면에 알리기만 한다.
  async checkOutsideChanges(projectId) {
    const project = this.intakeOf(projectId), out = {};
    for (const rec of (project.intake.outsideReads || []).filter(r => r.status === 'moved')) {
      const source = this.store.get('meta', `outside-read-path:${projectId}:${rec.id}`)?.path;
      if (!source) continue;
      try { out[rec.id] = sha(await readSource(source)) !== rec.sha; } catch { out[rec.id] = null; }      // null: 원본을 읽을 수 없다
    }
    return out;
  },
  // 이번 회차 질문을 다시 만든다(사용자가 「새로고침」을 누른 것). 이번 회차의 열린 질문과 초안은 새로 만든 질문으로 바뀐다. 복사한 파일은 프롬프트에 안내된다.
  regenerateIntakeRound(projectId) {
    check(!this.draining, m('srverrors.app.draining'), 409);
    check(!hasIntakeRound(this, projectId), m('srverrors.outside.roundPreparing'), 409);
    const project = this.intakeOf(projectId);
    check(project.intake.status === 'waiting', m('srverrors.outside.notNow'), 409);
    check(!hasSuggestRequest(this, projectId) && !project.intake.questions.some(q => q.suggesting), m('srverrors.outside.suggesting'), 409);
    const moved = (project.intake.outsideReads || []).filter(r => r.status === 'moved' && !r.applied);
    check(moved.length, m('srverrors.outside.noNewFiles'), 409);
    const round = project.intake.round;
    project.intake.questions = project.intake.questions.filter(q => !(q.status === 'open' && (q.round ?? 0) === round));
    project.intake.round = Math.max(0, round - 1);
    project.intake.attempts = 0;
    for (const rec of moved) rec.applied = true;
    this.store.put('projects', project);
    this.store.event('project.intake_round_regenerated', { projectId, round }, this.now());
    this.intakeRound(projectId);
    return this.store.get('projects', projectId);
  },
  // 프롬프트에 넣는 안내: 작업 폴더 안에 옮겨 둔 참고 파일 목록(경로는 작업 폴더 기준 상대 경로).
  // project를 받지 못하면 같은 기록(id)을 가진 프로젝트를 찾아 언어를 정한다.
  movedFilesBlock(intake, project = null) {
    const files = (intake.outsideReads || []).filter(r => r.status === 'moved');
    if (!files.length) return '';
    const owner = project ?? this.store?.peekAll('projects').find(p => p.intake?.outsideReads?.some(r => r.id === files[0].id)), say = (korean, english) => projectText(owner, korean, english);
    return `\n\n${say('작업 폴더로 옮겨 둔 참고 파일(읽기 전용으로 읽으세요)', 'Reference files moved into the work folder (read them read-only)')}:\n${files.map(r => `- ${r.movedRel} (${say('원래 이름', 'original name')} ${r.name})`).join('\n')}`;
  }
};
// 화면·상태 응답용 요약: 원본 경로는 내지 않는다.
export const outsideReadsView = intake => (intake?.outsideReads || []).map(r => ({ id: r.id, name: r.name, round: r.round, status: r.status, canMove: r.canMove === true,
  movedAt: r.movedAt ?? null, movedRel: r.movedRel ?? null, size: r.size ?? null, applied: r.applied === true, excluded: r.excluded === true }));
