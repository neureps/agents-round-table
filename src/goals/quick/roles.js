// 빠른 시작의 역할 유도: 옵션, 총괄·실행·리뷰 후보, 공급자·로컬 호스트 고르기, 역할 묶기.
import { usableSession } from '../delivery/pipeline.js';
import path from 'node:path';
import { Fault, check } from '../../core/util.js';
import { PROVIDERS, defaultAgentMode } from '../../agents/detect.js';
import { QUICK_COMPLETIONS, QUICK_MINUTES } from '../tasks.js';
import { QUICK_PRESETS, leadAllowed, openAgentIds, qualifiedWorkers, resolvePreset } from '../presets.js';
import { modelCatalog, modelChoice, modelDefaults } from '../../agents/models.js';
import { isManagedTransport, canTakeReadOnlyRoles, isSelectableProvider, requireProviderOn } from '../../agents/providers/index.js';
import { actorFrom } from '../../core/actor.js';
import { m } from '../../../public/i18n/index.js';
import { preferredProvider } from '../../../public/shared/provider-default.js';


const WAIT_INVENTORY_MS = 15000;

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

const blocked = msg => ({ note: null, blocked: String(msg), blockedMsg: msg });

export const quickRoles = {
  quickOptions(defaultCwd, options = {}) {
    const redact = actorFrom(options).redact;
    const folders = redact ? this.publicRecentFolders(defaultCwd, 3) : this.recentFolders(defaultCwd, 3), base = { recentTexts: this.recentGoalTexts(3), minutes: QUICK_MINUTES,
      completions: QUICK_COMPLETIONS, presets: QUICK_PRESETS, models: modelCatalog() };      // models: 공급자별 모델·추론 강도 선택지와 용도별 기본값(WO-10)
    // 총괄+실행 프리셋의 실행 후보(폴더별, 이름만). 폴더 키는 folders의 값과 같다.
    const open = openAgentIds(this.store.all('runs')), sessions = this.store.all('sessions');
    const workersOf = folder => qualifiedWorkers(sessions, folder, open).map(s => ({ id: s.id, name: s.name }));
    // 총괄+실행에서 이 폴더·공급자의 작업 에이전트가 총괄을 맡을 수 있는지: 시작할 때 쓰는 선택 함수(quickLeadChoice)와 같은 규칙이다.
    const leadOf = folder => Object.fromEntries(Object.keys(PROVIDERS).filter(isSelectableProvider).map(provider => [provider, this.quickLeadChoice(provider, folder).canLead]));
    if (!redact) {
      return { folders, workers: Object.fromEntries(folders.map(folder => [folder, workersOf(folder)])),
        canLead: Object.fromEntries(folders.map(folder => [folder, leadOf(folder)])), ...base };
    }
    const names = Object.fromEntries(folders.map(folder => [this.folderToken(folder), path.basename(folder) || '폴더']));
    return { folders: folders.map(folder => this.folderToken(folder)), folderNames: names,
      workers: Object.fromEntries(folders.map(folder => [this.folderToken(folder), workersOf(folder)])),
      canLead: Object.fromEntries(folders.map(folder => [this.folderToken(folder), leadOf(folder)])), ...base };
  },
  // 화면이 알려 주는 "사용자가 직접 눌러 고른 것"(picked: { provider, reviewer, worker } 불리언). 화면은 기본값도 요청에 채워 보내므로 이것이 있어야
  // 자동으로 정한 것과 직접 고른 것을 구분할 수 있다. 없으면 요청에 값이 있었는지로 본다(옛 화면·API).
  quickAutoFlags(input, picked, fromProject = false) {
    if (fromProject) return { provider: false, model: false, reviewerProvider: false, reviewerModel: false, worker: false, project: true };      // 접수에서 정함
    const given = input.picked === undefined ? {} : input.picked;
    const known = ['provider', 'reviewer', 'worker'];
    check(given && typeof given === 'object' && !Array.isArray(given)
      && Object.entries(given).every(([key, value]) => known.includes(key) && typeof value === 'boolean'), m('srverrors.quick.picked'));
    const auto = (key, present) => (input.picked === undefined ? !present : !given[key]);      // picked가 있으면 화면이 말한 것만 직접 고른 것
    return { provider: auto('provider', input.provider !== undefined), model: picked.main === undefined,
      reviewerProvider: auto('reviewer', input.reviewerProvider !== undefined),
      reviewerModel: picked.reviewer === undefined, worker: auto('worker', Boolean(input.workerIds?.length)) };
  },
  // 프로젝트에 접수 setup에서 정한 역할 구성(project.roles)이 있고 요청이 useProjectRoles를 켰으면 그 값으로 요청을 채운다(총괄 공급자·작업 방식·리뷰·모델·폴더).
  // 클라이언트가 세션 id나 폴더 경로를 줄 수 없다: 값은 모두 저장된 project.roles와 접수 기록에서만 온다.
  quickDerive(input) {
    if (input.useProjectRoles !== true) return { input, pr: null };
    const project = this.store.get('projects', input.projectId);
    check(project?.roles && project.intake?.folder, m('srverrors.quick.noRoles'), 409);
    const pr = project.roles, derived = { ...input, folder: project.intake.folder, provider: pr.lead.provider, picked: {},
      models: { main: { model: pr.lead.model, effort: pr.lead.effort }, ...(pr.reviewer
        ? { reviewer: { model: pr.reviewer.model, effort: pr.reviewer.effort } } : {}) } };
    delete derived.workerIds;
    delete derived.reviewerProvider;
    if (pr.preset === 'solo') delete derived.preset;
    else derived.preset = pr.preset;
    if (pr.reviewer) derived.reviewerProvider = pr.reviewer.provider;
    if (pr.preset === 'pair') {
      derived.provider = pr.worker.provider;
      derived.reviewerProvider = pr.lead.provider;
      derived.models = { main: { model: pr.worker.model, effort: pr.worker.effort },
        reviewer: { model: pr.lead.model, effort: pr.lead.effort } };
    }
    return { input: derived, pr };
  },
  // 접수 총괄 세션(읽기 전용 coordinator)을 총괄+실행 목표의 총괄로 다시 쓸 수 있으면 돌려준다(같은 공급자·폴더, 쉬는 중, 다른 목표가 쓰지 않음).
  quickProjectLead(pr, folder) {
    const session = pr?.leadSessionId ? this.store.get('sessions', pr.leadSessionId) : null;
    check(!pr?.leadSessionId || session, m('srverrors.quick.leadMissing'), 409);
    if (session) check(session.provider === pr.lead.provider && (session.model ?? null) === (pr.lead.model ?? null)
      && (session.effort ?? null) === (pr.lead.effort ?? null), m('srverrors.quick.leadDiffers'), 409);
    const open = openAgentIds(this.store.all('runs'));
    return session && session.provider === pr.lead.provider && session.cwd === folder && isManagedTransport(session) && session.role !== 'reviewer'
      && !this.intakeLeadClaims?.has(session.id) && usableSession(session) && session.connectionTest?.status !== 'uncertain' && !open.has(session.id) ? session : null;
  },
  quickPairCoordinator(pr, folder, actorId = null) {
    const session = pr?.leadSessionId && this.store.get('sessions', pr.leadSessionId);
    const busy = openAgentIds(this.store.all('runs'));
    if (!session) return null;
    check(session.id !== actorId && session.mode === 'read-only' && session.role === 'coordinator'
      && isManagedTransport(session) && session.connection !== 'app-server' && session.cwd === folder
      && session.provider === pr.lead.provider && (session.model ?? null) === (pr.lead.model ?? null)
      && (session.effort ?? null) === (pr.lead.effort ?? null), m('srverrors.quick.leadReadOnly'), 409);
    check(!this.intakeLeadClaims?.has(session.id) && usableSession(session) && session.connectionTest?.status !== 'uncertain'
      && !busy.has(session.id) && !this.running.has(session.id), m('srverrors.quick.leadBusy'), 409);
    return session;
  },
  // 접수에서 정한 역할의 세션을 프로젝트에 묶는다: 다음 목표는 그 세션이 쉬고 있으면 다시 쓰고, 쓸 수 없을 때만 새로 만들며 교체를 기록한다.
  quickBindRoles(projectId, { agent, worker, reviewer, lead }) {
    const project = this.store.get('projects', projectId);
    if (!project?.roles) return;
    const roles = { ...project.roles }, replaced = [...(roles.replaced || [])];
    const bind = (key, session) => {
      if (!session || (session.createdFor && session.createdFor !== projectId)) return;      // 다른 프로젝트가 만든 세션은 묶지 않는다
      if (roles[key] && roles[key] !== session.id) replaced.push({ role: key, from: roles[key], to: session.id, at: this.now() });
      roles[key] = session.id;
    };
    bind(lead ? 'workerSessionId' : 'agentSessionId', lead ? worker?.session : agent?.session);
    bind('reviewerSessionId', reviewer?.session);
    if (replaced.length) roles.replaced = replaced.slice(-20);
    project.roles = roles;
    this.store.put('projects', project);
  },
  // 역할 프리셋·총괄·모델 선택을 검사해 정한다(아무것도 만들지 않는다). 시작과 구성 미리보기(quickPlan)가 같은 규칙을 쓴다.
  async quickRolesFor(input, folder, provider, pr = null, { freshTeam = false } = {}) {
    // 역할 프리셋(WO-7b): 혼자(기본) / 실행+리뷰 / 총괄+실행+리뷰. 아무것도 만들기 전에 입력을 검사하고 기본값을 채운다.
    const usableProviders = (await this.detectAgents({ cwd: folder })).filter(a => a.usable).map(a => a.provider);
    const recentProviders = [...this.store.all('sessions')].sort((a, b) => (b.createdAt || 0) - (a.createdAt || 0)).map(s => s.provider);
    const workers=qualifiedWorkers(this.store.all('sessions'), folder, openAgentIds(this.store.all('runs')));
    const presetInput=freshTeam&&!input.workerIds?.length?{...input,workerIds:[]}:input;
    const roles = resolvePreset(presetInput, { workProvider: provider, usableProviders, recentProviders,
      workers: freshTeam&&!input.workerIds?.length?[]:workers });
    if (roles.error) throw new Fault(roles.errorMsg ?? roles.error, roles.status);
    // 총괄+실행: 총괄은 실행이 될 수 있는 세션도, 총괄을 맡을 수 없는 세션도 쓰지 않는다(없으면 새로 만든다). quickOptions의 canLead와 같은 함수다.
    const lead = roles.preset === 'lead' ? this.quickLeadChoice(provider, folder, roles.workerIds) : null, leadExclude = lead?.exclude ?? [];
    // 총괄+실행에서 실행 후보가 없으면 시작할 때 새로 만든다: 파일을 고치는 CLI 세션, 공급자는 Claude(쓸 수 있을 때) 아니면 고른 공급자.
    let workerCreate = roles.preset === 'lead' && !roles.workerIds.length ? { provider: usableProviders.includes('claude') ? 'claude' : provider } : null;
    if (pr?.worker && roles.preset === 'lead') {      // 접수에서 정한 실행(공급자·모델)을 쓴다: 같은 모델의 쉬는 에이전트가 있으면 다시 쓰고 없으면 새로 만든다
      roles.workerIds = [];
      workerCreate = { ...pr.worker, match: true };
    }
    if (lead) check(lead.canLead, m('srverrors.quick.cannotLead'), 409);
    // 모델·추론 강도(WO-10): 요청의 models.main(고른 주 에이전트: 총괄 프리셋이면 총괄, 아니면 실행) / models.reviewer는 새로 만드는 세션에만 적용한다
    // (재사용하는 세션은 자기 모델을 유지). 만들기 전에 검사한다. 값이 없으면 용도별 기본값.
    const picked = input.models === undefined ? {} : input.models;
    check(picked && typeof picked === 'object' && Object.keys(picked).every(k => ['main', 'reviewer'].includes(k)), m('srverrors.quick.modelKeys'));
    // 일부만 고르면(예: 추론 강도만) 나머지는 그 용도의 기본값으로 채운다.
    const withDefaults = (who, purpose, value) => {
      check(value !== null && typeof value === 'object' && !Array.isArray(value), m('srverrors.quick.modelFormat'));
      const base = modelDefaults(who, purpose);
      return modelChoice(who, { model: value.model === undefined ? base.model : value.model, effort: value.effort === undefined ? base.effort : value.effort });
    };
    const leadModel = picked.main === undefined ? {} : withDefaults(provider, lead ? 'lead' : 'actor', picked.main);
    const reviewerModel = picked.reviewer === undefined || !roles.reviewerProvider ? {} : withDefaults(roles.reviewerProvider, 'reviewer', picked.reviewer);
    return { roles, lead, leadExclude, leadModel, reviewerModel, picked, workerCreate };
  },
  // 그 폴더·공급자의 유휴 관리 에이전트를 재사용하고(검증된 것을 먼저), 없으면 원클릭 생성으로 새로 만든다.
  // 리뷰: 그 폴더·공급자의 놀고 있는 관리 리뷰를 재사용하고, 없으면 리뷰 역할로 새로 만든다(읽기 전용).
  quickReviewerCandidate(provider, folder, exclude = [], { model, effort, matchModel = false, bound } = {}) {
    const open = openAgentIds(this.store.all('runs'));
    const usable = this.store.all('sessions').filter(s => (bound === undefined || s.id === bound) && s.provider === provider && s.cwd === folder
      && isManagedTransport(s) && s.role === 'reviewer'
      && s.mode === defaultAgentMode('reviewer') && ['prepared',
        'idle'].includes(s.state) && s.connectionTest?.status !== 'uncertain' && !open.has(s.id) && !this.running?.has(s.id) && !exclude.includes(s.id)
      && (!matchModel || ((s.model ?? null) === (model ?? null) && (s.effort ?? null) === (effort ?? null))));
    return usable.find(s => !this.needsConnectionTest(s)) || usable[0] || null;
  },
  async quickReviewerFor(provider, folder, fallbackCwd, exclude = [], { model, effort, matchModel = false, bound } = {}) {
    const found = this.quickReviewerCandidate(provider, folder, exclude, { model, effort, matchModel, bound });
    if (found) return { session: found, created: false };
    return { session: await this.quickAgent({ provider, role: 'reviewer', model, effort }, fallbackCwd, folder), created: true };
  },
  // 빠른 시작이 재사용할 에이전트(없으면 null이고 새로 만든다). 읽기 전용 에이전트는 재사용하지 않는다(목표는 파일을 고칠 수 있어야 한다).
  // exclude: 이미 다른 역할로 고른 에이전트(실행)는 총괄로 다시 쓰지 않는다(총괄 ≠ 실행). 쓸 수 있는 에이전트가 없으면 새로 만든다.
  // lead: 총괄로 쓸 에이전트를 고를 때는 총괄을 맡을 수 없는 세션(앱 서버로 연결된 Codex 세션)을 건너뛴다.
  // match: 역할 바꾸기처럼 사용자가 모델을 정한 경우 같은 모델·추론 강도의 세션만 다시 쓴다.
  // lead: 총괄을 맡을 후보. 총괄은 읽기 전용이다(2026-11-30: 세 에이전트 팀의 새 총괄이 파일 수정 허용으로 만들어졌다).
  quickAgentCandidate(provider, folder, exclude = [], { lead = false, match = null, bound } = {}) {
    const open = openAgentIds(this.store.all('runs'));
    const usable = this.store.all('sessions').filter(s => (bound === undefined || s.id === bound) && s.provider === provider && s.cwd === folder
      && isManagedTransport(s) && s.role !== 'reviewer'
      && (lead ? s.mode === defaultAgentMode('coordinator') && s.role === 'actor' : s.mode === defaultAgentMode('actor')) && usableSession(s) && s.connectionTest?.status !== 'uncertain' && !open.has(s.id)
        && !this.running?.has(s.id)
      && !exclude.includes(s.id) && (!lead || leadAllowed(s)) && (!match || ((s.model ?? null) === match.model && (s.effort ?? null) === match.effort)));
    return usable.find(s => !this.needsConnectionTest(s)) || usable[0] || null;      // 연결 테스트가 더 필요 없는(검증된) 에이전트를 먼저
  },
  // 총괄+실행의 총괄 선택: 실행으로 고른 세션과 총괄을 맡을 수 없는 세션을 건너뛴 첫 후보를 쓰고, 없으면 새 CLI 세션을 만든다.
  // 그래서 canLead는 "맡을 수 있는 후보가 있거나 새로 만들 수 있다"이고 시작 검사·옵션·실제 선택이 이 한 함수를 쓴다.
  quickLeadChoice(provider, folder, workerIds = []) {
    const exclude = [...workerIds];      // 총괄은 실행으로 고른 세션과 다른 세션이다
    const session = this.quickAgentCandidate(provider, folder, exclude, { lead: true });
    return { exclude, session, canLead: canTakeReadOnlyRoles(provider) && leadAllowed(session) };      // 총괄은 읽기 전용 역할이다: Antigravity는 아직 맡을 수 없다
  },
  async quickAgentFor(provider, folder, fallbackCwd, exclude = [], { lead = false, model, effort, matchModel = false, bound } = {}) {
    requireProviderOn(provider);
    const found = this.quickAgentCandidate(provider, folder, exclude, { lead, match: matchModel ? { model: model ?? null, effort: effort ?? null } : null,
      bound });
    if (found) return { session: found, created: false };
    // 새로 만들 때 총괄이면 총괄 기본 모델(예: Claude Opus)을, 아니면 실행 기본 모델을 쓴다(WO-10). 요청이 모델을 고르면 그 값.
    return { session: await this.quickAgent({ provider, role: 'actor', lead, model, effort }, fallbackCwd, folder), created: true };
  },
  // 공급자: 고른 것이 사용 가능해야 한다. 고르지 않았으면 가장 최근에 쓴 공급자(사용 가능할 때), 아니면 기본 공급자(Claude, 없으면 첫 번째 사용 가능 공급자).
  async quickProvider(requested, folder) {
    const agents = await this.detectAgents({ cwd: folder });
    if (requested !== undefined) {
      const found = agents.find(agent => agent.provider === requested);
      check(found, m('srverrors.quick.provider'));
      check(found.usable, found.line, 409);
      return requested;
    }
    const recent = [...this.store.all('sessions')].sort((a, b) => (b.createdAt || 0) - (a.createdAt || 0)).map(s => s.provider);
    const ready = agents.filter(agent => agent.usable).map(agent => agent.provider);
    const pick = recent.find(provider => ready.includes(provider)) ?? preferredProvider(ready);
    check(pick, m('srverrors.quick.noAgent'), 409);
    return pick;
  },
  // 이 기기만 쓰는 로컬 모드를 자동으로 켠다(예약 서버·listener·인증서는 건드리지 않고 네트워크를 열지 않는다).
  // 이미 준비됐거나 다른 기기가 주관이거나 합류 중이면 바꾸지 않고 이유만 돌려준다.
  async quickLocalHost(joined) {
    const resources = this.resources;
    if (!resources || resources.ready() || resources.loading()) return { note: null, blocked: null };
    const config = resources.config();
    if (config.enabled && config.hostNodeId === resources.nodeId) {
      const cause = resources.inventoryError ? String(resources.inventoryError).replace(/[.\s]+$/, '') : m('srverrors.host.inventoryUnread');
      return blocked(m('srverrors.host.inventoryFailed', cause));
    }
    if (config.enabled) return blocked(m('srverrors.host.otherHost'));
    if (joined) return blocked(m('srverrors.host.joined'));
    const limit = Date.now() + (this.quickInventoryWaitMs ?? WAIT_INVENTORY_MS);      // 시계 주입과 무관하게 실제 시간으로 기다린다
    while (resources.inventoryResult === null && !resources.inventoryError && Date.now() < limit) await sleep(50);
    if (resources.inventoryResult === null) return blocked(m('srverrors.host.reading'));
    // 예약 서버가 아직 꺼진 기기에서만 여기에 온다(config.enabled면 위에서 끝난다). listener·인증서를 여는 resourceHost 설정은 거치지 않고
    // 이 기기의 로컬 예약만 켜므로 resources.configure를 직접 부른다(네트워크는 열리지 않는다).
    resources.configure({ enabled: true, hostNodeId: resources.nodeId });
    const note = m('srverrors.host.enabled');
    return { note: String(note), noteMsg: note, blocked: null };
  },
};
