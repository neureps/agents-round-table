// Explicit intake coordinator selection, eligibility and atomic registration/project binding.
import { usableSession } from './delivery/pipeline.js';
import { normalizeReadExclude } from './quiet/read-exclude.js';
import { check, hash } from '../core/util.js';
import { connectionCapabilities, isAppInterface, isManagedTransport, isSupportedProvider, canTakeReadOnlyRoles, requireProviderOn } from '../agents/providers/index.js';
import { READ_ONLY_UNSUPPORTED } from '../agents/providers/antigravity.js';
import { modelChoice } from '../agents/models.js';
import { resolveProjectRoles } from './project-roles.js';
import { PRESET_LABELS } from './presets.js';
import { newAutopilot } from './autopilot.js';
import { actorFrom } from '../core/actor.js';
import { readFolderList } from './autonomy-policy.js';
import { m, setMsg, render, isMsg } from '../../public/i18n/index.js';
import { projectText, seatName } from '../core/reply-language.js';

const pick = (value, msg) => (isMsg(msg) && render(msg, 'ko') === value ? msg : String(value ?? ''));
export const COORDINATOR_INSTRUCTIONS = '계획과 우선순위, 진행 상황을 관리하고 역할 간 작업을 조율합니다.';
export const COORDINATOR_INSTRUCTIONS_EN = 'Manage the plan, priorities and progress, and coordinate the work between the roles.';
export const coordinatorInstructions = project => projectText(project, COORDINATOR_INSTRUCTIONS, COORDINATOR_INSTRUCTIONS_EN);
// 총괄로 묶는 에이전트의 역할 설명: 이미 총괄이면 자기 설명을 지킨다. 다만 다른 언어의 앱 기본 설명은 이 프로젝트 언어의 기본 설명으로 바꾼다.
const leadInstructions = (session, project) => (session?.role === 'coordinator' && ![COORDINATOR_INSTRUCTIONS, COORDINATOR_INSTRUCTIONS_EN].includes(session.instructions)
  ? session.instructions || '' : coordinatorInstructions(project));
const choiceKey = session => hash(JSON.stringify(['id', 'instance', 'revision', 'nativeId', 'name', 'provider', 'model', 'effort', 'cwd',
  'role', 'mode', 'instructions', 'state', 'connection', 'transport', 'interface'].map(key => session[key] ?? null)));
