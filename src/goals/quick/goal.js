// 빠른 시작의 목표 만들기: 폴더·프로젝트 확인, 계획, 본문 해시, 반복 방지, 취소, 실행.
import path from 'node:path';
import os from 'node:os';
import { Fault, check, hash, text, uuid } from '../../core/util.js';
import { terminal } from '../states.js';
import { runSessionIds } from '../run-sessions.js';
import { defaultAgentMode, autoName } from '../../agents/detect.js';
import { QUICK_MINUTES, completionDefinitions, goalTitle } from '../tasks.js';
import { modelChoice, modelDefaults, modelLabel } from '../../agents/models.js';
import { beginStart, prepareRole } from '../lifecycle/start-intent.js';
import { LOCAL_ACTOR, actorFrom } from '../../core/actor.js';
import { quietEnabled } from '../quiet-v2.js';
import { m } from '../../../public/i18n/index.js';
import { pausedByUser } from '../run-lifecycle.js';

const named = msg => ({ label: String(msg), labelMsg: msg });
function pathWarningMsgs(sentence, project, workFolder) {
  const policy = project?.autonomyPolicy, roots = [workFolder, ...(policy?.readFolders || project?.intake?.readFolders || [])].filter(Boolean).map(r => path.resolve(r));
  const home = os.homedir(), seen = new Set(), out = [];
  for (const match of String(sentence).matchAll(/(?:^|[\s"'(`])((?:~|\/Users|\/Volumes|\/home|\/opt|\/private|\/mnt)\/[^\s"'`)\]。；,]+)/g)) {
    let p = match[1].replace(/[.:;、]+$/, '');
    if (p.startsWith('~/')) p = path.join(home, p.slice(2));
    p = path.resolve(p);
    if (seen.has(p) || /\*|\?|\{|</.test(p)) continue;
    seen.add(p);
    if (!roots.some(root => p === root || p.startsWith(`${root}${path.sep}`))) out.push(m('srverrors.quick.outsidePath', p.slice(0, 120)));
  }
  return out;
}

export const quickGoalFlow = {
  // 작업 폴더를 정한다(고른 값 검사 포함). 시작과 구성 미리보기(quickPlan)가 같은 규칙을 쓴다.
  async quickFolder(input, options = {}) {
    const { defaultCwd } = options, redact = actorFrom(options).redact;
    // 폴더는 서버가 아는 최근 폴더 안에서만 고른다. 공개 주소의 요청은 경로 대신 quickOptions가 준 임시 ID로 고른다.
    const folders = redact ? this.publicRecentFolders(defaultCwd) : this.recentFolders(defaultCwd), byToken = new Map(folders.map(f => [this.folderToken(f), f]));
    // 로컬은 최근 폴더 밖의 새 폴더도 직접 지정할 수 있다(서버가 실제 디렉터리인지 검사하고, 쓰고 나면 최근 폴더 목록에 들어간다). 공개 주소는 목록의 id만.
    let chosen = input.folder === undefined ? undefined : redact ? byToken.get(input.folder) : folders.includes(input.folder) ? input.folder : undefined;
    if (!redact && input.folder !== undefined && chosen === undefined) chosen = await this.workFolder(input.folder).catch(() => undefined);
    else if (chosen !== undefined) await this.workFolder(chosen);      // 목록의 폴더(옛 기록 포함)도 지금 규칙을 통과해야 한다
    const refused = redact ? m('srverrors.quick.recentFolder') : m('srverrors.quick.folderCheck');
    check(input.folder === undefined || chosen !== undefined, refused);
    const folder = chosen ?? folders[0];
    check(folder, m('srverrors.quick.noFolder'), 409);
    await this.workFolder(folder);      // 고르지 않아 기본으로 정한 폴더도 같은 규칙을 거친다
    return folder;
  },
  // 고른 프로젝트, 없으면 같은 폴더를 쓴 목표가 있는 프로젝트 중 가장 최근 것, 그것도 없으면 가장 최근 프로젝트,
  // 프로젝트가 아예 없으면 폴더 이름으로 새로 만든다.
  quickProject(input, folder) {
    if (input.projectId) {
      check(this.store.get('projects', input.projectId), m('srverrors.project.notFound'), 404);
      return { id: input.projectId, created: false };
    }
    const projects = this.store.all('projects'), runs = this.store.all('runs');
    const latest = project => Math.max(0, project.createdAt || 0, ...runs.filter(r => r.projectId === project.id).map(r => r.createdAt || 0));
    const newestOf = list => [...list].sort((a, b) => latest(b) - latest(a))[0];
    const sameFolder = projects.filter(project => runs.some(r => r.projectId === project.id && r.cwd === folder));
    const newest = newestOf(sameFolder) ?? newestOf(projects);
    if (newest) return { id: newest.id, created: false };
    return { id: this.createProject({ name: path.basename(folder) || '프로젝트', currentLocale: input.currentLocale }).id, created: true };
  },
  quickExistingProject(input,folder) {
    if(input.projectId) return this.store.get('projects',input.projectId);
    const projects=this.store.all('projects'),runs=this.store.all('runs');
    const latest=p=>Math.max(0,p.createdAt||0,...runs.filter(r=>r.projectId===p.id).map(r=>r.createdAt||0));
    const newest=rows=>[...rows].sort((a,b)=>latest(b)-latest(a))[0];
    return newest(projects.filter(p=>runs.some(r=>r.projectId===p.id&&r.cwd===folder)))??newest(projects)??null;
  },
  // 목표 등록이 실패하면 방금 이 요청이 만든 에이전트와 프로젝트를 되돌린다(목표·전달이 없을 때만).
  quickUndo(agent, project, reviewer = null, worker = null) {
    const runs = this.store.all('runs');
    for (const made of [agent, reviewer, worker]) {
      if (made?.created && !runs.some(r => runSessionIds(r).includes(made.session.id))
        && !this.store.where('deliveries', 'sessionId', made.session.id).length) {
        this.store.remove('sessions', made.session.id);
        this.store.event('session.removed', { sessionId: made.session.id, reason: 'quick-start-failed' }, this.now());
      }
    }
    if (project.created && !runs.some(r => r.projectId === project.id)) {
      this.store.remove('projects', project.id);
      this.store.event('project.removed', { projectId: project.id, reason: 'quick-start-failed' }, this.now());
    }
  },
  // 같은 요청 ID가 다시 오면(더블 탭, 재시도) 같은 목표를 돌려주고 아무것도 새로 만들지 않는다.
  // 같은 요청 ID에 다른 입력이 오면(화면이 선택을 바꿨는데 ID를 안 바꾼 경우) 옛 목표를 조용히 돌려주지 않고 거절한다.
  quickBodyHash(input, { legacy = false } = {}) {
    return hash(JSON.stringify([input.text ?? null, input.folder ?? null, input.provider ?? null, input.completion ?? 'confirm', input.command ?? null,
      input.minutes ?? 60, input.projectId ?? null, input.preset ?? 'solo', input.reviewerProvider ?? null, input.workerIds ?? null, input.models ?? null,
      input.useProjectRoles ?? null, ...(legacy ? [] : [input.delegateDecisions === true]),
      ...(input.nudge !== undefined ? [input.nudge] : [])]));
  },
  quickGoal(input, context = {}) {
    check(!this.draining, m('srverrors.app.draining'), 409);
    check(uuid(input.requestId), m('srverrors.request.id'));
    check(input.delegateDecisions === undefined || typeof input.delegateDecisions === 'boolean', m('srverrors.quick.delegate'));
    if (input.nudge !== undefined && input.nudge !== false) {
      check(typeof input.nudge === 'object' && input.nudge !== null && !Array.isArray(input.nudge), m('srverrors.quick.nudge'));
    }
    const key = `quick-goal:${input.requestId}`, previous = this.store.get('meta', key), bodyHash = this.quickBodyHash(input);
    const differs = stored => stored && stored !== bodyHash
      && !(input.delegateDecisions !== true && stored === this.quickBodyHash(input, { legacy: true }));      // 해시가 없는 옛 기록은 같은 요청으로 본다
    const conflict = () => new Fault(m('srverrors.quick.conflict'), 409);
    const intent=this.store.get('meta',`goal-start:${input.requestId}`);
    if(intent?.status==='bound') {
      if(differs(intent.requestDigest)) return Promise.reject(conflict());
      return Promise.resolve(this.quickRepeat(intent.runId));
    }
    if (previous) {
      if (differs(previous.bodyHash)) return Promise.reject(conflict());
      return Promise.resolve(this.quickRepeat(previous.runId));
    }
    const flight = this.quickFlights.get(key);
    if (flight) {
      if (differs(flight.bodyHash)) return Promise.reject(conflict());
      return flight.job.then(result => ({ ...result, repeated: true }));
    }
    const initialProject = input.projectId ? this.store.get('projects', input.projectId) : null;
    const guardedContext = { ...context, stopGeneration: context.stopGeneration ?? (initialProject?.stopGeneration || 0) };
    const job = this.quickGoalRun(input, guardedContext, bodyHash).finally(() => this.quickFlights.delete(key));
    this.quickFlights.set(key, { job, bodyHash });
    return job;
  },
  // 같은 요청의 반복: 이미 만든 목표를 돌려준다. 아직 시작하지 못한 목표(주관 기기 준비 전 등)는 다시 시작을 시도한다.
  quickRepeat(runId) {
    let reason = null, reasonMsg = null;
    const run = this.run(runId);
    if (run.status === 'paused' && run.startedAt === null && !terminal.has(run.status) && !pausedByUser(run)) {
      try {
        this.change(runId, 'resume');
      } catch (error) {
        reason = error.message;
        reasonMsg = error.msg;
      }
    }
    return { ...this.quickResult(runId, { repeated: true }), ...(reason ? { reason, ...(reasonMsg ? { reasonMsg } : {}) } : {}) };
  },
  quickResult(runId, extra = {}) {
    const run = this.run(runId);
    return { run, started: run.startedAt !== null, reason: run.reason, ...(run.reasonMsg ? { reasonMsg: run.reasonMsg } : {}), notes: [], agent: { id: run.sessionId }, project: { id: run.projectId }, ...extra };
  },
  // 시작하기 전에 어떤 구성으로 시작하는지 보여 주는 미리보기(WO-14 이전의 "자동 결정 보이기"). 시작과 같은 선택 함수를 쓰고 아무것도 만들지 않으며 모델도 부르지 않는다.
  // 돌려주는 값: { preset, lines: [{ key: lead|actor|worker|reviewer, label, provider, model, effort, name, isNew, readOnly, auto }] } 또는 { error }.
  // 같은 입력·같은 저장소 상태(sequence)이면 30초 동안 계산을 다시 하지 않는다(목표 화면이 상태를 갱신할 때마다 묻기 때문에 진단 호출을 아낀다). 세션·목표가 바뀌면 sequence가 바뀌어 저절로 무효가 된다.
  async quickPlan(request, context = {}) {
    // 세션·목표의 상태가 바뀌면 키가 달라진다(쉬는 세션이 있는지가 구성에 영향을 준다).
    const live = [this.store.all('sessions').map(x => [x.id, x.state]), this.store.all('runs').map(x => [x.id, x.status])];
    const key = JSON.stringify([request, actorFrom(context).redact, context.defaultCwd ?? null, this.store.sequence(),
      live]), now = this.now(), hit = this.planCache.get(key);
    if (hit && now - hit.at < 30000) return hit.value;
    const value = await this.quickPlanNow(request, context);
    if (this.planCache.size >= 20) this.planCache.delete(this.planCache.keys().next().value);
    this.planCache.set(key, { at: now, value });
    return value;
  },
  async quickPlanNow(request, options = {}) {
    const { defaultCwd } = options, actor = actorFrom(options);
    try {
      const { input, pr } = this.quickDerive(request);
      const folder = await this.quickFolder(input, { defaultCwd, actor: pr ? LOCAL_ACTOR : actor }), provider = await this.quickProvider(input.provider,
        folder);
      const target=this.quickExistingProject(input,folder);
      const freshTeam=Boolean(target)&&this.store.all('runs').some(r=>r.projectId===target.id&&r.status==='completed');
      const { roles, lead, leadExclude, leadModel, reviewerModel, picked, workerCreate } = await this.quickRolesFor(input, folder, provider, pr,{freshTeam});
      const flags = this.quickAutoFlags(input, picked, Boolean(pr)), lines = [], purposeOf = which => (which === 'reviewer' ? 'reviewer' : lead ? 'lead'
        : 'actor');
      const shown = (who, purpose, given) => {
        const base = modelChoice(who, { model: given?.model === undefined ? modelDefaults(who, purpose).model : given.model,
          effort: given?.effort === undefined ? modelDefaults(who, purpose).effort : given.effort });
        return { model: base.model ?? null, effort: base.effort ?? null };
      };
      const main = freshTeam?null:(lead ? this.quickProjectLead(pr, folder) : null) ?? this.quickAgentCandidate(provider, folder, leadExclude,
        { lead: Boolean(lead), match: pr ? { model: leadModel.model ?? null, effort: leadModel.effort ?? null } : null, bound: lead ? undefined
          : pr?.agentSessionId });
      lines.push({ key: lead ? 'lead' : 'actor', ...named(lead ? m('labels.role.coordinator') : m('labels.role.worker')), provider, readOnly: main ? main.mode === 'read-only' : Boolean(lead), isNew: !main,
        name: main?.name ?? null,
        ...(main ? { model: main.model ?? null, effort: main.effort ?? null } : shown(provider, purposeOf('main'), leadModel)),
        auto: { provider: flags.provider, model: flags.model, project: flags.project } });
      if (workerCreate) {
        const reuse = !freshTeam&&workerCreate.match ? this.quickAgentCandidate(workerCreate.provider, folder, [main?.id].filter(Boolean),
          { match: { model: workerCreate.model ?? null, effort: workerCreate.effort ?? null }, bound: pr?.workerSessionId }) : null;
        lines.push({ key: 'worker', ...named(m('labels.role.worker')), provider: workerCreate.provider, readOnly: false, isNew: !reuse, name: reuse?.name ?? null,
          ...(reuse ? { model: reuse.model ?? null, effort: reuse.effort ?? null } : shown(workerCreate.provider, 'actor', workerCreate)),
          auto: { provider: false, model: false, who: flags.worker, project: flags.project } });
      }
      for (const id of roles.workerIds) {
        const worker = this.store.get('sessions', id);
        lines.push({ key: 'worker', ...named(m('labels.role.worker')), provider: worker?.provider ?? 'codex', model: worker?.model ?? null, effort: worker?.effort ?? null,
          readOnly: false, isNew: false, name: worker?.name ?? null, auto: { provider: false, model: false, who: flags.worker, project: flags.project } });
      }
      if (roles.reviewerProvider) {
        const exclude = [main?.id, ...roles.workerIds].filter(Boolean);
        const found = freshTeam?null:roles.preset === 'pair' && pr ? this.quickPairCoordinator(pr, folder, main?.id)
          : this.quickReviewerCandidate(roles.reviewerProvider, folder, exclude, { ...reviewerModel, matchModel: Boolean(pr),
            bound: pr?.reviewerSessionId });
        lines.push({ key: 'reviewer', ...named(roles.preset === 'pair' ? m('srverrors.plan.pairLead') : m('labels.role.reviewer')), provider: roles.reviewerProvider, readOnly: true, isNew: !found, name: found?.name ?? null,
          ...(found ? { model: found.model ?? null, effort: found.effort ?? null } : shown(roles.reviewerProvider, 'reviewer', reviewerModel)),
          auto: { provider: flags.reviewerProvider, model: flags.reviewerModel, project: flags.project } });
      }
      return { preset: roles.preset, lines };
    } catch (error) {
      if (error?.status && error.status < 500) return { error: error.message, ...(error.msg ? { errorMsg: error.msg } : {}) };
      throw error;
    }
  },
  // 프로젝트·폴더를 잡은 채로 시작하고 끝나면(성공·실패 모두) 푼다. 접수 승인·사양 기반 목표처럼 이미 잡고 들어온 요청(claimed)은 다시 잡지 않는다.
  async quickGoalRun(request, context = {}, bodyHash = null) {
    const releases = [], held = new Set();
    const hold = ({ projectId = null, folder = null }) => {
      if (context.claimed) return;
      const keys = [projectId && `p:${projectId}`, folder && `f:${folder}`].filter(key => key && !held.has(key));
      if (!keys.length) return;
      releases.push(this.claimStart({ projectId: keys.includes(`p:${projectId}`) ? projectId : null, folder: keys.includes(`f:${folder}`) ? folder : null }));
      for (const key of keys) held.add(key);
    };
    try {
      return await this.quickGoalBody(request, { ...context, hold }, bodyHash);
    } finally {
      for (const release of releases) release();
    }
  },
  // 목표 문장에 적힌 절대 경로(/…, ~/…)가 작업 폴더나 정책 읽기 폴더 안인지: 밖이면 [경고 문구]. 읽을 수 없는 경로를 에이전트가 찾다 막히기 전에 알려 준다.
  quickPathWarnings(sentence, project, workFolder) {
    return pathWarningMsgs(sentence, project, workFolder).map(String);
  },
  // 프로젝트에 목표를 만드는 공통 길(대화 start_goal 등): 계획 승인 경로와 같은 설정을 붙인다 — 접수에서 정한 역할(총괄·실행·리뷰, project.roles), 총괄 공급자,
  // 방해금지 중이면 대신 결정(delegateDecisions)과 시작 체크포인트. 이것을 거치지 않으면 리뷰·대신 결정이 없는 목표가 만들어져 사용자 결정함으로 샌다(결함 24).
  async startProjectGoal(projectId, { requestId, text, title, completion, command, minutes, accessSource = 'goal-model' }, context = {}) {
    const project = this.store.get('projects', projectId);
    check(project, m('srverrors.project.notFound'), 404);
    const quiet = quietEnabled(project), folder = project.intake?.folder;
    const request = { requestId, projectId, text, ...(typeof title === 'string' && title.trim() ? { title } : {}), ...(completion ? { completion } : {}), ...(command ? { command } : {}), ...(minutes ? { minutes } : {}), ...(folder ? { folder } : {}),
      ...(project.intake?.lead?.provider ? { provider: project.intake.lead.provider } : {}), accessSource,
      delegateDecisions: quiet && project.autopilot?.mode === 'auto', ...(project.roles ? { useProjectRoles: true } : {}) };
    const startPoint = quiet ? await this.quietTakeCheckpoint(project) : null;      // 방해금지 중 목표 시작 체크포인트(계획 경로와 같다)
    const result = await this.quickGoal(request, { ...context, defaultCwd: folder ?? context.defaultCwd });
    if (quiet && !result.repeated && result.run?.id) this.quietAttachCheckpoint(result.run.id, startPoint);
    return result;
  },
  async quickGoalBody(request, { defaultCwd, actor = null, joined = false, hold, planGuard = null, approvedFiles = [], stopGeneration = 0 } = {}, bodyHash = null) {
    const { input, pr } = this.quickDerive(request);      // 접수에서 정한 역할 구성을 쓰는 요청이면 그 값으로 채운다
    const sentence = text(input.text, '목표 문장', 16000), title = goalTitle(sentence);
    const minutes = input.minutes ?? 60, completion = input.completion ?? 'confirm';
    check(QUICK_MINUTES.includes(minutes), m('srverrors.quick.minutes'));
    completionDefinitions(completion, input.command);      // 잘못된 완료 조건·명령은 아무것도 만들기 전에 거절한다
    const folder = await this.quickFolder(input, { defaultCwd, actor: pr ? LOCAL_ACTOR : actorFrom({ actor }) });      // 접수 폴더는 서버가 정한 경로다
    check(!input.projectId || this.store.get('projects', input.projectId), m('srverrors.project.notFound'), 404);      // 아무것도 만들기 전에 거절한다
    hold({ folder, projectId: input.projectId });      // 같은 폴더·프로젝트에서 다른 목표가 도는 중이면 아무것도 만들기 전에 거절한다(동시 요청 중 하나만 통과)
    if (pr) check(JSON.stringify(this.store.get('projects', input.projectId)?.roles) === JSON.stringify(pr), m('srverrors.team.changed'), 409);
    const priorIntent=this.store.get('meta',`goal-start:${input.requestId}`);
    let project;
    if(!input.projectId&&priorIntent?.status==='rolled_back'&&priorIntent.projectSnapshot&&!this.store.get('projects',priorIntent.projectId)) {
      check(priorIntent.requestDigest===bodyHash,m('srverrors.quick.startDiffers'),409);
      this.store.put('projects',priorIntent.projectSnapshot);project={id:priorIntent.projectId,created:true};
    } else project=this.quickProject(input,folder);
    hold({projectId:project.id});
    const startIntent=beginStart(this.store,{requestId:input.requestId,requestDigest:bodyHash,projectId:project.id,template:pr,now:this.now(),
      projectSnapshot:project.created?this.store.get('projects',project.id):null});
    const freshTeam=this.store.all('runs').some(r=>r.projectId===project.id&&r.status==='completed');
    const notesMsgs = [], provider = await this.quickProvider(input.provider, folder);
    const ownerProject = this.store.get('projects', project.id) || {};
    for (const warning of pathWarningMsgs(sentence, ownerProject, folder)) notesMsgs.push(warning);      // 본문이 가리키는 경로가 읽기 범위 밖이면 만드는 사람에게 알린다(계획 단계의 사전 점검을 거치지 않는 목표라서)
    const described = this.withAccessContext(sentence, ownerProject);      // 허용된 접근(읽기 폴더·제외 경로·승인 명령)을 본문에 붙여 실행 에이전트가 첫 거절로 한계를 배우지 않게 한다
    const { roles, lead, leadExclude, leadModel, reviewerModel, picked, workerCreate } = await this.quickRolesFor(input, folder, provider, pr,{freshTeam});
    const rolesAuto = this.quickAutoFlags(input, picked, Boolean(pr));      // 아무것도 만들기 전에 검사한다
    let agent = null, reviewer = null, worker = null, host, run;
    const prepare=async(role,provider,sessionRole,choices,existing=null)=>{
      const purpose=sessionRole==='reviewer'?'reviewer':choices.lead?'lead':'actor',defaults=modelDefaults(provider,purpose);
      const model=choices.model===undefined?defaults.model:choices.model,effort=choices.effort===undefined?defaults.effort:choices.effort;
      const name=existing?.name||autoName(provider,path.basename(folder),this.store.all('sessions').map(s=>s.name));
      return prepareRole(this,startIntent,role,{existing,provider,cwd:folder,mode:sessionRole==='coordinator'||choices.lead?'read-only':defaultAgentMode(sessionRole),
        model:existing?.model??model,effort:existing?.effort??effort,name,sessionRole:existing?.role||sessionRole});
    };
    try {
      const reused = !freshTeam ? ((lead ? this.quickProjectLead(pr, folder) : null)||this.quickAgentCandidate(provider,folder,leadExclude,
        {lead:Boolean(lead),match:pr?{model:leadModel.model??null,effort:leadModel.effort??null}:null,bound:lead?undefined:pr?.agentSessionId})) : null;
      agent=await prepare('agent',provider,'actor',{lead:Boolean(lead),...leadModel},reused);
      if (roles.reviewerProvider) {
        const coordinator = !freshTeam && roles.preset === 'pair' && pr ? this.quickPairCoordinator(pr, folder, agent.session.id) : null;
        check(freshTeam || roles.preset !== 'pair' || !pr || coordinator, m('srverrors.quick.noIntakeLead'), 409);
        const candidate=!freshTeam&&!coordinator?this.quickReviewerCandidate(roles.reviewerProvider,folder,[agent.session.id,...roles.workerIds],
          {...reviewerModel,matchModel:Boolean(pr),bound:pr?.reviewerSessionId}):null;
        reviewer=await prepare('reviewer',roles.reviewerProvider,roles.preset==='pair'&&pr?'coordinator':'reviewer',reviewerModel,coordinator||candidate);
      }
      if (workerCreate) {
        const candidate=!freshTeam?this.quickAgentCandidate(workerCreate.provider,folder,[agent.session.id],
          {match:workerCreate.match?{model:workerCreate.model??null,effort:workerCreate.effort??null}:null,bound:pr?.workerSessionId}):null;
        worker=await prepare('worker',workerCreate.provider,'actor',workerCreate,candidate);
      }
      const modelNote = s => !s.model ? '' : s.effort ? m('srverrors.quick.modelEffort', modelLabel(s.provider, s.model), s.effort) : m('srverrors.quick.model', modelLabel(s.provider, s.model));
      if (agent.created) notesMsgs.push(m('srverrors.quick.agentCreated', agent.session.name, modelNote(agent.session)));
      else if (picked.main !== undefined) {
        notesMsgs.push(m('srverrors.quick.reusedIgnored', agent.session.name, agent.session.model
          ? modelLabel(agent.session.provider, agent.session.model) : m('srverrors.quick.providerDefault')));
      } else if (agent.session.model) notesMsgs.push(m('srverrors.quick.reused', agent.session.name, modelLabel(agent.session.provider, agent.session.model)));
      if (worker?.created) notesMsgs.push(m('srverrors.quick.workerCreated', worker.session.name, worker.session.provider, modelNote(worker.session)));
      if (reviewer?.created) notesMsgs.push(m('srverrors.quick.reviewerCreated', reviewer.session.name, modelNote(reviewer.session)));
      if (project.created) notesMsgs.push(m('srverrors.quick.projectCreated'));
      host = await this.quickLocalHost(joined);
      if (host.note) notesMsgs.push(host.noteMsg ?? host.note);
      // 비동기 구간에서 역할 바꾸기가 끝났을 수 있다: 목표를 등록하기 직전에 구성을 다시 읽어 달라졌으면 옛 구성으로 시작하지 않는다.
      if (pr) check(JSON.stringify(this.store.get('projects', input.projectId)?.roles) === JSON.stringify(pr), m('srverrors.quick.rolesChanged'), 409);
      const startGuard = () => {
        const fresh = this.store.get('projects', project.id);
        check(fresh && (fresh.stopGeneration || 0) === stopGeneration, m('srverrors.quick.stopped'), 409);
        planGuard?.();
      };
      startGuard();
      let nudgeConfig;
      if (input.nudge === undefined) {
        nudgeConfig = { enabled: true, mode: 'idle', intervalMinutes: 15, maxSends: 3 };
      } else if (input.nudge === false || input.nudge?.enabled === false) {
        nudgeConfig = { enabled: false };
      } else {
        nudgeConfig = {
          enabled: input.nudge.enabled !== false,
          mode: input.nudge.mode || 'idle',
          intervalMinutes: input.nudge.intervalMinutes ?? 15,
          maxSends: input.nudge.maxSends ?? 3
        };
      }
      run = await this.createRun(roles.preset === 'solo'
        ? { workMode: 'general', rolesAuto, goal: title, ...(input.title ? { title: input.title } : {}), description: described, sessionId: agent.session.id, projectId: project.id, completion,
          command: input.command, maxMinutes: minutes, accessSource: input.accessSource, nudge: nudgeConfig }
        : { workMode: 'collaboration', rolesAuto, goal: title, ...(input.title ? { title: input.title } : {}), description: described, sessionId: agent.session.id, projectId: project.id,
          reviewerId: reviewer.session.id, ...(roles.preset === 'pair' ? { coordinatorId: reviewer.session.id } : {}), delegateDecisions: input.delegateDecisions === true,
          ...(worker || roles.workerIds.length ? { workerId: worker?.session.id ?? roles.workerIds[0] } : {}), criteria: completionDefinitions(completion,input.command,{defaultConfirmation:input.completion===undefined}),
          maxMinutes: minutes, accessSource: input.accessSource, nudge: nudgeConfig }, { approvedFiles, startIntent, startGuard,defaultConfirmation:input.completion===undefined });
    } catch (error) {
      if(agent) this.quickUndo(agent,project,reviewer,worker);
      const current=this.store.get('meta',startIntent.id);
      if(current?.status==='preparing') this.store.put('meta',{...current,status:'rolled_back'});
      throw error;
    }
    if (pr && !freshTeam) this.quickBindRoles(project.id, { agent:agent?.created?null:agent, worker:worker?.created?null:worker,
      reviewer:reviewer?.created?null:reviewer,lead: Boolean(lead) });
    for (const [made, role] of [[agent, lead ? '총괄' : '실행'], [worker, '실행'], [reviewer, '리뷰']]) {
      if (made && !made.created) this.store.event('session.reused', { projectId: project.id, runId: run.id, sessionId: made.session.id, role }, this.now());
    }
    let started = false, reason = host.blocked, reasonMsg = host.blockedMsg;
    if (!reason) {
      try {
        const fresh = this.store.get('projects', project.id);
        check(fresh && (fresh.stopGeneration || 0) === stopGeneration, m('srverrors.quick.stopped'), 409);
        planGuard?.();
        this.change(run.id, 'resume');
        started = true;
      } catch (error) {
        reason = error.message;
        reasonMsg = error.msg;
      }
    }
    const current = this.run(run.id);
    const why = reason ? reasonMsg : current.reasonMsg;
    return { run: current, started, reason: reason || current.reason, ...(why ? { reasonMsg: why } : {}), notes: notesMsgs.map(String), notesMsgs, agent: { id: agent.session.id, name: agent.session.name, created: agent.created },
      project: { id: project.id, created: project.created }, repeated: false };
  }
};
