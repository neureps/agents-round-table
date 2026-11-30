// Codex CLI 전달의 작업 폴더 확인: 전달이 가리키는 목표·프로젝트·세션이 서로 맞는지, 세션의 폴더가 선택한 폴더와 같은지, 관리 작업 폴더라면 그 프로젝트의 것인지 본다.
// 돌려주는 값: 관리 작업 폴더인가(true면 git 저장소 검사를 건너뛴다). 맞지 않으면 409로 던진다. 발송 직전에 같은 확인을 다시 해서 결과가 그대로인지 본다.
import path from 'node:path';
import { realpathSync } from 'node:fs';
import { check } from '../core/util.js';
import { runSessionIds } from './run-sessions.js';
import { m } from '../../public/i18n/index.js';

export function verifyCodexWorkFolder(engine, session, delivery) {
  const run = delivery.runId ? engine.store.get('runs', delivery.runId) : null;
  check(!delivery.runId || run, m('srverrors.folder.goal'), 409);
  check(!run || runSessionIds(run).includes(session.id), m('srverrors.folder.agent'), 409);
  check(!run || !delivery.projectId || run.projectId === delivery.projectId, m('srverrors.folder.project'), 409);
  const projectId = run?.projectId || delivery.projectId;
  const project = projectId ? engine.store.get('projects', projectId) : null;
  check(!projectId || project, m('srverrors.folder.projectUnknown'), 409);
  check(!run || typeof run.cwd === 'string' && run.cwd.length > 0, m('srverrors.folder.goalFolder'), 409);
  const selected = run ? run.cwd : project?.intake?.folder;
  check(!selected || selected === session.cwd, m('srverrors.folder.leadFolder'), 409);
  if (!run && delivery.kind === 'intake' && project?.intake?.lead?.sessionId)
    check(project.intake.lead.sessionId === session.id, m('srverrors.folder.notLead'), 409);
  const cwd = path.resolve(session.cwd || '.');
  let actual = cwd;
  try { actual = realpathSync(cwd); } catch { /* A missing path under a registered root must still fail closed. */ }
  const roots = [...(engine.store.get('meta', 'managed-folder-roots')?.managedRoots || []),
    process.env.ROUNDTABLE_MANAGED_ROOT, project?.intake?.managedFolder?.root].filter(root => typeof root === 'string' && path.isAbsolute(root));
  const under = (folder, root) => folder === root || folder.startsWith(root + path.sep);
  const managed = roots.some(root => under(cwd, path.resolve(root)) || under(actual, path.resolve(root)));
  if (!managed) return false;
  check(project?.intake?.managedFolder, m('srverrors.folder.otherManaged'), 409);
  const folder = engine.managedFolderPath(projectId);
  check(folder === session.cwd && (!selected || selected === folder), m('srverrors.folder.mismatch'), 409);
  return true;
}
