import { spawn } from 'node:child_process';
import { planItems } from './stream-entries.js';
import { codexThreadConfig } from './codex-permissions.js';
import { createInterface } from 'node:readline';
import { authEnvironment } from '../auth.js';
import { check, directory, uuid, Fault } from '../../core/util.js';
import { diagnosticMessage } from '../../core/diagnostics.js';
import { VERSION } from '../../core/version.js';
import { APPROVAL_METHODS } from '../approvals.js';
import { boundReply, deliveryMarker, englishRequest } from './binding.js';
import { managedResultIntegrity } from '../result-integrity.js';
import { m, setMsg } from '../../../public/i18n/index.js';

// 승인·질문 요청에는 사람 대신 답하지 않는다. 메서드마다 응답 형식이 달라서(app-server 스키마 기준) 형식에 맞는 거절을 돌려준다.
export function refusalResult(method) {
  if (method === 'item/commandExecution/requestApproval' || method === 'item/fileChange/requestApproval') return { decision: 'decline' };
  if (method === 'item/permissions/requestApproval') return { permissions: {}, scope: 'turn' };      // 아무 권한도 주지 않는다
  if (method === 'item/tool/requestUserInput') return { answers: {} };
  if (method === 'mcpServer/elicitation/request') return { action: 'decline' };      // 폼 입력 요청도 사람 대신 답하지 않는다
  return null;
}