export class IntakeAllocation {
  constructor({ store, claims, now, isDraining, sessionPreparation, usage, detection, folders, dispatch }) {
    Object.assign(this, { store, claims, now, isDraining, sessionPreparation, usage, detection, folders, dispatch });
    this.settingUp = new Set(); this.drafts = new Map(); this.legacyFlights = new Map();
  }
  project(projectId) {
    const project = this.store.get('projects',projectId) || structuredClone(this.drafts.get(projectId));
    check(project?.intake, m('srvcards.state.noIntake'), 404); return project;
  }
  session(sessionId) {
    const session = this.store.get('sessions',sessionId); check(session, m('srvcards.alloc.noSession'),404); return session;
  }
  candidate(session, { projectId, folder } = {}) {
    const blockers = this.usage.blockers(session, { projectId, includeOwner: true });
    const add = msg => blockers.push({ ...setMsg({}, 'reason', msg), projectId: null });
    if (!connectionCapabilities(session).intakeCoordinator) {
      if (!isManagedTransport(session)) add(m('srvcards.alloc.manual'));
      else if (isAppInterface(session)) add(m('srvcards.alloc.app'));
      else if (session.connection === 'app-server') add(m('srvcards.alloc.appServer'));
      else add(m('srvcards.alloc.unsupported'));
    }
    if (!usableSession(session)) add(m('srvcards.alloc.idle'));      // 재시작 표식만 있는 세션은 쓸 때 다시 연결되므로 고를 수 있다(결함 63)
    if (!folder) add(m('srvcards.alloc.folderFirst'));
    else if (session.cwd !== folder) add(m('srvcards.alloc.folderDiffers'));
    const project = projectId ? this.store.get('projects', projectId) || this.drafts.get(projectId) : null;
    const instructions = leadInstructions(session, project);
    return { id: session.id, name: session.name, provider: session.provider, model: session.model ?? null, effort: session.effort ?? null,
      cwd: session.cwd, role: session.role ?? null, mode: session.mode, state: session.state, instance: session.instance,
      revision: session.revision || 0, selectionKey: choiceKey(session), canUse: blockers.length === 0, blockers,
      changes: { role: 'coordinator', mode: 'read-only',
        instructions,
        instructionsChanged: instructions !== (session.instructions || '') && (session.role !== 'coordinator' || Boolean(session.instructions)) } };
  }
  async finish(projectId, setup, services = {}) {
    check(!this.isDraining(), m('srvcards.draining'), 409);
    check(setup && typeof setup === 'object' && !Array.isArray(setup), m('srvcards.alloc.pickBoth'));

    check(!this.settingUp.has(projectId), m('srvcards.alloc.starting'), 409);
    this.settingUp.add(projectId);
    try { return await this.bind(projectId, setup, services); }
    finally {
      this.settingUp.delete(projectId);
      if (!this.dispatch.hasJob(projectId)) this.release(projectId);
    }
  }
  release(projectId) {
    for (const [key, owner] of this.claims) if (owner === projectId) this.claims.delete(key);
  }
  async bind(projectId, setup, services) {
    const actor = actorFrom(services), project = this.project(projectId);
    if(setup.uiVersion!==undefined) {
      check(setup.uiVersion===1 && setup.roles && ['solo','pair','review','lead'].includes(setup.roles.workMode), m('srvcards.alloc.pickRoles'),409);
      const {workMode,worker,reviewer}=setup.roles;
      check((!['pair','lead'].includes(workMode) || worker?.provider) && (!['review','lead'].includes(workMode) || reviewer?.provider),
        m('srvcards.alloc.checkTeam'),409);
    }
    // Legacy programmatic callers with explicit provider/model mean NEW, never implicit reuse.
    const input = setup.lead || {}, kind = input.kind ?? 'new', fingerprint = hash(JSON.stringify(setup));
    check(['existing', 'new'].includes(kind), m('srvcards.alloc.pickKind'));
    if (input.kind) check(input.confirm === true, m('srvcards.alloc.confirm'));
    if (project.intake.status !== 'setup') {
      check(project.intake.setupChoice === fingerprint, m('srvcards.alloc.otherSetup'), 409);
      return project; // A lost response/retry must not create a registration or send a second first question.
    }
    check(!(project.intake.attachmentUploads || []).some(u => ['pending', 'failed'].includes(u.status)), m('srvcards.alloc.finishUpload'), 409);
    check(!(project.intake.attachmentOnly && !project.intake.attachments?.length), m('srvcards.alloc.failedUpload'), 409);      // 첨부만으로 시작하는 접수는 첨부가 하나는 있어야 한다
    const selectedFolder = this.folders.resolve(setup.folder, { ...services, projectId }), folder = await this.sessionPreparation.workFolder(selectedFolder);
    let selected, provider = input.provider;
    const existing = () => {
      const session = this.session(input.sessionId), candidate = this.candidate(session, { projectId, folder });
      check(candidate.canUse, m('srvcards.space', ...candidate.blockers.map(b => pick(b.reason, b.reasonMsg))), 409);
      check(input.instance === session.instance && input.revision === (session.revision || 0) && input.selectionKey === candidate.selectionKey,
        m('srvcards.alloc.changed'), 409);
      return session;
    };
    if (kind === 'existing') { selected = existing(); provider = selected.provider; this.claims.set(selected.id, projectId); }
    check(isSupportedProvider(provider), m('srvcards.alloc.provider'));
    requireProviderOn(provider);
    check(canTakeReadOnlyRoles(provider), READ_ONLY_UNSUPPORTED, 409);
    check(typeof input.model === 'string' && input.model.trim(), m('srvcards.alloc.model'));
    const chosen = modelChoice(provider, { model: input.model.trim(), effort: input.effort });
    let roles = null;
    if (setup.roles !== undefined) {
      const usableProviders = (await this.detection.detect({ cwd: folder })).filter(a => a.usable).map(a => a.provider);
      const recentProviders = [...this.store.all('sessions')].sort((a, b) => (b.createdAt || 0) - (a.createdAt || 0)).map(s => s.provider);
      roles = resolveProjectRoles(setup.roles, { lead: { provider, ...chosen }, usableProviders, recentProviders });
    }
    // 읽기 폴더(요청문에 적은 참고 폴더): 정책 화면과 같은 검사를 거쳐 접수에 저장하고, 자율 정책의 처음 값이 된다. 방해금지 중에는 정책을 못 고치므로 시작 때 정해야 한다.
    const readFolders = setup.readFolders === undefined ? [] : await readFolderList(setup.readFolders, folder);
    const excluded = setup.readExclude === undefined ? { value: [] } : normalizeReadExclude(setup.readExclude);check(!excluded.error, excluded.errorMsg || excluded.error || '', 400);
    const readExclude = excluded.value;
    await this.sessionPreparation.validateModel?.({ provider, ...chosen }, { cwd: folder, authMode: selected?.authMode || 'subscription' });
    for (const role of [roles?.worker, roles?.reviewer])
      await this.sessionPreparation.validateModel?.(role, { cwd: folder, authMode: 'subscription' });
    const fresh = kind === 'new' ? await this.sessionPreparation.prepare({ provider, cwd: folder, mode: 'read-only', role: 'coordinator',
      name: `${project.name} ${seatName(project, 'lead')}`, authMode: 'subscription', ...chosen }) : null;
    const session = this.store.transaction(() => {
      check(!this.isDraining(), m('srvcards.draining'), 409);
      const current = this.project(projectId);
      check(current.intake.status === 'setup', m('srvcards.answer.done'), 409);
      // Recheck after every await. This also serializes two projects choosing one registration.
      const original = kind === 'existing' ? existing() : null;
      const instructions = leadInstructions(original, current);
      const changed = original && (original.role !== 'coordinator' || original.mode !== 'read-only'
        || original.instructions !== instructions || original.model !== chosen.model || (original.effort ?? null) !== chosen.effort);
      const bound = fresh ? { ...fresh, createdFor: projectId } : { ...original, ...chosen, role: 'coordinator', mode: 'read-only',
        instructions, ...(changed ? { revision: (original.revision || 0) + 1, updatedAt: this.now(), connectionTest: null } : {}) };
      this.store.put('sessions', bound);
      Object.assign(current.intake, { status: 'asking', folder, setupChoice: fingerprint, ...(readFolders.length ? { readFolders } : {}), ...(readExclude.length ? { readExclude } : {}),
        lead: { provider, ...chosen, sessionId: bound.id, source: kind } });
      if (roles) {
        current.roles = { ...roles, leadSessionId: bound.id };
        current.autopilot = newAutopilot(setup.mode, this.now());
        current.intake.spec.workMode = PRESET_LABELS[roles.preset]; current.intake.sources.workMode = { kind: 'setup' };
      }
      this.store.put('projects', current);
      if (this.drafts.has(projectId)) this.store.event('project.created', { projectId, runIds: [] }, this.now());
      if (fresh) this.store.event('session.created', { sessionId: bound.id }, this.now());
      if (changed) this.store.event('session.intake_coordinator', { sessionId: bound.id, projectId,
        before: { role: original.role, mode: original.mode, model: original.model, effort: original.effort }, after: { role: bound.role, mode: bound.mode, ...chosen } }, this.now());
      this.store.event('project.intake_started', { projectId, sessionId: bound.id, source: kind }, this.now());
      return bound;
    });
    this.claims.set(session.id, projectId);
    try {
      const current = this.project(projectId);
      await this.dispatch.proposeAccess(projectId, current.intake.requirement, 'intake');
      if (current.autopilot?.mode === 'auto') await this.dispatch.defaults(projectId, { by: actor.channel }).catch(() => false);
      // A changed/deleted/reconnected binding must never dispatch a stale session or substitute another one.
      const currentSession = this.session(session.id);
      check(this.project(projectId).intake.lead.sessionId === session.id && choiceKey(currentSession) === choiceKey(session), m('srvcards.alloc.leadChanged'), 409);
      this.dispatch.startRound(projectId);
    } catch (error) { this.dispatch.fail(projectId, error.message); throw error; }
    return this.project(projectId);
  }
  async startLegacy(draft, input = {}) {
    const lead = input || {}, folder = draft.intake.folder;
    check(isSupportedProvider(lead.provider), m('srvcards.alloc.provider'));
    requireProviderOn(lead.provider);
    check(canTakeReadOnlyRoles(lead.provider), READ_ONLY_UNSUPPORTED, 409);
    check(typeof lead.model === 'string' && lead.model.trim(), m('srvcards.alloc.model'));
    const chosen = modelChoice(lead.provider,{model:lead.model.trim(),effort:lead.effort});
    const requestId = draft.intake.legacyRequestId;
    check(requestId === undefined || typeof requestId === 'string' && /^[A-Za-z0-9-]{8,64}$/.test(requestId), m('srvcards.chat.requestId'));
    const fingerprint = hash(JSON.stringify([draft.intake.requirement,folder,draft.name,Boolean(draft.titleEdited),lead]));
    if (requestId) {
      const previous = this.store.all('projects').find(p => p.intake?.legacyRequestId === requestId);
      if (previous) { check(previous.intake.legacyFingerprint === fingerprint,m('srvcards.alloc.sameId'),409); return previous; }
      const pending = this.legacyFlights.get(requestId);
      if (pending) { check(pending.fingerprint === fingerprint,m('srvcards.alloc.sameId'),409); return pending.promise; }
    }
    draft.intake.legacyFingerprint = fingerprint;
    const promise = this.startLegacyNow(draft,lead,chosen);
    if (requestId) this.legacyFlights.set(requestId,{fingerprint,promise});
    try { return await promise; }
    finally { if (requestId && this.legacyFlights.get(requestId)?.promise === promise) this.legacyFlights.delete(requestId); }
  }
  async startLegacyNow(draft, lead, chosen) {
    const projectId = draft.id, folder = draft.intake.folder;
    this.drafts.set(projectId,draft);
    try {
      let selected = lead;
      // Only the legacy provider/model API keeps implicit reuse. Explicit new never takes this path.
      if (!lead.kind) {
        const reuse = this.store.all('sessions').find(session => session.provider === lead.provider && session.role === 'coordinator'
          && session.mode === 'read-only' && session.model === chosen.model && session.effort === chosen.effort
          && this.candidate(session,{projectId,folder}).canUse);
        if (reuse) {
          const candidate = this.candidate(reuse,{projectId,folder});
          this.claims.set(reuse.id,projectId); // Claim before the first external await, shared with explicit setup.
          selected = { ...lead,kind:'existing',confirm:true,sessionId:reuse.id,instance:reuse.instance,
            revision:reuse.revision || 0,selectionKey:candidate.selectionKey };
        } else selected = { ...lead,kind:'new',confirm:true };
      }
      return await this.finish(projectId,{folder,lead:selected},{});
    } finally {
      this.drafts.delete(projectId);
      if (!this.dispatch.hasJob(projectId)) this.release(projectId);
    }
  }

}
