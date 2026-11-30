// Engine compatibility facade; the allocation service owns claims and binding.
import { canonicalFolder, check } from '../core/util.js';
import { actorFrom } from '../core/actor.js';
import { m } from '../../public/i18n/index.js';
export { COORDINATOR_INSTRUCTIONS, COORDINATOR_INSTRUCTIONS_EN, coordinatorInstructions } from './intake-allocation.js';
export const intakeLeadCandidate = (engine, session, options) => engine.intakeAllocation.candidate(session,options);
export const intakeLead = {
  intakeLeadFolder(input, options = {}) {
    const { defaultCwd = null, projectId = null } = options, redact = actorFrom(options).redact;
    if (!redact) return input ? canonicalFolder(input) : null;      // 「~」 경로도 접수 시작과 같은 절대 경로로 본다
    if (!input) return null;
    let folder = this.publicRecentFolders(defaultCwd, 20).find(f => this.folderToken(f) === input);
    if (!folder && projectId) {
      const managed = this.managedFolderPath(projectId);
      if (managed && this.folderToken(managed) === input) folder = managed;
    }
    check(folder, m('srvcards.alloc.pickFolderAgain'), 409);
    return folder;
  },
  intakeLeadOptions(projectId, input, services = {}) {
    const project = this.intakeOf(projectId);
    check(project.intake.status === 'setup', m('srvcards.alloc.leadDone'),409);
    const folder = this.intakeLeadFolder(input,{ ...services, projectId });
    return { candidates: this.store.all('sessions').map(session => this.intakeAllocation.candidate(session,{projectId,folder})) };
  },
  finishIntakeSetupLocked(projectId, setup, services = {}) { return this.intakeAllocation.finish(projectId,setup,services); },
  releaseIntakeLead(projectId) { return this.intakeAllocation.release(projectId); }
};
