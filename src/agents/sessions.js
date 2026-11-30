// 세션(에이전트) 생성·연결·복구·테스트·수정·재연결 메서드.
// 이 객체의 메서드는 Engine.prototype에 그대로 붙는다(this는 Engine). engine.js에서 옮기기만 했고 로직은 바꾸지 않았다.
import { restartReady } from '../goals/delivery/pipeline.js';
import { recoverOwnedBinding } from '../goals/lifecycle/recover-binding.js';
import { id, hash, check, text, directory, uuid, Fault } from '../core/util.js';
import { diagnosticMessage, maskMessage } from '../core/diagnostics.js';
import { executionEnded, editingReleased } from '../goals/states.js';
import { appFaultCode } from './providers/codex-desktop.js';
import { connectionCapabilities } from './providers/index.js';
import { modelChoice } from './models.js';
import { quietEnabled } from '../goals/quiet-v2.js';
import { transition } from '../goals/run-state.js';
import { setReason } from '../goals/quiet-classify.js';
import { m, setMsg, isMsg, render } from '../../public/i18n/index.js';

// 문장 옆의 키가 그 문장 그대로일 때만 키를 값으로 넘긴다(다른 문장에 끼워 넣을 때 화면 언어로 풀리게).
const known = (text, msg) => (msg && render(msg, 'ko') === text ? msg : text);