// Public app-server JSON-RPC over owned stdio, independent of the desktop app pipe.
export class CodexAppServer {
  constructor({ spawnProcess = spawn, env = process.env, experimentalApi = false, cwd, authMode = 'subscription', timeoutMs = 30000 } = {}) {
    this.spawnProcess = spawnProcess;
    this.env = authEnvironment(authMode, env);
    this.cwd = cwd;
    this.authMode = authMode;
    this.timeoutMs = timeoutMs;
    this.experimentalApi = experimentalApi;
    this.pending = new Map();
    this.sequence = 0;
    this.listeners = new Set();
    this.protocolFaultEpoch = 0;
    this.holders = new Map();      // threadId → 허가 요청을 사용자에게 묻는 함수(deliver가 요청 동안만 등록한다)
  }
  async connect() {
    check(!this.closed, m('srvagents.codexManaged.closed'));
    if (this.starting) return this.starting;
    if (this.child) return;
    this.starting = (async () => {
      const child = this.spawnProcess(
        'codex',
        ['app-server', '-c', `forced_login_method=${JSON.stringify(this.authMode === 'api' ? 'api' : 'chatgpt')}`, '-c', 'model_provider="openai"'],
        { env: this.env, ...(this.cwd ? { cwd: this.cwd } : {}), stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true }
      );
      this.child = child;
      const fail = error => {
        if (this.child !== child) return;
        this.child = null;
        for (const p of this.pending.values()) {
          clearTimeout(p.timer);
          p.reject(error);
        }
        this.pending.clear();
      };
      child.once('error', fail);
      child.once('exit', () => fail(failure(m('srvagents.codexManaged.processClosed'))));
      child.stdin.on('error', fail);
      child.stderr.resume();
      createInterface({ input: child.stdout }).on('line', line => {
        if (this.child !== child) return;
        if (Buffer.byteLength(line) > 4 * 1024 * 1024) {
          this.protocolFaultEpoch++;
          fail(failure(m('srvagents.codexManaged.tooLarge')));
          child.kill();
          return;
        }
        let message;
        try {
          message = JSON.parse(line);
        } catch {
          this.protocolFaultEpoch++;
          return;
        }
        if (message.method) {
          if (message.id !== undefined) {
            const reply = result => {
              if (this.child !== child) return;      // 연결이 바뀌었거나 끝났으면 답하지 않는다
              child.stdin.write(JSON.stringify({
                jsonrpc: '2.0',
                id: message.id,
                ...(result ? { result } : { error: { code: -32601, message: 'Roundtable does not authorize this request automatically.' } })
              }) + '\n');
            };
            // 기본은 사람 대신 답하지 않는다(자동 거절). 허가 요청을 사용자에게 묻도록 켠 목표의 세션(threadId)만 보류했다가 사용자의 답으로 답한다.
            // 보류한 요청은 명령·파일 변경 허가 두 종류뿐이고 답은 'accept'(이번 한 건) 또는 'decline'이다.
            const holder = APPROVAL_METHODS.has(message.method) ? this.holders.get(message.params?.threadId) : null;
            if (holder) {
              Promise.resolve(holder(message)).then(
                decision => reply({ decision: decision === 'accept' ? 'accept' : 'decline' }),
                () => reply(refusalResult(message.method))
              );
            } else reply(refusalResult(message.method));
          }
          for (const listener of this.listeners) listener(message);
          return;
        }
        const p = this.pending.get(message.id);
        if (!p) return;
        this.pending.delete(message.id);
        clearTimeout(p.timer);
        message.error ? p.reject(message.error.message ? new Error(message.error.message) : failure(m('srvagents.codexManaged.requestFailed'))) : p.resolve(message.result);
      });
      await this.rpc(
        'initialize',
        { clientInfo: { name: 'agent_roundtable', title: 'Agent Roundtable', version: VERSION }, capabilities: { experimentalApi: this.experimentalApi } }
      );
      child.stdin.write('{"jsonrpc":"2.0","method":"initialized","params":{}}\n');
    })();
    try {
      await this.starting;
    } catch (error) {
      this.child?.kill();
      this.child = null;
      throw error;
    }
    finally {
      this.starting = null;
    }
  }
  rpc(method, params, timeoutMs = this.timeoutMs) {
    return new Promise((resolve, reject) => {
      if (!this.child) {
        reject(failure(m('srvagents.codexManaged.noServer')));
        return;
      }
      const id = ++this.sequence;
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(failure(m('srvagents.codexManaged.timeout', method)));
      }, timeoutMs);
      this.pending.set(id, { resolve, reject, timer });
      this.child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
    });
  }
  async request(method, params, { beforeDispatch = null } = {}) {
    await this.connect();
    beforeDispatch?.();
    return this.rpc(method, params);
  }
  close() {
    this.closed = true;
    for (const p of this.pending.values()) {
      clearTimeout(p.timer);
      p.reject(failure(m('srvagents.codexManaged.closing')));
    }
    this.pending.clear();
    this.child?.stdin.end();
    const child = this.child;
    if (child) {
      const timer = setTimeout(() => child.kill(), 1000);
      timer.unref();
      child.once('exit', () => clearTimeout(timer));
    }
  }
  async closeAndWait() {
    const child = this.child;
    this.close();
    if (!child || child.exitCode !== null || child.signalCode !== null) return;
    await new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        child.removeListener('exit', exited);
        reject(failure(m('srvagents.codexManaged.exitUnknown')));
      }, 3000);
      const exited = () => {
        clearTimeout(timer);
        resolve();
      };
      child.once('exit', exited);
    });
  }
}

