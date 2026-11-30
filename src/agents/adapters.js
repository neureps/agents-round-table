import { lstatSync, statSync } from 'node:fs';
import { ENGLISH_REPLY_RULE } from '../core/reply-language.js';
import path from 'node:path';
import { kstTime } from '../core/text.js';
import { execute } from './process.js';
import { uuid, check, id, directory } from '../core/util.js';
import { authCheck, authReadiness } from './auth.js';
import { inspectCodexApp } from './providers/codex-desktop.js';
import { ClaudeApps } from './providers/claude-app.js';
import { CodexManagedSessions } from './providers/codex-managed.js';
import { providers, providerFor, appRoutes, cliProvider, connectionCapabilities, isSupportedProvider, isSelectableProvider, cliCommand, providerOff, PROVIDER_OFF_REASON, requireProviderOn } from './providers/index.js';
import { PROVIDER_OFF_MSG } from './providers/commands.js';
import { READ_ONLY_UNSUPPORTED_MSG } from './providers/antigravity.js';
import { modeSupport } from './providers/cli.js';
import { modelChoice } from './models.js';
import { CodexModels } from './codex-models.js';
import { ClaudeModels } from './claude-models.js';
import { m, setMsg, isMsg } from '../../public/i18n/index.js';
export { invocation } from './providers/cli.js';

