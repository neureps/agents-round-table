import { ResourceScheduler } from './resources.js';
import { Timetable } from './timetable.js';
import { SharedHardware } from './shared-hardware.js';
import { hardwareInventory } from './hardware.js';
import { ResourceExecutor } from './resource-executor.js';
import { check, report, text, jsonReply } from '../core/util.js';
import { settings } from './shared-hardware.js';
import { isHonor, isHonorGate, honorPrompt, checkHonorResource, honorRequestFields, honorStage, honorContinue, honorAssertActive } from './honor/plan.js';
import { honorNotice, honorReply, confirmCandidates, confirmBody, honorConfirmReply } from './honor/confirmation.js';
import { isManagedTransport } from '../agents/providers/index.js';
import { m, setMsg } from '../../public/i18n/index.js';
import { projectText, inEnglish } from '../core/reply-language.js';

// Local execution admission against one explicitly selected authority. Remote
// selection never creates a second local scheduler authority or a fallback.
export class TaskResourceController {
  constructor({ store, nodeId, now = Date.now, inventory = hardwareInventory, executor = new ResourceExecutor(store), executorBindings = [] }) {
    this.store = store;
    this.nodeId = nodeId;
    this.now = now;
    this.inventory = inventory;
    this.scheduler = new ResourceScheduler(store, { now, nodeId });
    // The timetable and shared hardware always act on the local (authoritative) scheduler state.
    this.timetable = new Timetable(this.scheduler, { store, now });
    this.sharedHardware = new SharedHardware(this.scheduler, { store, now });
    this.inventoryResult = null;
    this.inventoryError = null;
    this.executor = executor;
    this.executorBindings = new Map(executorBindings.map(binding => {
      check(executor.registry.has(binding.id) && Array.isArray(binding.resourceLocalIds) && binding.resourceLocalIds.length > 0, m('srvdevices.task.bindingScope'));
      if (binding.sharedNoLoad === true)
        check(
          Array.isArray(binding.resourceNodeIds)
            && binding.resourceNodeIds.length > 0
            && binding.resourceNodeIds.every(n => typeof n === 'string' && n.length <= 200),
          m('srvdevices.task.virtualScope')
        );
      return [
        binding.id,
        {
          id: binding.id,
          name: text(binding.name, m('srvdevices.label.bindingName'), 200),
          resourceLocalIds: [...binding.resourceLocalIds],
          sharedNoLoad: binding.sharedNoLoad === true,
          resourceNodeIds: [...(binding.resourceNodeIds || [])]
        }
      ];
    }));
  }
  config() { return this.store.get('meta', 'task-resource-config') || { id: 'task-resource-config', enabled: false, hostNodeId: null }; }
  ready() {
    const c = this.config();
    return c.enabled && c.hostNodeId === this.nodeId && this.inventoryResult !== null;
  }
  // 이 기기가 주관 기기로 켜져 있는데 하드웨어 정보를 아직 읽는 중이다(서버를 막 시작한 직후). 이때 시작한 목표는 정보가 오면 이어서 진행한다.
  loading() {
    const c = this.config();
    return c.enabled && c.hostNodeId === this.nodeId && this.inventoryResult === null && !this.inventoryError;
  }
  async initialize() {
    this.scheduler.recover();
    this.executor.recover();
    try {
      this.inventoryResult = await this.inventory();
    }
    catch (error) {
      setMsg(this, 'inventoryError', m('srvdevices.task.inventoryFailed'));
      throw error;
    }
    if (this.config().enabled && this.config().hostNodeId === this.nodeId) this.registerInventory();
  }
  registerInventory() {
    const actor = { kind: 'agent', nodeId: this.nodeId, sessionId: 'local-inventory-service' };
    for (const resource of this.inventoryResult.resources) this.scheduler.register(actor, resource);
  }
  configure(input) {
    check(typeof input.enabled === 'boolean', m('srvdevices.task.chooseEnabled'));
    const hostNodeId = input.enabled ? text(input.hostNodeId, m('srvdevices.label.hostDevice'), 200) : this.config().hostNodeId;
    // 참여 기기에서는 주관 기기 사본 중 이 기기 에이전트의 예약만 본다(다른 기기의 예약은 이 기기가 정리할 수 없다).
    const mine = r => !this.remote?.() || r.nodeId === this.nodeId;
    if (hostNodeId !== this.config().hostNodeId && !this.skipOpenCheck)
      check(
        !this.scheduler.snapshot().reservations.some(r => mine(r) && ['queued', 'reserved', 'running', 'uncertain'].includes(r.status)),
        m('srvdevices.task.changeHost'),
        409
      );
    if (input.enabled && hostNodeId === this.nodeId) check(this.inventoryResult, m('srvdevices.task.observeFirst'), 409);
    this.store.transaction(() => {
      this.store.put('meta', { id: 'task-resource-config', enabled: input.enabled, hostNodeId });
      if (input.enabled && hostNodeId === this.nodeId) this.registerInventory();
    });
    return this.status();
  }
  status() {
    const config = this.config();
    return {
      config,
      nodeId: this.nodeId,
      phase: !config.enabled
        ? 'disabled'
        : config.hostNodeId !== this.nodeId
        ? 'remote-credentials-required'
        : this.ready()
        ? 'local-ready'
        : 'inventory-required',
      inventory: this.inventoryResult,
      inventoryPhase: this.inventoryError ? 'error' : this.inventoryResult ? 'ready' : 'loading',
      inventoryError: this.inventoryError,
      ...(this.inventoryError && this.inventoryErrorMsg ? { inventoryErrorMsg: this.inventoryErrorMsg } : {}),
      scheduler: this.scheduler.snapshot(),
      executionScope: 'managed-turn',
      hardwareJobs: this.executorBindings.size ? 'configured-local-executors' : 'external-executor-required',
      executors: [...this.executorBindings.values()],
      executions: this.store.all('deliveries').filter(d => d.resourceGate?.scope === 'managed-job').map(d => this.executor.get(d.id)).filter(Boolean).map(
        r => ({ executionId: r.executionId, executorId: r.executorId, reservationId: r.reservationId, state: r.state, verification: r.verification || null })
      )
    };
  }
  actor(session) {
    check(isManagedTransport(session) && session.nativeId, m('srvdevices.task.needAgentId'), 409);
    return { kind: 'agent', nodeId: this.nodeId, sessionId: session.nativeId };
  }
  bindingAllows(resource, binding) {
    return Boolean(
      resource
        && binding
        && binding.resourceLocalIds.includes(resource.localId)
        && (
          resource.nodeId === this.nodeId
            || (binding.sharedNoLoad && binding.resourceNodeIds.includes(resource.nodeId) && resource.details?.backend === 'virtual-no-load')
        )
    );
  }
  // 공유 설정이 된 하드웨어가 하나라도 등록돼 있는지(온라인 여부와 상관없다: 온라인인지는 허가 단계가 본다). 0개일 때만 계획 단계를 건너뛴다.
  sharedRegistered() { return this.scheduler.snapshot().resources.filter(r => r.shared === true && !r.removedAt).length; }
  // 이전 계획의 예약이 시작하지 않아 회수됐다면 다음 빈 구간을 힌트로 알려 준다(힌트일 뿐이며 자동으로 예약하지 않는다).
  rescheduleHint(run) {
    if (!run.lastRevokedAt) return '';      // 회수가 있었다는 표시(계획을 비워도 남는다)로만 판단한다
    const snapshot = this.scheduler.snapshot();
    const holding = snapshot.reservations.filter(r => ['reserved', 'running', 'uncertain'].includes(r.status));
    const free = holding.length ? Math.max(...holding.map(r => r.estimatedEndAt || 0)) : this.now();
    const when = new Date(Math.max(free, this.now())).toLocaleString('sv-SE', { timeZone: 'Asia/Seoul' });
    return projectText(this.projectOf(run), `\n이전 예약은 시작하지 않아 회수됐습니다. 다음 빈 구간은 ${when} KST부터입니다(힌트이며 감독기가 자동으로 예약하지 않습니다). 다시 쓸 때만 계획에 시작 시각을 정해 예약하세요.`,
      `\nThe previous booking did not start and was taken back. The next free slot starts at ${when} KST (a hint only; Roundtable does not book it automatically). Only if you use it again, set a start time in the plan and book it.`);
  }
  projectOf(run) { return run?.projectId ? this.store.get('projects', run.projectId) : null; }
  prompt(run, session, kind) {
    check(this.ready(), m('srvdevices.task.checkHost'), 409);
    const resources = this.scheduler.snapshot().resources.filter(
      r => r.online && (r.nodeId === this.nodeId || [...this.executorBindings.values()].some(b => b.sharedNoLoad && this.bindingAllows(r, b)))
    );
    const executors = [
      ...this.executorBindings.values()
    ].map(e => ({ id: e.id, name: e.name, resourceIds: resources.filter(r => this.bindingAllows(r, e)).map(r => r.id) }));
    const shared = this.scheduler.snapshot().resources.filter(
      r => r.online && r.shared === true
    ).map(r => ({ id: r.id, name: r.name, kind: r.kind, nodeId: r.nodeId, details: r.details }));
    const project = this.projectOf(run), honor = honorPrompt(shared, project);
    if (inEnglish(project)) return `[Agent Roundtable · Hardware booking plan]\nWork name: ${run.goal}\nWork details: ${run.description || run.goal}\nWork stage: ${kind}\nAssigned agent: ${session.name}`
      + `\nThis request only collects a plan. Do not implement, edit files, run commands, do GPU or CPU work, delegate to other agents or run tools. Propose the shared hardware you need and the expected time as JSON, then stop. Roundtable fixes the host device, who books, the goal and the permissions. `
      + `A booking is not permission to execute or to run remote work.\nRegistered shared hardware: ${JSON.stringify(resources)}\nScope managed-turn means occupancy by a managed agent request on this device. Name the shared hardware you need among CPU, memory and storage. `
      + `GPU or separate work needs a trusted dedicated runner connection listed below. Do not put arbitrary commands or executables in the JSON. Unregistered real GPU or external work is blocked. The code handles booking waits, so the model must not poll repeatedly. `
      + `The start time is in epoch milliseconds; the current time is ${this.now()}. The expected duration is a positive integer of milliseconds within 7 days.\nTrusted dedicated runner connections: ${JSON.stringify(executors)}. `
      + `Only when you choose dedicated execution, set scope to managed-job and add execution:{executorId:'registered ID',resourceId:'ID of that shared hardware',input:{}} to resourcePlan. `
      + `The runner connection validates the work input, `
      + `and an agent’s claim does not stand for completion of the work.\nThe final response is JSON {"criteria":[],"resourcePlan":{"scope":"managed-turn","resourceIds":["registered shared hardware ID"],"purpose":"why `
      + `this work uses it","startAt":${this.now()},"durationMs":60000}}. If external work is needed, instead of resourcePlan explain the required runner connection with blocked:true and summary.`
      + `${honor}${this.rescheduleHint(run)}`;
    return `[Agent Roundtable · 하드웨어 예약 계획]\n작업 이름: ${run.goal}\n할 일 세부 설명: ${run.description || run.goal}\n작업 단계: ${kind}\n담당 에이전트: ${session.name}`
      + `\n이 요청은 계획만 수집합니다. 구현·파일 수정·명령·GPU/CPU 작업·다른 에이전트 위임·도구 실행을 하지 마세요. 필요한 공유 하드웨어와 예상 시간을 JSON으로 제안하고 종료하세요. 주관 기기와 예약 주체·목표·권한은 감독기가 고정합니다. `
      + `예약은 실행 권한이나 원격 작업 실행 허가가 아닙니다.\n등록된 공유 하드웨어: ${JSON.stringify(resources)}\nscope managed-turn은 이 기기의 관리된 에이전트 요청 점유를 뜻합니다. CPU·메모리·저장소 중 필요한 공유 하드웨어를 지정하세요. `
      + `GPU/별도 작업은 아래에 명시된 신뢰된 전용 실행 연결이 있어야 합니다. 임의 명령이나 실행 파일을 JSON에 넣지 마세요. 등록되지 않은 실제 GPU·외부 작업은 차단됩니다. 예약 대기는 코드가 처리하므로 모델이 반복 조회하지 마세요. `
      + `시작 시각은 epoch milliseconds, 현재 시각 ${this.now()}. 예상 시간은 7일 이내의 양의 정수 milliseconds입니다.\n신뢰된 전용 실행 연결: ${JSON.stringify(executors)}. `
      + `전용 실행을 선택할 때만 scope를 managed-job으로 지정하고 execution:{executorId:'등록된 ID',resourceId:'해당 공유 하드웨어 ID',input:{}}를 resourcePlan에 추가하세요. `
      + `작업 입력은 해당 실행 연결이 검증하며, `
      + `작업 완료는 에이전트의 주장으로 대신하지 않습니다.\n최종 응답은 JSON {"criteria":[],"resourcePlan":{"scope":"managed-turn","resourceIds":["등록된 공유 하드웨어 ID"],"purpose":"이 작업에서 사용할 `
      + `이유","startAt":${this.now()},"durationMs":60000}}. 외부 작업이 필요하면 resourcePlan 대신 blocked:true와 summary에 필요한 실행 연결을 설명하세요.`
      + `${honor}${this.rescheduleHint(run)}`;
  }
  accept(run, delivery, session) {
    check(this.ready(), m('srvdevices.task.hostNotReady'), 409);
    const result = report(delivery.result || ''), p = result.resourcePlan;
    check(
      !result.blocked && ['managed-turn', 'managed-job', 'honor'].includes(p?.scope),
      result.blocked
        ? (result.summary ? String(result.summary).slice(0, 1000) : m('srvdevices.task.agentAsksCheck'))
        : m('srvdevices.task.checkPlan'),
      409
    );
    check(
      Array.isArray(p.resourceIds) && p.resourceIds.length > 0 && p.resourceIds.length <= 8 && new Set(p.resourceIds).size === p.resourceIds.length,
      m('srvdevices.task.pickHardware')
    );
    const known = this.scheduler.snapshot().resources;
    for (const key of p.resourceIds) {
      const resource = known.find(r => r.id === key);
      if (p.scope === 'honor') {
        checkHonorResource(resource, p);
        continue;
      }
      check(
        resource?.online
          && (
            resource.nodeId === this.nodeId || (p.scope === 'managed-job' && this.bindingAllows(resource, this.executorBindings.get(p.execution?.executorId)))
          ),
        m('srvdevices.task.allowedOnly'),
        409
      );
      if (p.scope === 'managed-turn') check(resource.kind !== 'gpu', m('srvdevices.task.gpuNeedsRunner'), 409);
    }
    let execution;
    if (p.scope === 'managed-job') {
      const binding = this.executorBindings.get(p.execution?.executorId), target = known.find(r => r.id === p.execution?.resourceId);
      check(binding && target && p.resourceIds.includes(target.id) && this.bindingAllows(target, binding), m('srvdevices.task.checkAllowed'), 409);
      check(
        p.resourceIds.every(key => {
          const r = known.find(x => x.id === key);
          return r.kind !== 'gpu' || this.bindingAllows(r, binding);
        }),
        m('srvdevices.task.noOtherGpu'),
        403
      );
      check(p.execution.input !== undefined && JSON.stringify(p.execution.input).length <= 65536, m('srvdevices.task.checkInput'));
      execution = { executorId: binding.id, resourceId: target.id, input: p.execution.input };
    }
    const actor = this.actor(session), purpose = text(p.purpose, m('srvdevices.label.purposeHardware'), 2000);
    return this.store.transaction(() => {
      const resourceIds = [...p.resourceIds].sort(), request = { purpose, startAt: p.startAt, durationMs: p.durationMs, ...honorRequestFields(p) };
      const first = this.scheduler.reserve(actor, { requestId: `${delivery.id}:${resourceIds[0]}`, resourceId: resourceIds[0], taskId: run.id, ...request });
      delete run.lastRevokedAt;      // 새 계획을 받았으니 재예약 힌트는 끝났다
      run.resourcePlan = {
        deliveryId: delivery.id,
        version: run.version,
        sessionId: session.id,
        nativeId: session.nativeId,
        kind: delivery.plannedKind,
        scope: p.scope,
        ...(execution ? { execution } : {}),
        resourceIds,
        request,
        reservationIds: [first.id],
        usedBy: null
      };
      this.store.put('runs', run);
      return run.resourcePlan;
    });
  }
  stage(run, session, kind) {
    check(this.ready(), m('srvdevices.task.checkHostNoSwitch'), 409);
    const plan = run.resourcePlan;
    if (!plan) return 'plan';
    // 시작하지 않아 회수된 예약(쓰지 않음·무응답·미룬 시한 만료·질의 한도)이 있으면 자동으로 다시 예약하지 않는다. 계획을 비우고 목표를 멈춘다.
    if (this.scheduler.snapshot().reservations.some(r => plan.reservationIds.includes(r.id) && r.cancelReason === 'start-revoked')) {
      this.cancel(run);
      run.resourcePlan = null;
      run.lastRevokedAt = this.now();
      this.store.put('runs', run);
      this.store.event('run.reservation_revoked', { runId: run.id }, this.now());
      return 'revoked';
    }
    if (plan.usedBy) {
      const previous = this.store.get(
        'deliveries',
        plan.usedBy
      ), reservations = this.scheduler.snapshot().reservations.filter(r => plan.reservationIds.includes(r.id));
      const honorStageResult = honorStage(plan, reservations);
      if (honorStageResult) return honorStageResult;
      check(
        previous
          && (previous.evaluated || ['not_sent', 'refused'].includes(previous.status))
          && reservations.every(r => ['completed', 'failed', 'cancelled'].includes(r.status)),
        m('srvdevices.task.confirmEndFirst'),
        409
      );
      return 'plan';
    }
    check(
      plan.version === run.version && plan.sessionId === session.id && plan.nativeId === session.nativeId && plan.kind === kind,
      m('srvdevices.task.planMismatch'),
      409
    );
    let snapshot = this.scheduler.tick();
    let reservations = plan.reservationIds.map(key => snapshot.reservations.find(r => r.id === key));
    // 시작 시한이 지나 주관 기기가 취소한 예약이 있으면 묶음을 풀고 같은 계획을 새 세대로 다시 예약한다(프로젝트 일시정지와 같은 경로).
    if (reservations.some(r => r?.cancelReason === 'start-timeout')) {
      this.regenerate(run, plan);
      reservations = [];
      snapshot = this.scheduler.snapshot();
    }
    check(reservations.every(r => r && ['queued', 'reserved'].includes(r.status)), m('srvdevices.task.checkExisting'), 409);
    // Acquire a bundle in a global order. Never hold a later resource while
    // waiting for an earlier one, even if an agent lists IDs in reverse order.
    while (reservations.every(r => r.status === 'reserved') && plan.reservationIds.length < plan.resourceIds.length) {
      const resourceId = plan.resourceIds[plan.reservationIds.length];
      // A project pause releases unstarted reservations; the saved plan is re-reserved under a new generation.
      const reservation = this.scheduler.reserve(
        this.actor(session),
        { requestId: `${plan.deliveryId}:${resourceId}${plan.generation ? `:g${plan.generation}` : ''}`, resourceId, taskId: run.id, ...plan.request }
      );
      plan.reservationIds.push(reservation.id);
      reservations.push(reservation);
      this.store.put('runs', run);
      snapshot = this.scheduler.snapshot();
    }
    return plan.reservationIds.length === plan.resourceIds.length
      && reservations.every(r => r.status === 'reserved' && snapshot.resources.find(x => x.id === r.resourceId)?.online)
      ? 'ready'
      : 'waiting';
  }
  regenerate(run, plan) {
    this.cancel(run);
    (plan.history ||= []).push({ at: this.now(), reason: 'start-timeout', reservationIds: [...plan.reservationIds] });
    // 기록은 최근 20개만 둔다
    plan.history = plan.history.slice(-20);
    plan.reservationIds = [];
    plan.generation = (plan.generation || 0) + 1;
    this.store.put('runs', run);
  }
  honorNotice(run) { return honorNotice(this, run); }
  honorReply(delivery, session) { return honorReply(this, delivery, session); }
  confirmCandidates() { return confirmCandidates(this); }
  confirmBody(r, askId) { return confirmBody(this, r, askId); }
  honorConfirmReply(delivery, session) { return honorConfirmReply(this, delivery, session); }
  claim(run, delivery, session) {
    check(this.stage(run, session, delivery.kind) === 'ready', m('srvdevices.task.blockUntilGrant'), 409);
    const actor = this.actor(session), plan = run.resourcePlan;
    if (plan.scope === 'honor' && plan.usedBy) return honorContinue(this, plan, delivery, session);      // 에이전트가 이미 시작한 예약 아래에서 이어 간다
    return this.store.transaction(() => {
      for (const reservationId of plan.reservationIds) {
        const result = this.scheduler.start(actor, reservationId, delivery.id);
        check(result.shouldStart, m('srvdevices.task.alreadyStarted'), 409);
      }
      plan.usedBy = delivery.id;
      delivery.resourceGate = {
        scope: plan.scope,
        reservationIds: [...plan.reservationIds],
        nodeId: this.nodeId,
        nativeId: session.nativeId,
        executionId: delivery.id,
        ...(plan.execution ? { execution: plan.execution } : {})
      };
      this.store.put('runs', run);
      this.store.put('deliveries', delivery);
    });
  }
  assertActive(delivery, session, { requireJobCompletion = false } = {}) {
    if (delivery.resourceGate?.scope === 'honor') return honorAssertActive(this, delivery, session);
    const gate = delivery.resourceGate, actor = this.actor(session), snapshot = this.scheduler.snapshot();
    check(gate && gate.executionId === delivery.id && gate.nativeId === actor.sessionId && gate.nodeId === this.nodeId, m('srvdevices.task.noRecord'), 409);
    if (requireJobCompletion && gate.scope === 'managed-job') this.jobVerification(delivery);
    check(
      gate.reservationIds.length > 0
        && gate.reservationIds.every(key => snapshot.reservations.some(
          r => r.id === key
            && r.executionId === delivery.id
            && r.sessionId === actor.sessionId
            && r.nodeId === actor.nodeId
            && ['running', 'uncertain'].includes(r.status)
        )),
      m('srvdevices.task.verifyBlocked'),
      409
    );
  }
  jobVerification(delivery) {
    const record = this.executor.get(delivery.id);
    check(
      record?.state === 'completed' && record.verification?.executionId === delivery.id && record.verification.evidence,
      m('srvdevices.task.needVerification'),
      409
    );
    check(
      delivery.resourceGate?.reservationIds.includes(record.reservationId) && record.executorId === delivery.resourceGate.execution?.executorId,
      m('srvdevices.task.verificationMismatch'),
      409
    );
    return record.verification;
  }
  prepareVerifiedResult(delivery, persist = true) {
    const verification = this.jobVerification(delivery);
    delivery.hardwareResultReady = true;
    const project = this.projectOf({ projectId: delivery.projectId ?? (delivery.runId ? this.store.get('runs', delivery.runId)?.projectId : null) });
    delivery.sentBody = projectText(project, `${delivery.body}\n[감독기가 확인한 전용 작업 검증 기록]\n${verification.evidence}\n실행 ID: ${delivery.id}\n같은 하드웨어 작업을 다시 실행하지 마세요. `
      + `저장된 결과와 목표 조건을 검토해 보고하세요.`,
    `${delivery.body}\n[Verification record of the dedicated work, checked by Roundtable]\n${verification.evidence}\nExecution ID: ${delivery.id}\nDo not run the same hardware work again. `
      + `Review the saved result against the goal conditions and report.`);
    delivery.memoryBaseBody = delivery.sentBody;      // Hardware proof only; no previously supplied advisory context.
    if (persist) this.store.put('deliveries', delivery);
  }
  async inspectExecution(delivery) {
    const record = await this.executor.inspect(delivery.id);
    delivery.hardwareExecution = { executionId: delivery.id, state: record.state, executorId: record.executorId };
    if (record.state === 'completed') this.prepareVerifiedResult(delivery, false);
    return record;
  }
  async execute(delivery, session) {
    this.assertActive(delivery, session);
    if (delivery.resourceGate.scope !== 'managed-job') return { status: 'completed' };
    if (delivery.hardwareResultReady) {
      this.prepareVerifiedResult(delivery);
      return { status: 'completed' };
    }
    const execution = delivery.resourceGate.execution, snapshot = this.scheduler.snapshot();
    const reservation = snapshot.reservations.find(r => delivery.resourceGate.reservationIds.includes(r.id) && r.resourceId === execution.resourceId);
    check(reservation, m('srvdevices.task.checkTarget'), 409);
    let outcome;
    try {
      outcome = await this.executor.run({ executionId: delivery.id, executorId: execution.executorId, reservationId: reservation.id, input: execution.input });
    }
    catch (error) {
      delivery.executorValidationFailed = !this.executor.get(delivery.id);
      this.store.put('deliveries', delivery);
      return setMsg({ status: delivery.executorValidationFailed ? 'not_sent' : 'uncertain' }, 'reason', m('srvdevices.task.checkExecution'));
    }
    delivery.hardwareExecution = { executionId: delivery.id, state: outcome.record.state, executorId: execution.executorId };
    this.store.put('deliveries', delivery);
    if (!outcome.shouldStart || !['completed', 'failed'].includes(outcome.record.state))
      return setMsg({ status: 'uncertain' }, 'reason', m('srvdevices.task.endUnconfirmed'));
    if (outcome.record.state === 'failed') return setMsg({ status: 'not_sent' }, 'reason', m('srvdevices.task.recordFailed'));
    this.prepareVerifiedResult(delivery);
    return { status: 'completed' };
  }
  complete(delivery, session) {
    if (!delivery.resourceGate || !delivery.evaluated || delivery.status !== 'succeeded' || isHonorGate(delivery)) return;
    const actor = this.actor(session);
    check(delivery.resourceGate.nativeId === actor.sessionId, m('srvdevices.task.doneConnectionChanged'), 409);
    // This is a verification record for the managed request plus its owned verifiers, never
    // evidence that an external/background GPU or hardware job has ended.
    const job = delivery.resourceGate.scope === 'managed-job' ? this.jobVerification(delivery) : null;
    const evidence = job ? `Dedicated job ${delivery.id}: ${job.evidence}; managed request and verification completed.` : `Managed request ${delivery.id}`
      + ` completed and its verifier phase ended; native session ${actor.sessionId}. `
      + `Scope is managed-turn only; no external hardware job verification record is asserted.`;
    this.store.transaction(() => {
      if (delivery.resourceGate.scope === 'managed-job') {
        const record = this.executor.get(delivery.id);
        const verified = record?.verification?.executionId === delivery.id && ['completed', 'failed'].includes(record.state);
        if (!delivery.executorValidationFailed && !verified) return;
      }
    for (const key of delivery.resourceGate.reservationIds)
      this.scheduler.finish(actor, key, { executionId: delivery.id, outcome: 'completed', evidence: evidence.slice(0, 2000) });
    });
  }
  settleNotSent(delivery, session) {
    if (!delivery.resourceGate || !['not_sent', 'refused'].includes(delivery.status)) return;
    const actor = this.actor(session);
    check(delivery.resourceGate.nativeId === actor.sessionId, m('srvdevices.task.unsentConnectionChanged'), 409);
    if (delivery.resourceGate.continuing) return;       // the earlier use under this reservation is untouched
    if (delivery.resourceGate.scope === 'managed-job') {
      const record = this.executor.get(delivery.id);
      if (!delivery.executorValidationFailed && !(record?.verification?.executionId === delivery.id && ['completed', 'failed'].includes(record.state))) return;
    }
    for (const key of delivery.resourceGate.reservationIds)
      this.scheduler.finish(actor, key, { executionId: delivery.id, outcome: 'failed', evidence: `Managed request ${delivery.id}: adapter confirmed `
        + `${delivery.status}; no active managed request remains. External hardware jobs are not included in this scope.` });
  }
  cancel(run) {
    const snapshot = this.scheduler.snapshot();
    this.store.transaction(() => {
      for (const reservation of snapshot.reservations.filter(r => r.taskId === run.id)) {
        const actor = { kind: 'agent', nodeId: reservation.nodeId, sessionId: reservation.sessionId };
        if (['queued', 'reserved'].includes(reservation.status)) this.scheduler.cancel(actor, reservation.id);
        // A promise-based reservation in use is never returned here: only the agent's confirmation (or the user) returns it.
        else if (['running', 'uncertain'].includes(reservation.status) && !isHonor(reservation)) {
          const delivery = this.store.get('deliveries', reservation.executionId);
          if (delivery?.status === 'succeeded' && delivery.finishedAt && (delivery.resourceGate?.scope !== 'managed-job' || this.jobVerification(delivery)))
            this.scheduler.finish(actor, reservation.id, { executionId: reservation.executionId, outcome: 'completed', evidence: `Managed request `
              + `${delivery.id} already completed; unsent validation was cancelled. No external job completion is asserted.` });
        }
      }
    });
  }
}