const failure = msg => Object.assign(new Error(String(msg)), { msg });
function settings(session, perms = null, english = englishRequest(session)) {
  check(session.authMode === 'subscription', m('srvagents.codexManaged.subscriptionOnly'));
  const profile = perms ? { config: { forced_login_method: 'chatgpt', model_provider: 'openai', ...codexThreadConfig(perms) } } : null;
  const base = {
    cwd: session.cwd,
    modelProvider: 'openai',
    approvalPolicy: 'never',
    sandbox: session.mode === 'read-only' ? 'read-only' : 'workspace-write',
    config: { forced_login_method: 'chatgpt', model_provider: 'openai' },
    developerInstructions: english ? `Initial role the user set in Roundtable: ${session.role}. ${session.instructions || ''}\nThe user can change the role. `
      + `Follow the latest Roundtable role and description given at the head of later requests.\nSelected work folder: ${session.cwd}. Do not approve extra permissions, sign-ins or folder trust automatically. Do not create other chats or sub-sessions on your own.`
      : `사용자가 Roundtable에서 지정한 초기 역할: ${session.role}. ${session.instructions || ''}\n역할은 사용자가 수정할 수 있습니다. `
      + `이후 요청 머리말에 지정된 최신 Roundtable 역할과 설명을 따르세요.\n선택한 작업 폴더: ${session.cwd}. 추가 권한, 로그인, 폴더 신뢰를 자동 승인하지 마세요. 다른 채팅이나 하위 세션을 임의 생성하지 마세요.`
  };
  if (!profile) return base;
  const { sandbox: _legacy, config: _config, ...rest } = base;      // 프로필을 쓰면 sandbox 인자를 보내지 않는다(보내면 프로필이 무시됨, 실측)
  return { ...rest, ...profile };
}
function reply(turn, session, delivery, terminalObserved=null) {
  if (turn.status !== 'completed') return null;
  const message = [...(turn.items || [])].reverse().find(item => item.type === 'agentMessage' && item.phase !== 'commentary'
    && boundReply(item.text, delivery) !== null);
  if (!message) return null;
  const result = boundReply(message.text, delivery);
  check(result && result.length <= 48000, m('srvagents.codexManaged.replySize'));
  const integrity=managedResultIntegrity({session,delivery,turn,result,chosen:message,terminalObserved});
  return {
    status: 'succeeded',
    nativeId: session.nativeId,
    remoteTurnId: turn.id,
    result,
    ...(integrity ? {resultIntegrity:integrity} : {}),
    authSource: 'chatgpt-app-server',
    ...(delivery.kind === 'decision' ? { userNotification: { channel: 'roundtable', status: 'unverified' } } : {})
  };
}