// 역할별 권한을 한 곳에서 정한다(만들기·기존 앱 연결(attach)·빠른 시작 프리셋이 모두 prepareSession을 거친다).
// 리뷰는 언제나 읽기 전용이다: 입력이 없거나 read-only면 read-only, workspace-write를 요청하면 공급자를 부르기 전에 400으로 거절한다.
// 그 밖의 역할은 입력한 값을 지키고, 입력이 없으면 앱 인터페이스는 workspace-write(앱의 권한 설정이 따로 적용된다), CLI는 어댑터 기본값(read-only)이다.
// 이미 저장된 세션의 권한을 소급해서 바꾸지는 않는다.
export function sessionMode({ role = 'actor', mode, interface: surface } = {}) {
  if (role === 'reviewer') {
    check(mode === undefined || mode === 'read-only', m('srvagents.agent.reviewerReadOnly'));
    return 'read-only';
  }
  return mode ?? (surface === 'app' ? 'workspace-write' : undefined);
}
export const sessions = {
  async prepareSession(input) {
    check(!this.draining, m('srvagents.agent.draining'), 409);
    check(input.interface === undefined || ['cli', 'app'].includes(input.interface), m('srvagents.agent.interface'));
    const cwd = input.interface === 'app' ? await directory(input.cwd) : await this.workFolder(input.cwd);      // 앱 연결은 이미 있는 스레드의 폴더다
    if (input.name !== undefined) text(input.name, '세션 이름', 120);
    check(input.role === undefined || ['actor', 'reviewer', 'coordinator', 'custom'].includes(input.role), m('srvagents.agent.checkRole'));
    check(input.instructions === undefined || (typeof input.instructions === 'string' && input.instructions.length <= 4000), m('srvagents.agent.instructionsLength'));
    const mode = sessionMode(input);
    return this.adapters.session({ ...input, cwd, ...(mode === undefined ? {} : { mode }) });
  },
  async createSession(input) {
    const session = await this.prepareSession(input);
    let attempt;
    if (session.connection === 'app-server') {
      const creationId = input.creationId || id();
      check(uuid(creationId), m('srvagents.create.requestId'));
      const key = `session-creation:${creationId}`, previous = this.store.get('meta', key);
      if (previous) {
        check(previous.status !== 'removed', m('srvagents.create.removedReuse'), 409);
        const same = ['provider', 'connection', 'name', 'role', 'instructions', 'cwd', 'authMode'].every(k => previous.session[k] === session[k]);
        check(same, m('srvagents.create.differentInput'), 409);
        if (previous.status === 'ready') return this.session(previous.session.id);
        if (!(previous.status === 'failed' && ['authentication', 'project/list'].includes(previous.stage) && !previous.nativeId)) {
          const error = new Fault(m('srvagents.create.alreadyReceived'), 409);
          Object.assign(error, { creationId, nativeId: previous.nativeId, stage: previous.stage });
          throw error;
        }
      }
      attempt = { id: key, creationId, kind: 'session-creation', session: { ...session }, status: 'creating', stage: 'start', createdAt: this.now() };
      this.store.put('meta', attempt);
    }
    try {
      if (session.interface === 'app') await this.adapters.createApp(session, { onProgress: progress => {
        if (attempt) {
          Object.assign(attempt, progress);
          this.store.put('meta', attempt);
        }
      } });
      if (attempt) attempt.stage = 'storage';
      this.store.transaction(() => {
        this.store.put('sessions', session);
        this.store.event('session.created', { sessionId: session.id }, this.now());
        if (attempt) this.store.put('meta', { ...attempt, session: { ...session }, nativeId: session.nativeId, status: 'ready', stage: 'ready' });
      });
    } catch (error) {
      if (attempt) {
        Object.assign(
          error,
          { creationId: attempt.creationId, nativeId: error.nativeId || attempt.nativeId, stage: error.stage || attempt.stage, connection: session.connection }
        );
        Object.assign(attempt, { status: 'failed', nativeId: error.nativeId, stage: error.stage, reason: diagnosticMessage(error.message) });
        if (error.msg) attempt.reasonMsg = maskMessage(error.msg);
        this.store.put('meta', attempt);
        this.store.event('session.creation_failed', { creationId: attempt.creationId, nativeId: attempt.nativeId, stage: attempt.stage }, this.now());
      }
      throw error;
    }
    return session;
  },
  async attachSession(input) {
    check(
      !this.draining
        && input.provider === 'codex'
        && (input.interface === undefined || input.interface === 'app')
        && ['desktop', 'app-server'].includes(input.connection),
      m('srvagents.attach.choose'),
      409
    );
    check(uuid(input.nativeId), m('srvagents.attach.nativeId'));
    check(input.mode === undefined || ['read-only','workspace-write'].includes(input.mode), m('srvagents.attach.mode'));
    const session = await this.prepareSession({ ...input, interface: 'app' });
    session.nativeId = input.nativeId.toLowerCase();
    session.appHostId = input.appHostId === undefined ? 'local' : text(input.appHostId, '기존 앱 호스트', 200);
    const observed = await this.adapters.inspectExisting(session, { requireCwd: true });
    check(
      observed.nativeId === session.nativeId && observed.cwd === session.cwd && ['idle','prepared'].includes(observed.state),
      m('srvagents.attach.verify'),
      409
    );
    check(!input.appHostId || input.appHostId === 'local' || observed.appHostId === input.appHostId, m('srvagents.attach.host'), 409);
    session.appHostId = observed.appHostId || session.appHostId;
    session.appUrl = `codex://threads/${session.nativeId}`;
    session.state = observed.state;
    return this.store.transaction(() => {
      const existing = this.store.all('sessions').find(s => s.provider === session.provider && s.nativeId === session.nativeId);
      if (existing) {
        check(['cwd','mode','connection','role','instructions','name'].every(k => existing[k] === session[k]), m('srvagents.attach.unchanged'), 409);
        this.assertSessionEditable(existing);
        return existing;
      }
      check(!this.draining, m('srvagents.agent.draining'), 409);
      this.store.put('sessions', session);
      this.store.event(
        'session.attached',
        { sessionId: session.id, nativeId: session.nativeId, action: 'read-only verification; no creation or send' },
        this.now()
      );
      return session;
    });
  },
  async recoverSessionCreation(input) {
    check(!this.draining, m('srvagents.agent.draining'), 409);
    let session, attempt;
    if (input.creationId) {
      check(uuid(input.creationId), m('srvagents.create.requestId'));
      attempt = this.store.get('meta', `session-creation:${input.creationId}`);
      check(attempt?.kind === 'session-creation', m('srvagents.create.notFound'), 404);
      check(attempt.status !== 'removed', m('srvagents.create.removedRecover'), 409);
      if (attempt.status === 'ready') return this.session(attempt.session.id);
      session = { ...attempt.session, nativeId: attempt.nativeId };
    } else {
      // Explicit recovery of a known pre-journal failure; never creates a native thread.
      check(uuid(input.nativeId), m('srvagents.create.recoverId'));
      session = {
        ...await this.prepareSession({ ...input, provider: 'codex', interface: 'app', connection: 'app-server', authMode: 'subscription' }),
        nativeId: input.nativeId
      };
    }
    this.assertSessionNotRemoved(session, attempt);
    check(uuid(session.nativeId), m('srvagents.create.noIdYet'), 409);
    const existing = this.store.all('sessions').find(s => s.provider === 'codex' && s.connection === 'app-server' && s.nativeId === session.nativeId);
    if (existing) {
      check(['name', 'role', 'instructions', 'cwd'].every(k => existing[k] === session[k]), m('srvagents.create.registeredDiffers'), 409);
      return existing;
    }
    try {
      await this.adapters.recoverCreatedSession(session);
    }
    catch (error) {
      const fault = new Fault(m('srvagents.create.recoveryFailed', known(diagnosticMessage(error.message), error.msg)), error.status || 502);
      Object.assign(fault, { stage: 'creation/recover', nativeId: session.nativeId, creationId: attempt?.creationId });
      throw fault;
    }
    return this.store.transaction(() => {
      this.assertSessionNotRemoved(session, attempt);
      const registered = this.store.all('sessions').find(s => s.provider === 'codex' && s.connection === 'app-server' && s.nativeId === session.nativeId);
      if (registered) {
        check(['name', 'role', 'instructions', 'cwd'].every(k => registered[k] === session[k]), m('srvagents.create.registeredDiffers'), 409);
        return registered;
      }
      this.store.put('sessions', session);
      this.store.event('session.created', { sessionId: session.id, recovered: true, nativeId: session.nativeId }, this.now());
      if (attempt) this.store.put('meta', { ...attempt, session: { ...session }, status: 'ready', stage: 'ready' });
      return session;
    });
  },
  testSession(key, { forRun = null } = {}) {
    check(!this.intakeLeadClaims?.has(key), m('srvagents.agent.intakeBusy'), 409);
    check(!this.draining, m('srvagents.agent.draining'), 409);
    const session = this.session(key);
    check(session.transport === 'managed', m('srvagents.test.manualWaiting'));
    check(session.interface !== 'app', m('srvagents.test.cliOnly'));
    check(!this.editingSessions.has(key), m('srvagents.agent.editingCheck'), 409);
    check(session.state !== 'terminal', m('srvagents.test.inTerminal'), 409);      // 터미널의 대화와 같은 대화를 동시에 쓰지 않는다
    check(!this.running.has(key) && !['working', 'unknown'].includes(session.state), m('srvagents.test.busy'), 409);
    check(session.connectionTest?.status !== 'uncertain', m('srvagents.test.priorUncertain'), 409);
    const busy = this.store.where('deliveries', 'sessionId', key).some(d => ['claimed', 'running', 'uncertain', 'queued'].includes(d.status));
    check(!busy, m('srvagents.test.openDelivery'), 409);
    // 자동 연결 테스트(첫 작업 전달 직전)만 예외다: 그 세션을 쓰는 미종료 목표가 이 목표 하나이고 그 세션으로 보낸 전달이 없을 때 허용한다.
    const users = this.store.all('runs').filter(r => !executionEnded(r.status) && (r.sessionId === key || r.reviewerId === key || r.workerId === key));
    const sent = this.store.where('deliveries', 'sessionId', key).length > 0;      // 이 에이전트로 이미 보낸 요청이 있으면 자동 테스트도 하지 않는다
    const ownStart = forRun !== null && users.length === 1 && users[0].id === forRun && !sent;
    const ownRun = forRun !== null && users.length === 1 && users[0].id === forRun;
    check(!users.length || ownStart, ownRun && sent
      ? m('srvagents.test.hasHistory')
      : m('srvagents.test.usedByGoal'), 409);
    // 목표가 일시정지해 다음 요청을 보류한 같은 목표의 테스트는 처음부터가 아니라 남은 단계부터 이어 간다(첫 요청·UUID 검증을 되풀이하지 않는다).
    // 체크포인트가 만들어진 뒤 에이전트가 다시 연결됐거나(instance) 다른 세션 ID로 바뀌었다면 이어 가지 않고 처음부터 확인한다.
    const prior = session.connectionTest, saved = prior?.checkpoint;
    const carry = forRun !== null && prior?.status === 'paused' && prior.forRun === forRun && saved
      && saved.nativeId === (session.nativeId || null) && saved.instance === session.instance ? prior : null;
    const attempt = id();
    session.connectionTest = {
      id: attempt,
      status: 'running',
      forRun,
      ...(forRun ? {forRunVersion:this.run(forRun).version} : {}),
      phase: 'preflight',
      modelCalls: carry?.modelCalls || 0,
      responses: carry?.responses || [],
      checkpoint: carry?.checkpoint || null,
      ...(carry?.boundNativeId ? { boundNativeId: carry.boundNativeId } : {}),
      startedAt: this.now()
    };
    setMsg(session.connectionTest, 'reason', m('srvagents.test.preflight'));
    session.state = 'working';
    this.store.transaction(() => {
      this.store.put('sessions', session);
      this.store.event('session.testing', { sessionId: key }, this.now());
    });
    const controller = new AbortController(), job = { controller, promise: null, runId: forRun, sessionId: key, deliveryId: null, kind: 'connection-test' };
    this.running.set(key, job);
    job.promise = this.connectionRoundtrip(session, attempt, controller.signal).catch(() => {
      this.connectionResult(key, attempt, 'uncertain', m('srvagents.test.noResult'));
    }).finally(() => this.running.delete(key));
    return session;
  },
  // 관리 CLI 에이전트는 첫 작업 전달 직전에 연결을 한 번 확인한다. 앱 에이전트와 직접 확인 연결은 대상이 아니다.
  // 연결 테스트 기록이 있으면 성공한 것만 통과시킨다(첫 턴에서 UUID가 저장된 뒤 실패·불확실해진 테스트도 통과하지 못한다).
  // 기록이 없을 때만 UUID(옛 방식의 실제 턴)가 있으면 생략한다. 실패(blocked) 기록 뒤에 그 에이전트의 작업·리뷰 전달이 성공했다면
  // 실제 턴이 테스트 이후에 통과한 것이므로 통과로 본다(수동 테스트는 실패했지만 이후 목표를 정상으로 돌린 에이전트). 불확실 기록은 예외 없이 막는다.
  needsConnectionTest(session) {
    if (session.transport !== 'managed' || session.interface === 'app') return false;
    const test = session.connectionTest;
    if (!test) return !session.nativeId;
    if (test.status === 'succeeded') return false;
    if (test.status !== 'blocked') return true;
    const since = test.finishedAt ?? test.startedAt ?? 0;
    return !this.store.where('deliveries', 'sessionId', session.id).some(
      d => ['work', 'review'].includes(d.kind) && d.status === 'succeeded' && (d.finishedAt ?? d.createdAt ?? 0) > since
    );
  },
  // 스케줄러가 시작하려는 목표마다 부른다. 목표가 쓰는 에이전트(작업 담당, 있으면 리뷰)를 차례로 테스트하며, 기다려야 하거나(테스트 중)
  // 멈춰야 하면(실패) true를 돌려주고 run의 상태·사유를 직접 바꾼다. 모두 통과해야 false다.
  connectionGate(run, sessionIds) {
    if (!this.connectionGateEnabled) return false;
    for (const sessionId of new Set(sessionIds.filter(Boolean))) {
      const session = this.session(sessionId);
      if (this.needsConnectionTest(session)) return this.connectionGateFor(run, sessionId, session);
    }
    run.connectionCheck = null;
    run.connectionWaits = 0;
    run.connectionWaitReason = null;
    return false;
  },
  connectionGateFor(run, sessionId, session) {
    const test = session.connectionTest, sentence = text => String(text || '').replace(/[.\s]+$/, '');
    const stop = (reason, failed) => {
      transition(run, 'blocked');
      setReason(run, String(reason), 'connection');
      run.reasonMsg = reason;
      run.connectionCheck = 'failed';
      run.connectionFailedId = failed?.id ?? null;
      run.connectionWaits = 0;
      run.connectionWaitReason = null;
      this.store.event('run.connection_failed', { runId: run.id, sessionId }, this.now());
      return true;
    };
    const waiting = m('srvagents.test.waiting');
    if (test?.status === 'running') {
      run.connectionCheck = 'running';
      setMsg(run, 'reason', waiting);
      return true;
    }
    const uncertain = m('srvagents.test.failedUncertain');
    // 서버 재시작으로 중단된 테스트(모델 호출 0회)는 실패가 아니다: 실패 카드 없이 바로 새 테스트를 한다.
    const interrupted = test?.interrupted === true && test.status === 'blocked';
    if (test?.status === 'uncertain' && test.forRun === run.id) return stop(uncertain, test);
    if (test?.forRun === run.id && test.status === 'blocked' && !interrupted && run.connectionFailedId !== test.id)
      return stop(m('srvagents.test.failedRetry', known(test.reason || '', test.reasonMsg)), test);
    try {
      this.testSession(sessionId, { forRun: run.id });
    } catch (error) {
      if (test?.status === 'uncertain') return stop(uncertain, test);
      if (error.status === 409) {
        // 같은 이유로 세 번 연속 기다리게 되면 계속 기다리지 않고 원인과 함께 멈춘다.
        const why = sentence(error.message), detail = known(error.message, error.msg);
        run.connectionWaits = run.connectionWaitReason === why ? (run.connectionWaits || 0) + 1 : 1;      // 같은 이유일 때만 센다
        run.connectionWaitReason = why;
        if (run.connectionWaits >= 3) return stop(m('srvagents.test.failedRepeated', detail), test);
        run.connectionCheck = 'running';
        setMsg(run, 'reason', m('srvagents.test.deferred', detail));
        return true;
      }
      return stop(m('srvagents.test.failedCheck', known(error.message, error.msg)), test);
    }
    run.connectionCheck = 'running';
    run.connectionWaits = 0;
    run.connectionWaitReason = null;
    setMsg(run, 'reason', waiting);
    return true;
  },
  // 연결 테스트 실패 뒤 다시 시도, 또는 서버 재시작으로 중단된 테스트 뒤 재개: 끊김이 된 에이전트를 시작 가능 상태로 되돌린다(새 테스트가 준비 검사부터 다시 확인한다).
  resetFailedConnection(run, session) {
    const test = session.connectionTest;
    const failed = run.connectionFailedId && test?.id === run.connectionFailedId && test.status === 'blocked';
    const interrupted = test?.interrupted === true && test.status === 'blocked';
    if ((failed || interrupted) && session.state === 'disconnected') {
      session.state = 'prepared';
      // 실패한 테스트가 저장한 UUID로 성공한 회차가 한 번도 없으면 CLI가 그 세션을 저장하지 않았을 수 있다. 비우고 새 2회 테스트로 다시 확인한다.
      const bound = test.boundNativeId;
      if (bound && session.nativeId === bound && !(test.responses || []).some(r => r.status === 'succeeded' && r.nativeId === bound)) session.nativeId = null;
      // 아직 UUID가 없는 에이전트는 실패한 테스트가 --session-id <requestedId>로 새 세션을 열었을 수 있다(CLI가 저장했다면 같은 ID는 다시 쓸 수 없다). 새 ID로 바꾼다.
      if (!session.nativeId) session.requestedId = id();
      this.store.put('sessions', session);
    }
  },
  // 앱 실행 컨텍스트가 오래된 오류는 세션을 끊김으로 표시하고 안내를 남긴다(자동으로 갱신하지 않는다). 이벤트는 처음 표시할 때 한 번만 남긴다.
  noteAppFault(sessionId, error) {
    const code = appFaultCode(error);      // 서비스 재시작·실행 파일 없음은 refresh로 고쳐지지 않는다
    if (!code) return;
    this.store.transaction(() => {
      const session = this.store.get('sessions', sessionId);
      if (!session) return;
      const first = session.connectionIssue?.code !== code;
      delete session.restartRecovered;session.state = 'disconnected';
      session.connectionIssue = { code, message: error.message, ...(error.msg ? { messageMsg: error.msg } : {}), at: session.connectionIssue?.code === code ? session.connectionIssue.at : this.now() };
      this.store.put('sessions', session);
      if (first) this.store.event('session.app_context_stale', { sessionId }, this.now());
    });
  },
  async inspectApp(session, options) {
    try {
      return await this.adapters.inspectExisting(session, options);
    }
    catch (error) {
      this.noteAppFault(session.id, error);
      throw error;
    }
  },
  connectionResult(key, attempt, status, reason) {
    const current = this.session(key);
    if (current.connectionTest?.id !== attempt) return;
    this.store.transaction(() => {
      current.connectionTest.status = status;
      // reason: m()이면 문장과 키를 함께, 밖에서 온 글이면 문장만(앞 단계의 키는 지운다).
      if (isMsg(reason)) setMsg(current.connectionTest, 'reason', reason);
      else { current.connectionTest.reason = reason;delete current.connectionTest.reasonMsg; }
      current.connectionTest.finishedAt = this.now();
      const resting = current.nativeId ? 'idle' : 'prepared';
      current.state = status === 'succeeded' ? 'idle' : status === 'uncertain' ? 'unknown' : status === 'paused' ? resting : 'disconnected';
      this.store.put('sessions', current);
      this.store.event('session.tested', { sessionId: key, status }, this.now());
    });
  },
  connectionHold(runId) {
    if (!runId) return false;
    const run = this.store.get('runs', runId);
    return !run || executionEnded(run.status) || ['pausing', 'paused'].includes(run.status);
  },
  async connectionRoundtrip(original, attempt, signal) {
    const readiness = await this.adapters.diagnose(original, { retry: true });
    let current = this.session(original.id);
    current.connectionTest.readiness = readiness;
    this.store.put('sessions', current);
    if (!readiness.canTest) {
      this.connectionResult(original.id, attempt, 'blocked', m('srvagents.join.space', ...readiness.checks.filter(c => c.status === 'blocked').map(c => c.detailMsg || c.detail)));
      return;
    }
    const checkpoint = current.connectionTest.checkpoint || null;
    const token = checkpoint?.token || `ROUNDTABLE_${id()}`, newSession = checkpoint ? checkpoint.newSession : !original.nativeId;
    const start = this.now();
    for (let turn = checkpoint?.nextTurn || 0; turn < (newSession ? 2 : 1); turn++) {
      if (signal.aborted || this.draining) {
        this.connectionResult(original.id, attempt, 'blocked', m('srvagents.test.cancelled'));
        return;
      }
      // 목표(또는 프로젝트)가 일시정지·종료됐다면 다음 요청은 새 발송이므로 보내지 않고 여기서 멈춘다. 재개하면 같은 UUID로 남은 단계만 이어 간다.
      if (this.connectionHold(current.connectionTest.forRun)) {
        const held = this.session(original.id);
        held.connectionTest.checkpoint = { token, newSession, nextTurn: turn, nativeId: held.nativeId || null, instance: held.instance };
        this.store.put('sessions', held);
        this.connectionResult(original.id, attempt, 'paused', m('srvagents.test.paused'));
        return;
      }
      if (this.now() - start >= 120000) {
        this.connectionResult(original.id, attempt, 'blocked', m('srvagents.test.timeLimit'));
        return;
      }
      this.store.transaction(()=>{
        current = this.session(original.id);
        current.connectionTest.phase = turn ? 'resume' : 'response';
        current.connectionTest.modelCalls++;this.store.put('sessions', current);
      });
      this.store.event(
        'session.test_progress',
        { sessionId: current.id, phase: current.connectionTest.phase, modelCalls: current.connectionTest.modelCalls },
        this.now()
      );
      const body = turn ? 'This is the same connection test. Without tools or agents, reply only with the exact ROUNDTABLE_ token from the previous request.'
        : `This is a connection test only. Do not use tools, change files, or spawn agents. Remember ${token} and reply only with that exact token.`;
      const bind = nativeId => {
        const s = this.session(original.id);
        check(s.instance === original.instance && s.connectionTest?.id === attempt && uuid(nativeId), m('srvagents.test.targetChanged'));
        check(!s.nativeId || s.nativeId === nativeId, m('srvagents.test.uuidMismatch'));
        check(
          !this.store.all('sessions').some(other => other.id !== s.id && other.provider === s.provider && other.nativeId === nativeId),
          m('srvagents.test.otherUuid')
        );
        const pending=s.connectionTest.boundNativeId;check(!pending || pending===nativeId,m('srvagents.test.uuidMismatch'));
        const changed = s.nativeId !== nativeId;
        if (changed) s.connectionTest.boundNativeId = nativeId;
        s.nativeId = nativeId;
        this.store.put('sessions', s);
        if (changed) this.store.event('session.identified', { sessionId: s.id }, this.now());
      };
      let result;
      result = await this.deliverAgent({ ...current, nativeId:current.nativeId || current.connectionTest.boundNativeId || null, mode: 'read-only' }, { body, ...(current.connectionTest.forRun ? { runId: current.connectionTest.forRun } : {}) }, {
        signal, timeoutMs: Math.max(100, 120000 - (this.now() - start)),
        onEvent: event => { if (event.kind === 'identity') bind(event.nativeId); }
      });
      if (result.nativeId) bind(result.nativeId);
      current = this.session(original.id);
      current.connectionTest.authSource = result.authSource || null;
      current.connectionTest.lastOutcome = result.status;
      current.connectionTest.responses.push({
        turn: turn + 1,
        nativeId: result.nativeId || null,
        at: this.now(),
        status: result.status,
        tokenMatched: result.result?.includes(token) || false,
        resultHash: result.result ? hash(result.result) : null,
        telemetry: result.telemetry ?? null
      });
      if (result.status === 'not_sent') current.connectionTest.modelCalls--;
      this.store.put('sessions', current);
      if (result.status !== 'succeeded') {
        this.connectionResult(original.id, attempt, result.status === 'uncertain' ? 'uncertain' : 'blocked', result.reason ? known(result.reason, result.reasonMsg) : m('srvagents.test.refused'));
        return;
      }
      if (!(current.nativeId || current.connectionTest.boundNativeId) || !result.result?.includes(token)) {
        this.connectionResult(original.id, attempt, 'blocked', m('srvagents.test.unverified'));
        return;
      }
    }
    this.connectionResult(
      original.id,
      attempt,
      'succeeded',
      m(newSession ? 'srvagents.test.passedNew' : 'srvagents.test.passed')
    );
  },
  // 「상태 풀기」: 거절·승인 요청 뒤 approval_required로 남은 세션을 idle로 되돌린다. 방해금지 중에는 가드가 맡고, 진행 중인 전달이 있으면 하지 않는다.
  clearApprovalState(key) {
    const session = this.session(key);
    check(session.state === 'approval_required', m('srvagents.agent.noApprovalState'), 409);
    check(!this.running.has(key), m('srvagents.agent.workRunning'), 409);
    const open = ['queued', 'waiting_for_binding', 'claimed', 'running', 'uncertain'];
    check(!this.store.where('deliveries', 'sessionId', key).some(d => open.includes(d.status)), m('srvagents.agent.openDeliveryClear'), 409);
    check(!this.store.all('projects').some(p => quietEnabled(p) && [p.roles?.leadSessionId, p.roles?.workerSessionId, p.roles?.agentSessionId, p.roles?.reviewerSessionId, p.intake?.lead?.sessionId].includes(key)),
      m('srvagents.agent.quietRecovers'), 409);
    session.state = 'idle';
    this.store.transaction(() => { this.store.put('sessions', session);this.store.event('session.approval_cleared', { sessionId: key }, this.now()); });
    return session;
  },
  // 서버를 다시 띄운 직후 아직 쓰지 않은 세션(restartRecovered)은 끊김이 아니다: 다시 시도·목표 재개에서 곧바로 쓸 수 있게 되돌린다(앱 연결·터미널은 제외, 그쪽은 확인이 필요하다).
  // 재시작 표식만 있는 세션이 지금 「쓸 때 다시 연결」로 되살릴 수 있는가(되살리지는 않는다): 선택 목록·검사가 이 세션을 쓸 수 있는 것으로 볼지 정할 때 쓴다.
  canReviveRestarted(key) {
    const session = key ? this.store.get('sessions', key) : null;
    if (!restartReady(session)) return false;
    return !(this.running.has(key) || this.store.where('deliveries', 'sessionId', key).some(d => ['claimed', 'running', 'uncertain'].includes(d.status)));
  },
  reviveRestarted(key) {
    if (!this.canReviveRestarted(key)) return false;
    this.store.transaction(() => {
      const before = this.store.get('sessions', key);
      const after = this.store.update('sessions', key, fresh => { fresh.instance = id();fresh.state = fresh.nativeId ? 'idle' : 'prepared';delete fresh.restartRecovered;delete fresh.connectionIssue; });
      recoverOwnedBinding(this.store, before, after, `reconnect:${after.instance}`);      // 목표가 맡긴 에이전트라는 기록을 새 세대로 잇는다(목표 시작 이어가기·끝난 뒤 정리)
      this.store.event('session.reconnected', { sessionId: key, why: 'restart_recovered' }, this.now());
    });
    return true;
  },
  async reconnect(key, { by = 'local' } = {}) {
    const session = this.session(key);
    check(!this.intakeLeadClaims?.has(key), m('srvagents.agent.intakeBusy'), 409);
    check(!this.editingSessions.has(key), m('srvagents.agent.editingCheck'), 409);
    // 터미널에서 쓰던 세션의 「연결 확인」은 돌려주기다: 등록 세대(instance)를 바꾸면 큐의 요청이 취소되므로 상태만 되돌려 큐가 이어지게 한다.
    if (session.state === 'terminal') return this.terminalReturn(session, 'reconnect', by);
    check(session.transport === 'managed', m('srvagents.mailbox.newCode'));
    check(!this.running.has(key), m('srvagents.agent.reconnectRunning'), 409);
    check(!this.store.where('deliveries', 'sessionId', key).some(d => d.status === 'uncertain'), m('srvagents.delivery.checkUncertain'), 409);
    check(await directory(session.cwd) === session.cwd, m('srvagents.agent.folderChanged'));
    // Checking an existing app binding must never restart a provider or send a
    // preparation turn (especially after a web server restart).
    const observed = session.interface === 'app' && session.nativeId ? await this.inspectApp(session) : null;
    const current = this.session(key);
    check(!this.intakeLeadClaims?.has(key), m('srvagents.agent.intakeBusy'), 409);
    check(current.instance === session.instance && (current.revision || 0) === (session.revision || 0)
      && ['nativeId', 'role', 'mode', 'model', 'effort', 'instructions', 'transport', 'interface', 'state'].every(k => (current[k] ?? null) === (session[k] ?? null))
      && !this.store.get('meta', `session-history:${key}`), m('srvagents.agent.changedWhileChecking'), 409);
    const wasTerminal = session.state === 'terminal';
    if (wasTerminal) this.store.event('session.terminal_closed', { sessionId: key, why: 'reconnect' }, this.now());
    let written;
    this.store.transaction(() => {      // 기다리기 전에 읽은 옛 객체가 아니라 지금 저장된 세션을 고쳐 쓴다(D31): 조회 중 바뀐 다른 필드를 지우지 않는다
      const before = this.store.get('sessions', key);
      written = this.store.update('sessions', key, fresh => {
        fresh.instance = id();
        fresh.state = observed?.state || (fresh.nativeId ? 'idle' : 'prepared');      // 터미널에서 쓰던 세션도 연결 확인으로 돌려받는다
        delete fresh.terminalSince;
        delete fresh.connectionIssue;
      });
      recoverOwnedBinding(this.store, before, written, `reconnect:${written.instance}`);
      this.store.event('session.reconnected', { sessionId: key }, this.now());
    });
    return written;
  },
  assertSessionEditable(session) {
    check(!this.draining, m('srvagents.agent.draining'), 409);
    check(!this.intakeLeadClaims?.has(session.id), m('srvagents.agent.intakeBusy'), 409);
    check(
      !this.running.has(session.id) && !['working', 'unknown', 'approval_required'].includes(session.state),
      m('srvagents.agent.editBusy'),
      409
    );
    const open = ['queued', 'waiting_for_binding', 'claimed', 'running', 'uncertain'];
    const delivery = this.store.where('deliveries', 'sessionId', session.id).find(d => open.includes(d.status));
    check(!delivery, m('srvagents.agent.editDelivery', delivery?.status || ''), 409);
    const run = this.store.all('runs').find(r => !editingReleased(r.status) && [r.sessionId, r.reviewerId, r.workerId].includes(session.id));
    check(!run, m('srvagents.agent.editOpenGoal', run?.status || ''), 409);
  },
  // 만든 뒤 허용 범위 바꾸기: 파일 수정 허용(workspace-write)과 읽기 전용(read-only)을 오간다. 진행 중 목표·대기 전달이 없을 때만, 다음 전달부터 적용된다.
  // 공급자 플래그는 기존 생성 화면과 같다(Codex 샌드박스, Claude 도구 제한, Gemini 승인 모드). 폴더는 바꿀 수 없다.
  setSessionMode(key, mode) {
    const session = this.session(key);
    check(['read-only', 'workspace-write'].includes(mode), m('srvagents.agent.chooseMode'));
    check(session.transport === 'managed', m('srvagents.mailbox.mode'), 409);
    check(!this.editingSessions.has(key), m('srvagents.agent.editingChange'), 409);
    check(!(session.role === 'reviewer' && mode === 'workspace-write'), m('srvagents.agent.reviewerUseWorker'));
    // 연결 테스트처럼 목표 없이 진행 중인 전달이나 작업·확인 대기 상태에서는 바꾸지 않는다(다음 전달부터 적용되는 규칙을 지킨다).
    check(!this.running.has(key) && !['working', 'unknown', 'approval_required'].includes(session.state), m('srvagents.agent.modeBusy'), 409);
    this.assertSessionEditable(session);
    if (session.mode === mode) return session;
    session.mode = mode;
    this.store.transaction(() => {
      this.store.put('sessions', session);
      this.store.event('session.mode', { sessionId: key, mode }, this.now());
    });
    return session;
  },
  // 만든 뒤 모델·추론 강도 바꾸기(WO-10): 관리 CLI 세션만(앱 연결은 앱이 정한다). 진행 중 목표·대기 전달이 없을 때만, 다음 전달부터 적용된다.
  // 값을 빼면(null) 공급자 기본으로 돌아간다. 모델을 부르지 않는다.
  setSessionModel(key, input = {}, { by = 'local' } = {}) {
    const session = this.session(key);
    check(input !== null && typeof input === 'object' && !Array.isArray(input), m('srvagents.model.choiceShape'));
    check(Object.keys(input).every(k => ['model', 'effort'].includes(k)), m('srvagents.model.onlyModelEffort'));
    check(connectionCapabilities(session).modelControl, m('srvagents.model.setInApp'), 409);
    check(!this.editingSessions.has(key), m('srvagents.agent.editingChange'), 409);
    this.assertSessionEditable(session);
    const chosen = modelChoice(session.provider, { model: input.model === undefined ? session.model : input.model,
      effort: input.effort === undefined ? session.effort : input.effort });
    if (chosen.model === (session.model ?? null) && chosen.effort === (session.effort ?? null)) return session;
    Object.assign(session, chosen);
    this.store.transaction(() => {
      this.store.put('sessions', session);
      this.store.event('session.model', { sessionId: key, model: chosen.model, effort: chosen.effort, by }, this.now());
    });
    return session;
  },
  async updateSession(key, input) {
    const original = this.session(key);
    check(!this.editingSessions.has(key), m('srvagents.agent.alreadyEditing'), 409);
    this.assertSessionEditable(original);
    check(
      Object.keys(input).every(k => ['name', 'role', 'instructions', 'revision', 'connection'].includes(k)),
      m('srvagents.agent.editableFields')
    );
    const connection = input.connection === undefined ? original.connection : input.connection;
    const switching = connection !== original.connection;
    check(
      !switching
        || (
          original.provider === 'codex'
            && original.interface === 'app'
            && original.transport === 'managed'
            && original.connection === 'app-server'
            && connection === 'desktop'
        ),
      m('srvagents.agent.supportedSwitch'),
      409
    );
    if (switching) {
      check(!this.switchingConnection, m('srvagents.agent.switching'), 409);
      const managed = this.store.all('sessions').filter(s => s.provider === 'codex' && s.interface === 'app' && s.connection === 'app-server');
      check(
        !managed.some(s => this.running.has(s.id) || ['working', 'unknown', 'approval_required'].includes(s.state)),
        m('srvagents.agent.switchAfterWork'),
        409
      );
      check(
        !this.store.all('deliveries').some(
          d => managed.some(s => s.id === d.sessionId) && ['queued', 'waiting_for_binding', 'claimed', 'running', 'uncertain'].includes(d.status)
        ),
        m('srvagents.agent.switchAfterDelivery'),
        409
      );
    }
    check(input.revision === undefined || input.revision === (original.revision || 0), m('srvagents.agent.revisionChanged'), 409);
    const name = input.name === undefined ? original.name : text(input.name, '세션 이름', 120);
    check(!/[\x00-\x1f\x7f]/.test(name), m('srvagents.agent.nameCharacters'));
    const role = input.role === undefined ? original.role : input.role;
    check(['actor', 'reviewer', 'coordinator'].includes(role) || (role === 'custom' && role === original.role), m('srvagents.agent.checkRole'));
    const instructions = input.instructions === undefined ? original.instructions || '' : input.instructions;
    check(typeof instructions === 'string' && instructions.length <= 4000, m('srvagents.agent.instructionsLength'));
    const changes = { name, role, instructions, ...(switching ? { connection } : {}) };
    this.editingSessions.add(key);
    if (switching) this.switchingConnection = true;
    try {
      const observed = await this.adapters.updateSession(original, changes);
      const current = this.session(key);
      check(current.instance === original.instance && (current.revision || 0) === (original.revision || 0), m('srvagents.agent.changedWhileEditing'), 409);
      this.assertSessionEditable(current);
      const updated = {
        ...current,
        ...changes,
        ...(name !== original.name ? { nameSource: 'user' } : {}),      // 사용자가 직접 지은 이름은 자동 이름(프로젝트 · 역할 · 모델)이 바꾸지 않는다
        ...(switching ? { instance: id(), appHostId: 'local', appUrl: `codex://threads/${current.nativeId}` } : {}),
        ...(role === 'reviewer' && current.mode === 'workspace-write' ? { mode: 'read-only' } : {}),      // 리뷰로 바꾸면 읽기 전용으로 내린다
        ...(observed?.state ? { state: observed.state } : {}),
        revision: (current.revision || 0) + 1,
        updatedAt: this.now()
      };
      this.store.transaction(() => {
        this.store.put('sessions', updated);
        this.store.event(
          'session.updated',
          {
            sessionId: key,
            revision: updated.revision,
            previousRole: current.role,
            role,
            ...(switching ? { previousConnection: current.connection, connection } : {}),
            fields: Object.keys(changes).filter(k => changes[k] !== current[k])
          },
          this.now()
        );
      });
      return updated;
    } catch (error) {
      const fault = new Fault(diagnosticMessage(error.message), error.status || 502);
      if (error.msg) fault.msg = error.msg;
      Object.assign(fault, { stage: 'session/edit', nativeId: original.nativeId, connection: original.connection });
      throw fault;
    } finally {
      this.editingSessions.delete(key);
      if (switching) this.switchingConnection = false;
    }
  },
};
