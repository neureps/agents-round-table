// Owner-approved private root. No arbitrary path is accepted from public requests.
import path from 'node:path';
import { randomBytes } from 'node:crypto';
import { lstatSync, realpathSync, mkdirSync, openSync, writeFileSync, readFileSync, closeSync, fsyncSync } from 'node:fs';
import { check } from '../core/util.js';
import { m } from '../../public/i18n/index.js';
const identity = stat => `${stat.dev}:${stat.ino}`;
const secret = () => randomBytes(24).toString('hex');
const fail = () => check(false, m('srverrors.managed.state'), 409);
function rootOf(engine) {
  const root = process.env.ROUNDTABLE_MANAGED_ROOT;
  check(root && path.isAbsolute(root), m('srverrors.managed.notSet'), 409);
  const resolved = path.resolve(root);
  let stat;
  try { stat = lstatSync(resolved); check(!stat.isSymbolicLink() && stat.isDirectory() && realpathSync(resolved) === resolved, m('srverrors.managed.rootPathChanged'), 409); }
  catch { fail(); }
  check((stat.mode & 0o077) === 0 && (typeof process.getuid !== 'function' || stat.uid === process.getuid()), m('srverrors.managed.rootOwnerOnly'), 409);
  check(engine.folderAllowed(resolved), m('srverrors.managed.rootNotUsable'), 409);
  return { path: resolved, identity: identity(stat) };
}
function folderOf(engine, project) {
  const managed = project.intake?.managedFolder;
  if (!managed) return null;
  const root = rootOf(engine);
  check(root.path === managed.root && root.identity === managed.rootIdentity && /^p-[a-f0-9]{48}$/.test(managed.name), m('srverrors.managed.rootChanged'), 409);
  const target = path.join(root.path, managed.name);
  let stat, marker;
  try {
    stat = lstatSync(target);
    check(!stat.isSymbolicLink() && stat.isDirectory() && realpathSync(target) === target && engine.folderAllowed(target), m('srverrors.managed.folderChanged'), 409);
    const mark = path.join(target, '.roundtable-owner');
    const ms = lstatSync(mark);
    check(ms.isFile() && !ms.isSymbolicLink() && (ms.mode & 0o077) === 0 && (typeof process.getuid !== 'function' || ms.uid === process.getuid()), m('srverrors.managed.proofCheck'), 409);
    marker = readFileSync(mark, 'utf8');
  } catch { fail(); }
  check(marker === managed.owner && (!managed.folderIdentity || managed.folderIdentity === identity(stat)), m('srverrors.managed.proofDiffers'), 409);
  return { target, stat };
}
export const managedFolders = {
  managedFolderPath(projectId) {
    const project = this.intakeOf(projectId), managed = project.intake?.managedFolder;
    if (!managed) return null;
    check(managed.status === 'ready' && typeof managed.folderIdentity === 'string', m('srverrors.managed.recoverFirst'), 409);
    return folderOf(this, project).target;
  },
  createManagedFolder(projectId) {
    let project = this.intakeOf(projectId);
    check(project.intake.status === 'setup', m('srverrors.managed.setupOnly'), 409);
    const root = rootOf(this);
    if (!project.intake.managedFolder) {
      this.store.transaction(() => {
        project = this.intakeOf(projectId);
        if (!project.intake.managedFolder) {
          project.intake.managedFolder = { root: root.path, rootIdentity: root.identity, name: `p-${secret()}`, owner: secret(), operation: secret(), status: 'pending' };
          const registry = this.store.get('meta', 'managed-folder-roots') || { id: 'managed-folder-roots', managedRoots: [] };
          registry.managedRoots = [...new Set([...registry.managedRoots, root.path])];
          this.store.put('meta', registry);
          this.store.put('projects', project);
        }
      });
    }
    project = this.intakeOf(projectId);
    const managed = project.intake.managedFolder;
    check(managed.root === root.path && managed.rootIdentity === root.identity && /^p-[a-f0-9]{48}$/.test(managed.name), m('srverrors.managed.rootChanged'), 409);
    const target = path.join(root.path, managed.name);
    let found;
    try { found = folderOf(this, project); } catch {
      // Existing without proof is never adopted, even if it is empty.
      try { lstatSync(target); fail(); } catch (e) { if (e.code !== 'ENOENT') throw e; }
      check(managed.status === 'pending', m('srverrors.managed.folderGone'), 409);
      mkdirSync(target, { mode: 0o700 }); // EEXIST is a conflict, never adopt.
      const marker = openSync(path.join(target, '.roundtable-owner'), 'wx', 0o600);
      try { writeFileSync(marker, managed.owner); fsyncSync(marker); } finally { closeSync(marker); }
      found = folderOf(this, project);
    }
    if (managed.status !== 'ready') {
      this.store.transaction(() => {
        const current = this.intakeOf(projectId);
        check(current.intake.status === 'setup' && current.intake.managedFolder?.operation === managed.operation, m('srverrors.intake.changed'), 409);
        current.intake.managedFolder.status = 'ready'; current.intake.managedFolder.folderIdentity = identity(found.stat);
        this.store.put('projects', current);
      });
    }
    const name = m('srverrors.managed.projectFolder');
    return { folder: this.folderToken(found.target), name: String(name), nameMsg: name };
  }
};