export class CodexManagedSessions {
  constructor(
    {
      client = new CodexAppServer({ experimentalApi: true }),
      createClient = () => new CodexAppServer({ experimentalApi: true }),
      sleep = ms => new Promise(resolve => setTimeout(resolve, ms)),
      now = Date.now
    } = {}
  ) {
    this.client = client;
    this.createClient = createClient;
    this.sleep = sleep;
    this.now = now;
    this.activeOperations = 0;
    this.releasing = false;
  }
  async authenticate() {
    const { account } = await this.client.request('account/read', { refreshToken: false });
    check(account?.type === 'chatgpt', m('srvagents.codexManaged.login'));
  }
  async probe() {
    await this.authenticate();
    await this.client.request('project/list', { limit: 1 });
    return setMsg({ connected: true, reason: null }, 'reason', m('srvagents.codexManaged.connected'));
  }
  async projectFor(cwd) {
    const matches = [];
    let cursor;
    for (let page = 0; page < 10; page++) {
      const result = await this.client.request('project/list', { limit: 100, ...(cursor ? { cursor } : {}) });
      check(Array.isArray(result.data), m('srvagents.codexManaged.projectList'));
      for (const project of result.data) {
        for (const root of project.roots || []) {
          if (root.path && await directory(root.path).catch(() => null) === cwd) {
            matches.push(project);
            break;
          }
        }
      }
      cursor = result.nextCursor;
      if (!cursor) break;
    }
    check(
      matches.length === 1,
      m(matches.length ? 'srvagents.codexManaged.manyProjects' : 'srvagents.codexManaged.noProject')
    );
    return matches[0];
  }
  appFields(nativeId, project) {
    // Canonical existing-chat link documented by the desktop app, never /threads/new.
    return { appProjectId: project.id, appProjectName: project.name, appHostId: 'local', appUrl: `codex://threads/${nativeId}` };
  }
  async verify(thread, session) {
    check(thread?.id === session.nativeId, m('srvagents.codexManaged.wrongId'));
    check(thread.cwd && await directory(thread.cwd) === session.cwd, m('srvagents.codexManaged.wrongFolder'));
    check(thread.modelProvider === 'openai', m('srvagents.codexManaged.wrongProvider'));
    return thread;
  }
  async create(session, { onProgress = () => {} } = {}) {
    check(!this.releasing, m('srvagents.codexManaged.switchingCreate'), 409);
    this.activeOperations++;
    let stage = 'authentication', nativeId, remoteTurnId;
    const progress = value => {
      stage = value;
      onProgress({ stage, nativeId, remoteTurnId });
    };
    try {
      progress('authentication');
      await this.authenticate();
      progress('project/list');
      const project = await this.projectFor(session.cwd);
      progress('thread/start');
      const { thread } = await this.client.request(
        'thread/start',
        { ...settings(session), projectId: project.id, sandbox: 'read-only', ephemeral: false, serviceName: 'agent-roundtable' }
      );
      check(uuid(thread?.id), m('srvagents.codexManaged.noId'));
      nativeId = thread.id;
      progress('identity');
      await this.verify(thread, { ...session, nativeId: thread.id });
      check(thread.projectId === project.id, m('srvagents.codexManaged.createdProject'));
      progress('thread/name/set');
      await this.client.request('thread/name/set', { threadId: thread.id, name: session.name });
      // An empty thread has metadata but no resumable rollout. Persist one bounded,
      // read-only preparation turn before offering the session as ready.
      const prepared = { ...session, nativeId: thread.id };
      const delivery = { id: `prepare-${thread.id}`, body: englishRequest(session) ? 'Only prepare the connection. Without running tools, reading or editing files, creating sub-sessions or sending to other chats, answer in one sentence that you are ready and stop. Do no work before a follow-up request.' : '연결 준비만 합니다. 도구 실행, 파일 읽기·수정, 하위 세션 생성, 다른 채팅 전송 없이 준비됐다고 한 문장으로 답하고 종료하세요. 후속 요청 전에 작업하지 마세요.' };
      progress('preparation/start');
      const turn = await this.startTurn(prepared, delivery);
      remoteTurnId = turn.id;
      progress('preparation/wait');
      const outcome = await this.wait(prepared, delivery, turn.id, { deadline: this.now() + 120000 });
      check(outcome.status === 'succeeded', outcome.reasonMsg || outcome.reason || m('srvagents.codexManaged.noPreparation'));
      progress('project/verify');
      const persisted = await this.client.request('thread/read', { threadId: nativeId, includeTurns: false });
      await this.verify(persisted.thread, prepared);
      check(persisted.thread.projectId === project.id, m('srvagents.codexManaged.projectNotSaved'));
      progress('ready');
      return { nativeId: thread.id, connection: 'app-server', state: 'prepared', authSource: 'chatgpt-app-server', ...this.appFields(thread.id, project) };
      } catch (error) {
        const detail = diagnosticMessage(error.message);
        const fault = new Fault(m('srvagents.codexManaged.creationFailed', stage, nativeId ? m('srvagents.codexManaged.checkCreated') : '',
          error.msg && String(error.msg) === detail ? error.msg : detail), error.status || 502);
        Object.assign(fault, { stage, nativeId, remoteTurnId });
        throw fault;
      } finally {
        this.activeOperations--;
      }
  }
  async inspect(session) {
    await this.authenticate();
    const { thread } = await this.client.request('thread/read', { threadId: session.nativeId, includeTurns: false });
    await this.verify(thread, session);
    check(['idle', 'notLoaded', 'active'].includes(thread.status?.type), m('srvagents.codexManaged.stateUnknown'));
    return { nativeId: session.nativeId, state: thread.status.type === 'active' ? 'working' : 'idle' };
  }
  async turns(session, cursor) {
    const result = await this.client.request(
      'thread/turns/list',
      { threadId: session.nativeId, itemsView: 'full', sortDirection: 'desc', limit: 10, ...(cursor ? { cursor } : {}) }
    );
    check(Array.isArray(result.data), m('srvagents.codexManaged.historyShape'));
    return result;
  }
  async startTurn(session, delivery, { beforeDispatch = null } = {}) {      // 허가를 사용자에게 묻는 요청만 이번 요청의 허가 정책을 'on-request'로 바꾼다(기본은 'never')
    const marker = deliveryMarker(delivery);
    const { turn } = await this.client.request(
      'turn/start',
      // approvalPolicy는 스키마상 이후 턴에도 남으므로 스위치가 없는 턴은 항상 'never'를 명시한다(필드를 생략하지 않는다).
      { threadId: session.nativeId, clientUserMessageId: delivery.id, approvalPolicy: delivery.askApprovals ? 'on-request' : 'never',
        input: [{ type: 'text', text: englishRequest(session, delivery) ? `[Roundtable current user settings]\nRole for this request: ${session.role}`
        + `\nRole description: ${session.instructions || 'none'}\nIf the user changes the session settings, follow the settings of the current request. `
        + `Keep this apart from earlier role statements in the conversation; the work folder and permissions stay as they are.\n\n${delivery.body}\nWrite ${marker} exactly as the first line of your final reply, then write the result from the next line.` : `[Roundtable 현재 사용자 설정]\n현재 요청의 역할: ${session.role}`
        + `\n역할 설명: ${session.instructions || '없음'}\n사용자가 세션 설정을 수정하면 현재 요청의 설정을 따르세요. `
        + `대화의 과거 역할 선언과 구분하며 작업 폴더·권한은 유지합니다.\n\n${delivery.body}\n최종 회신 첫 줄에 ${marker}를 정확히 쓰고 다음 줄부터 결과를 작성하세요.` }] },{beforeDispatch}
    );
    check(turn?.id, m('srvagents.codexManaged.noTurnId'));
    return turn;
  }
  async wait(session, delivery, remoteTurnId, { deadline, signal, terminalObserved = () => null }) {
    let completedAt, interruptedAt;
    const left=()=> (typeof deadline === 'function' ? deadline() : deadline)-this.now();
    while (left() > 0) {
      check(!signal?.aborted, m('srvagents.codexManaged.waitStopped'));
      let history;
      try {
        history = await this.turns(session);
      }
      catch (error) {
        // turn/start may return before its first rollout bytes are committed.
        // Retrying this read cannot create a thread or resend a model request.
        if (!/rollout[^\n]*is empty|no rollout found/i.test(error.message)) throw error;
        await this.sleep(Math.min(1000, Math.max(1, left())));
        continue;
      }
      const current = history.data.find(item => item.id === remoteTurnId);
      if (current) {
        const found = reply(current, session, delivery, terminalObserved(current.id));
        if (found) return found;
        if (['failed', 'interrupted'].includes(current.status)) {
          // Rollout reads can temporarily report interruption while the same
          // turn is still being committed. It is never proof of non-delivery.
          interruptedAt ??= this.now();
          if (this.now() - interruptedAt >= 5000)
            return {
              status: 'uncertain',
              nativeId: session.nativeId,
              remoteTurnId,
              ...setMsg({}, 'reason', m('srvagents.codexManaged.interrupted'))
            };
        } else interruptedAt = undefined;
        if (current.status === 'completed') {
          completedAt ??= this.now();
          check(this.now() - completedAt < 5000, m('srvagents.codexManaged.markerMismatch'));
        }
      }
      await this.sleep(Math.min(1000, Math.max(1, left())));
    }
    throw failure(m('srvagents.codexManaged.waitLimit'));
  }
  async recover(session, delivery) {
    await this.inspect(session);
    let cursor;
    for (let page = 0; page < 5; page++) {
      const history = await this.turns(session, cursor);
      for (const turn of history.data) {
        const found = reply(turn, session, delivery);
        if (found) return found;
      }
      cursor = history.nextCursor;
      if (!cursor) break;
    }
    throw failure(m('srvagents.codexManaged.noReply'));
  }
  // 관리 세션의 대화 기록(최대 5쪽)에서 이 전달의 표지를 찾는다. 끝까지 읽고도 흔적이 없을 때만 absent다(쪽 상한에 걸리면 unknown).
  async trace(session, delivery) {
    await this.inspect(session);
    const marker = deliveryMarker(delivery);
    let cursor, seen = false, complete = false;
    for (let page = 0; page < 5; page++) {
      const history = await this.turns(session, cursor);
      for (const turn of history.data) {
        const found = reply(turn, session, delivery);
        if (found) return { state: 'replied', reply: found };
        if (JSON.stringify(turn.items || []).includes(marker)) seen = true;
      }
      cursor = history.nextCursor;
      if (!cursor) { complete = true;break; }
    }
    return { state: seen || !complete ? 'unknown' : 'absent' };
  }
  async recoverCreation(session) {
    await this.authenticate();
    const { thread } = await this.client.request('thread/read', { threadId: session.nativeId, includeTurns: false });
    await this.verify(thread, session);
    check(thread.name === session.name, m('srvagents.codexManaged.nameDiffers'));
    await this.recover(session, { id: `prepare-${session.nativeId}` });
    const project = await this.projectFor(session.cwd);
    if (thread.projectId !== project.id) {
      const updated = await this.client.request('thread/metadata/update', { threadId: session.nativeId, projectId: project.id });
      await this.verify(updated.thread, session);
      check(updated.thread.projectId === project.id, m('srvagents.codexManaged.existingProject'));
    }
    return {
      nativeId: session.nativeId,
      connection: 'app-server',
      state: 'prepared',
      authSource: 'chatgpt-app-server',
      ...this.appFields(session.nativeId, project)
    };
  }
  async release(session) {
    check(!this.releasing && this.activeOperations === 0, m('srvagents.codexManaged.othersBusy'), 409);
    this.releasing = true;
    const previous = this.client;
    try {
      const observed = await this.inspect(session);
      check(observed.state === 'idle', m('srvagents.codexManaged.switchBusy'), 409);
      const result = await previous.request('thread/unsubscribe', { threadId: session.nativeId });
      check(['unsubscribed', 'notLoaded', 'notSubscribed'].includes(result.status), m('srvagents.codexManaged.unsubscribe'));
      // Unsubscribe alone leaves a native writer in the current local runtime.
      // All owned model operations are idle and new ones are blocked above.
      // Exit only our stdio server, then lazily reconnect other idle sessions.
      await previous.closeAndWait();
      this.client = this.createClient();
    } finally {
      if (this.client === previous && previous.closed) this.client = this.createClient();
      this.releasing = false;
    }
  }
  async update(session, changes) {
    const observed = await this.inspect(session);
    check(observed.state === 'idle', m('srvagents.codexManaged.editBusy'), 409);
    const snapshot = await this.client.request('thread/read', { threadId: session.nativeId, includeTurns: false });
    await this.verify(snapshot.thread, session);
    check(
      snapshot.thread.name === session.name || snapshot.thread.name === changes.name,
      m('srvagents.codexManaged.renamed', snapshot.thread.name || m('srvagents.auth.none')),
      409
    );
    if (changes.name !== session.name) {
      await this.client.request('thread/name/set', { threadId: session.nativeId, name: changes.name });
      const { thread } = await this.client.request('thread/read', { threadId: session.nativeId, includeTurns: false });
      await this.verify(thread, session);
      check(thread.name === changes.name, m('srvagents.codexManaged.renameUnknown'), 502);
    }
    // No model turn is started by editing.
    return { state: 'idle' };
  }
  async deliver(session, delivery, { signal, timeoutMs = 120000, goalRemaining, onEvent = () => {}, approvals = null, beforeDispatch = null, codexPermissions = null } = {}) {
    let sent = false, remoteTurnId, operation = false, holders = null;
    const protocolEpoch=this.client.protocolFaultEpoch||0;
    const completed=new Map();
    const terminalListener=message=>{
      if(message?.method==='turn/plan/updated'&&message.params?.threadId===session.nativeId) {
        const items=planItems(message.params.plan);
        if(items.length)onEvent({kind:'stream',entry:{type:'plan',items}});
      }
      if(message?.method==='item/completed'&&message.params?.threadId===session.nativeId&&message.params.item?.type==='agentMessage'&&String(message.params.item.text??'').trim())
        onEvent({kind:'stream',entry:{type:'text',text:String(message.params.item.text).slice(0,65536)}});
      if(message?.method==='item/started'&&message.params?.threadId===session.nativeId) {      // 실행 중인 명령·파일 변경을 스트림 항목으로 내보낸다(방해금지 사후 감지 입력, 표시용 항목과 같은 모양)
        const item=message.params.item;
        if(item?.type==='commandExecution') {
          const argv=Array.isArray(item.command)?item.command.map(String):null,shell=argv&&/^-[a-z]*c[a-z]*$/.test(argv[1]||'')&&argv[2]!==undefined;
          onEvent({kind:'stream',entry:{type:'tool',tool:'Bash',target:String(argv?(shell?argv[2]:argv.join(' ')):item.command??'').slice(0,65536)}});
        } else if(item?.type==='fileChange')
          for(const change of (Array.isArray(item.changes)?item.changes:[]).slice(0,8)) onEvent({kind:'stream',entry:{type:'tool',tool:'Edit',target:String(change?.path??'').slice(0,65536)}});
      }
      if(message?.method==='turn/completed'&&message.params?.threadId===session.nativeId
        &&message.params?.turn?.status==='completed'&&!message.params.turn.error&&typeof message.params.turn.id==='string')
        completed.set(message.params.turn.id,completed.has(message.params.turn.id)?null:message.params.turn);
    };
    const deadline = goalRemaining ? Infinity : this.now() + timeoutMs;
    const liveDeadline=()=>Math.min(deadline,goalRemaining ? this.now()+goalRemaining() : Infinity);
    try {
      check(!this.releasing, m('srvagents.codexManaged.switchingSend'));
      this.activeOperations++;
      operation = true;
      this.client.listeners?.add(terminalListener);
      if (delivery.askApprovals && approvals) {
        // 이 세션의 허가 요청을 결정함으로 올린다. 요청을 취소하면(signal) 대기 중인 허가도 거절한다.
        holders = this.client.holders;
        holders.set(session.nativeId, message => approvals.request({ runId: delivery.runId, deliveryId: delivery.id, sessionId: session.id,
          method: message.method, params: message.params }).answer);
        signal?.addEventListener('abort', () => approvals.declineDelivery(delivery.id, 'aborted'), { once: true });
      }
      check(!signal?.aborted, m('srvagents.deliver.cancelled'));
      await this.authenticate();
      const observed = await this.inspect(session);
      check(observed.state === 'idle', m('srvagents.codexManaged.alreadyRunning'));
      const english = englishRequest(session, delivery);
      let resumed = await this.client.request('thread/resume', { threadId: session.nativeId, excludeTurns: true, ...settings(session, codexPermissions, english) });
      const expectedProfile = codexPermissions?.id ?? null, activeProfile = r => r?.activePermissionProfile?.id ?? null;
      if (activeProfile(resumed) !== expectedProfile) {      // 이미 열려 있는 스레드는 resume이 권한 설정을 바꾸지 못한다(실측): 구독을 끊고 다시 resume해 새 설정을 적용한다
        await this.client.request('thread/unsubscribe', { threadId: session.nativeId }).catch(() => null);
        await new Promise(resolve => setTimeout(resolve, this.profileReloadMs ?? 1500));
        resumed = await this.client.request('thread/resume', { threadId: session.nativeId, excludeTurns: true, ...settings(session, codexPermissions, english) });
      }
      check(activeProfile(resumed) === expectedProfile, m('srvagents.codexManaged.profile', expectedProfile ?? m('srvagents.auth.none'), activeProfile(resumed) ?? m('srvagents.auth.none')));
      await this.verify(resumed.thread, session);
      check(resumed.thread.status?.type !== 'active', m('srvagents.codexManaged.working'));
      check(!signal?.aborted && this.now() < liveDeadline(), m('srvagents.codexManaged.cancelledOrLimit'));
      if(!beforeDispatch) sent=true;
      const turn = await this.startTurn(session, delivery,{beforeDispatch:()=>{beforeDispatch?.();sent=true;}});
      remoteTurnId = turn.id;
      onEvent({ kind: 'identity', nativeId: session.nativeId });
      return await this.wait(session, delivery, remoteTurnId, { deadline:liveDeadline, signal,
        terminalObserved:turnId=>!signal?.aborted&&(this.client.protocolFaultEpoch||0)===protocolEpoch?completed.get(turnId):null });
    } catch (error) {
      return { status: sent ? 'uncertain' : 'not_sent', nativeId: session.nativeId, remoteTurnId,
      ...(/already has an active writer/i.test(error.message)
        ? setMsg({}, 'reason', m('srvagents.codexManaged.activeWriter'))
        : { reason: error.message, ...(error.msg ? { reasonMsg: error.msg } : {}) }) };
    }
    finally {
      this.client.listeners?.delete(terminalListener);
      if (holders) holders.delete(session.nativeId);
      if (approvals) approvals.declineDelivery(delivery.id, 'finished');      // 요청이 끝났는데 남은 허가 요청은 거절로 닫는다
      if (operation) this.activeOperations--;
    }
  }
  close() { this.client.close(); }
}