// 모든 전달의 본문 머리에 앱이 잰 보낸 시각(KST)을 한 줄로 넣는다: 방해금지에서는 에이전트가 date를 실행할 수 없어 문서의 작성 시각을 못 재거나 추측해 적었다.
// 기억 문맥 묶음·발송 본문 결속은 이 줄을 넣기 전의 본문으로 이미 끝났다(저장된 전달 본문은 바뀌지 않는다). 이미 있으면 다시 넣지 않는다.
const ROLE_INSTRUCTIONS_EN = { actor: 'Does the implementation, execution and verification the goal needs.', reviewer: 'Reviews results, sets out problems and evidence, and makes the needed changes.', coordinator: 'Manages the plan, priorities and progress and coordinates the work between roles.' };
export const SENT_AT_MARK = '[보낸 시각:', SENT_AT_MARK_EN = '[Sent at:';
export function stampSentAt(delivery, now) {
  const body = delivery?.body;
  if (typeof body !== 'string' || body.startsWith(SENT_AT_MARK) || body.startsWith(SENT_AT_MARK_EN) || !Number.isFinite(now)) return delivery;
  if (body.endsWith(ENGLISH_REPLY_RULE)) return { ...delivery, body: `${SENT_AT_MARK_EN} ${kstTime(now)} (measured by the app). When a document needs the time, use this value and give its source as "send time provided by the app". You cannot run the date command.]\n${body}` };      // 영어 프로젝트의 요청(끝에 답 언어 덩어리가 붙어 있다)
  return { ...delivery, body: `${SENT_AT_MARK} ${kstTime(now)}(앱이 잰 값). 문서에 시각을 적을 때는 이 값을 쓰고 출처를 「앱이 준 보낸 시각」으로 적으세요. date 명령은 쓸 수 없습니다.]\n${body}` };
}
// 실행 파일(PATH에서 찾은 첫 경로)의 위치와 수정 시각: CLI가 자동 업데이트로 바뀌는 중인지 알아보는 데 쓴다.
export function executableStampOf(command) {
  for (const dir of String(process.env.PATH || '').split(path.delimiter).filter(Boolean)) {
    const file = path.join(dir, command);
    try { const link = lstatSync(file);let mtime = link.mtimeMs;try { mtime = Math.max(mtime, statSync(file).mtimeMs); } catch { /* 링크 대상이 잠깐 없음 */ } return { file, mtime }; } catch { /* 다음 경로 */ }
  }
  return { file: null, mtime: 0 };
}
// 준비 검사 한 줄: label·detail·action에 m()을 주면 한국어 문장과 키를 함께 적는다(CLI 출력·경로 같은 값은 문자열 그대로).
function row(id, label, status, detail, action) {
  const out = { id, label: null, status, detail };
  setMsg(out, 'label', label);
  if (isMsg(detail)) setMsg(out, 'detail', detail);
  if (action) setMsg(out, 'action', action);
  return out;
}
export class CliAdapters {
  constructor({ runner = execute, authenticate = authCheck, codexManaged = new CodexManagedSessions(), codexDesktopInspect = inspectCodexApp, spawnRetryMs = 2000, installRetryMs = [30000, 60000, 120000], executableStamp = executableStampOf } = {}) {
    this.runner = runner;
    this.installRetryMs = installRetryMs;this.executableStamp = executableStamp;
    this.spawnRetryMs = spawnRetryMs;
    this.authenticate = authenticate;
    this.codexModels = new CodexModels({ authenticate: session => authenticate(session, runner) });
    this.claudeModels = new ClaudeModels({ runner });
    this.probes = [];
    this.claudeApps = new ClaudeApps();
    this.codexManaged = codexManaged;
    this.codexDesktopInspect = codexDesktopInspect;
  }
  async probe() {
    this.probes = await Promise.all(['codex', 'claude', 'antigravity'].map(async provider => {      // Gemini는 숨겼다(HIDDEN_PROVIDERS): CLI를 찾지 않는다
      const version = await this.runner(cliCommand(provider), ['--version'], { timeoutMs: 5000, maxBytes: 10000 });
      const help = version.code === 0 ? await this.runner(cliCommand(provider), ['--help'], { timeoutMs: 5000, maxBytes: 60000 }) : null;
      return setMsg({ provider, installed: version.code === 0, version: version.code === 0 ? version.stdout.trim() : null,
        managed: version.code === 0, existing: provider === 'claude' && help?.stdout.includes('agents') ? 'discovery-only' : 'guided',
        app: 'unverified', remote: help?.stdout.includes('remote-control') ? 'guided' : 'unverified',
        reason: null }, 'reason', m(version.code === 0 ? 'srvagents.adapter.managedCli' : 'srvagents.adapter.checkInstall'));
    }));
    return this.probes;
  }
  async appConnections(cwd = process.cwd()) {
    return Promise.all(appRoutes.map(async provider => {
      try {
        return { ...provider.route, ...await provider.probe(this, cwd) };
      }
      catch (error) {
        return { ...provider.route, connected: false, reason: error.message, ...(error.msg ? { reasonMsg: error.msg } : {}) };
      }
    }));
  }
  async createApp(session, options) {
    check(['codex', 'claude'].includes(session.provider), m('srvagents.adapter.appProviders'));
    check(session.authMode === 'subscription', m('srvagents.adapter.appSubscription'));
    return Object.assign(session, await providerFor(session).create(this, session, options));
  }
  close() { for (const provider of providers) provider.close?.(this); }
  async recoverCreatedSession(session) {
    const provider = providerFor(session);
    check(
      session.provider === 'codex' && session.connection === 'app-server' && session.authMode === 'subscription' && provider.recoverCreation,
      m('srvagents.adapter.noCreationRecovery')
    );
    return Object.assign(session, await provider.recoverCreation(this, session));
  }
  async updateSession(session, changes) {
    const provider = providerFor(session);
    check(
      connectionCapabilities(session).update,
      m('srvagents.adapter.noSafeUpdate'),
      409
    );
    return provider.update(this, session, changes);
  }
  async inspectExisting(session, { requireCwd = false } = {}) {
    check(session.interface === 'app' && session.transport === 'managed' && session.nativeId, m('srvagents.adapter.recoverManagedOnly'));
    const provider = providerFor(session);
    check(connectionCapabilities(session).inspect, m('srvagents.adapter.noAutoRecovery'));
    return provider.inspect(this, session, { requireCwd });
  }
  async recoverReply(session, delivery) {
    check(connectionCapabilities(session).replyRecovery, m('srvagents.adapter.replyManagedOnly'));
    return providerFor(session).recoverReply(this, session, delivery);
  }
  // 불확실한 전달의 흔적 조회(방해금지 복구): {state:'replied', reply} | {state:'absent'} | {state:'unknown'}. 공급자가 trace를 내지 않으면 회신 복구만 시도한다.
  async deliveryTrace(session, delivery) {
    const provider = providerFor(session);
    try {
      if (typeof provider.trace === 'function' && connectionCapabilities(session).replyRecovery) return await provider.trace(this, session, delivery);
      if (connectionCapabilities(session).replyRecovery) return { state: 'replied', reply: await provider.recoverReply(this, session, delivery) };
    } catch { /* 조회 실패는 unknown이다 */ }
    return { state: 'unknown' };
  }
  async discover(provider, cwd) {
    if (provider === 'gemini')
      return setMsg({ sessions: [], coverage: 'managed-only', reason: null }, 'reason', m('srvagents.adapter.geminiList'));
    if (provider === 'codex')
      return setMsg({ sessions: [], coverage: 'managed-only', reason: null }, 'reason', m('srvagents.adapter.codexList'));
    const result = await this.runner('claude', ['agents', '--json', ...(cwd ? ['--cwd', cwd] : [])], { timeoutMs: 5000, maxBytes: 256000 });
    check(result.code === 0, m('srvagents.adapter.claudeListFailed'), 502);
    let parsed;
    try {
      parsed = JSON.parse(result.stdout);
    } catch {
      const msg = m('srvagents.adapter.claudeListShape');
      throw Object.assign(new Error(String(msg)), { msg });
    }
    check(Array.isArray(parsed), m('srvagents.adapter.claudeListShape'), 502);
    return setMsg({
      sessions: parsed.filter(s => uuid(s.sessionId)).map(s => ({
        nativeId: s.sessionId,
        name: s.name || s.sessionId,
        cwd: s.cwd,
        state: s.status || 'unknown',
        kind: s.kind,
        receive: 'unverified',
        selectable: false
      })),
      coverage: 'active-candidates',
      reason: null
    }, 'reason', m('srvagents.adapter.claudeList'));
  }
  async diagnose(input, options = {}) {
    check(isSupportedProvider(input.provider), m('srvagents.agent.chooseProvider'));
    check(['subscription', 'api'].includes(input.authMode || 'subscription'), m('srvagents.agent.checkAuthMode'));
    const checks = [];
    let cwd;
    try {
      cwd = await directory(input.cwd);
      checks.push(row('cwd', m('srvagents.diagnose.folder'), 'ready', cwd));
    }
    catch (error) {
      const detail = error.msg && String(error.msg) === error.message ? error.msg : error.message;
      checks.push(row('cwd', m('srvagents.diagnose.folder'), 'blocked', detail, m('srvagents.diagnose.pickFolder')));
    }
    // 연결 확인(retry)에서는 실행 파일이 자동 업데이트로 잠깐 없거나 바뀌는 중일 수 있어 일시 오류로 보고 간격을 두고 다시 확인한다(결함 41). 끝까지 안 될 때만 blocked.
    const command = cliCommand(input.provider), stamps = [this.executableStamp(command)];
    let version = await this.runner(command, ['--version'], { timeoutMs: 5000, maxBytes: 10000 }), tries = 1, updating = false;
    for (const wait of options.retry ? this.installRetryMs : []) {
      if (version.code === 0) break;
      await new Promise(resolve => setTimeout(resolve, wait));
      stamps.push(this.executableStamp(command));
      version = await this.runner(command, ['--version'], { timeoutMs: 5000, maxBytes: 10000 });tries++;
    }
    updating = stamps.some(stamp => stamp.mtime !== stamps[0].mtime || stamp.file !== stamps[0].file) || (stamps.at(-1).mtime > 0 && Date.now() - stamps.at(-1).mtime < 10 * 60 * 1000);
    const tried = stamps.at(-1).file || m('srvagents.diagnose.notOnPath', command);
    checks.unshift({
      ...row('installed', m('srvagents.diagnose.install'), version.code === 0 ? 'ready' : 'blocked', version.code === 0 ? version.stdout.trim()
        : m('srvagents.diagnose.cannotRun', version.reason || m('srvagents.diagnose.exitCode', String(version.code)), tried, tries, updating ? m('srvagents.diagnose.updating') : '')),
      ...(version.code === 0 ? {} : { transient: updating || !version.spawned })
    });
    if (cwd && version.code === 0) {
      try {
        checks.push(...(await authReadiness({ ...input, cwd }, this.runner)).checks);
        checks.push(await modeSupport(input.provider, this.runner));      // 도움말만 읽는다(모델 호출 0회)
      }
      catch {
        checks.push(row('settings', m('srvagents.diagnose.settings'), 'blocked', m('srvagents.diagnose.settingsUnreadable')));
      }
    }
    checks.push(row('roundtrip', m('srvagents.diagnose.roundtrip'), 'unknown', m('srvagents.diagnose.noModelCall')));
    return {
      provider: input.provider,
      cwd: cwd || input.cwd,
      authMode: input.authMode || 'subscription',
      checks,
      canTest: !checks.some(s => s.status === 'blocked'),
      checkedAt: Date.now(),
      modelCalls: 0
    };
  }
  async deliver(session, delivery, options = {}) {
    if (providerOff(session.provider)) return { status: 'not_sent', reason: PROVIDER_OFF_REASON, reasonMsg: PROVIDER_OFF_MSG };      // 꺼 둔 공급자는 이미 만든 에이전트도 실행 전에 막는다
    const app = session.interface === 'app' && session.transport === 'managed';
    return (app ? providerFor(session) : cliProvider).deliver(this, session, stampSentAt(delivery, options.sentAt ?? Date.now()), options);
  }
  session({ provider, cwd, mode = 'read-only', name, authMode = 'subscription', interface: surface = 'cli', connection, role = 'actor', instructions = '',
    model, effort, language }) {
    const english = language === 'en';      // 영어 화면·영어 프로젝트에서 만든 에이전트: 앱이 붙이는 기본 이름·역할 설명과 만들 때 보내는 글이 영어다
    check(isSupportedProvider(provider), m('srvagents.agent.chooseProvider'));
    check(isSelectableProvider(provider), m('srvagents.adapter.geminiClosed'), 409);
    requireProviderOn(provider);
    check(provider !== 'antigravity' || (role === 'actor' && mode === 'workspace-write' && surface !== 'app'), READ_ONLY_UNSUPPORTED_MSG, 409);      // Antigravity는 파일을 고치는 실행 역할만(읽기 전용 역할은 아직 지원하지 않는다)
    check(provider !== 'antigravity' || authMode === 'subscription', m('srvagents.auth.agySubscriptionOnly'));
    check(['subscription', 'api'].includes(authMode), m('srvagents.agent.checkAuthMode'));
    check(['read-only', 'workspace-write'].includes(mode), m('srvagents.agent.chooseMode'));
    // 모델·추론 강도(WO-10): CLI 세션에만 저장한다. 앱 연결은 앱이 정하므로 null("앱에서 정함"). 값이 없으면 null(공급자 기본).
    const chosen = surface === 'app' ? { model: null, effort: null } : modelChoice(provider, { model, effort });
    check(!(role === 'reviewer' && mode === 'workspace-write'), m('srvagents.agent.reviewerReadOnly'));      // 400: 이미 만든 옛 에이전트는 건드리지 않는다
    check(
      connection === undefined
        || (
          surface === 'app'
            && (provider === 'codex' ? ['app-server', 'desktop'].includes(connection) : provider === 'claude' && connection === 'remote-control')
        ),
      m('srvagents.adapter.wrongRoute')
    );
    return { id: id(), instance: id(), provider, interface: surface, transport: 'managed', cwd, mode, authMode, model: chosen.model, effort: chosen.effort,
      ...(surface === 'app' ? { connection: connection || (provider === 'codex' ? 'desktop' : 'remote-control') } : {}),
      name: name
        || (english ? `${provider} · new managed agent` : `${provider} · 새 관리 에이전트`), role, instructions: instructions
        || (
          (english ? ROLE_INSTRUCTIONS_EN : { actor: '목표에 필요한 구현과 실행, 검증을 담당합니다.', reviewer: '결과를 검토하고 문제와 근거를 정리하며 필요한 수정을 수행합니다.', coordinator: '계획과 우선순위, 진행 상황을 관리하고 역할 간 작업을 조율합니다.' })[role]
            || ''
        ), ...(english ? { language: 'en' } : {}), requestedId: id(), nativeId: null, state: 'prepared',
      createdAt: Date.now(), capability: { receive: 'managed', observe: 'turn_events', remote: 'guided' } };
  }
}