// 공급자 레지스트리 항목: Roundtable이 직접 관리하는 Codex 앱 서버 연결. ctx는 CliAdapters(여기서는 ctx.codexManaged를 매번 읽는다).
export const codexManagedProvider = {
  id: 'codex-managed',
  route: { provider: 'codex', connection: 'app-server', label: String(m('srvagents.codexManaged.routeLabel')), labelMsg: m('srvagents.codexManaged.routeLabel') },
  matches: s => s.provider === 'codex' && s.interface === 'app' && s.transport === 'managed' && s.connection === 'app-server',
  probe: ctx => ctx.codexManaged.probe(),
  create: (ctx, session, options) => ctx.codexManaged.create(session, options),
  recoverCreation: (ctx, session) => ctx.codexManaged.recoverCreation(session),
  async inspect(ctx, session, { requireCwd = false } = {}) {
    const observed = await ctx.codexManaged.inspect(session);
    return requireCwd ? { ...observed, cwd: session.cwd, appHostId: session.appHostId || 'local' } : observed;
  },
  deliver: (ctx, session, delivery, options) => ctx.codexManaged.deliver(session, delivery, options),
  recoverReply: (ctx, session, delivery) => ctx.codexManaged.recover(session, delivery),
  trace: (ctx, session, delivery) => ctx.codexManaged.trace(session, delivery),
  // 이름·역할 수정, 그리고 같은 세션을 앱 실행(desktop) 연결로 넘기는 명시적 전환.
  async update(ctx, session, changes) {
    if (changes.connection !== undefined && changes.connection !== session.connection) {
      check(changes.connection === 'desktop', m('srvagents.codex.noAutoManaged'), 409);
      check(changes.name === session.name, m('srvagents.codexManaged.keepName'), 409);
      check(!session.appHostId || session.appHostId === 'local', m('srvagents.codexManaged.localOnly'), 409);
      const observed = await ctx.codexDesktopInspect(session, { verifyBinding: true });
      check(observed.state === 'idle', m('srvagents.codexManaged.appBusy'), 409);
      await ctx.codexManaged.release(session);
      const released = await ctx.codexDesktopInspect(session, { verifyBinding: true });
      check(released.state === 'idle', m('srvagents.codexManaged.changedAfterRelease'), 409);
      return { state: 'idle' };
    }
    return ctx.codexManaged.update(session, changes);
  },
  close: ctx => ctx.codexManaged.close()
};
