// 터미널에서 열기(WO-12b): 이 Mac의 Terminal.app(기본) 또는 iTerm(ROUNDTABLE_TERMINAL=iterm)에서 세션의 CLI를 작업 폴더에서 이어 연다.
// 셸에 들어가는 값은 AppleScript의 `quoted form of`가 인용한다: 값은 osascript 인자(argv)로만 넘기고 스크립트 문장에는 한 글자도 끼워 넣지 않는다.
// 폴더 경로에 제어 문자·줄바꿈이 있으면 거절하고, 세션 id는 UUID 형식만 받는다. 열린 세션은 state 'terminal'이 되어 전달을 보내지 않는다.
// 이 객체의 메서드는 Engine.prototype에 붙는다(this는 Engine).
import { check, directory, uuid } from '../core/util.js';
import { connectionCapabilities } from './providers/index.js';
import { execute } from './process.js';
import { isTerminalHeld } from '../core/reason-codes.js';
import { m, setMsg } from '../../public/i18n/index.js';

// 공급자마다 고정된 명령: [실행 파일, 이어 하기 인자]. 사용자 입력은 들어가지 않는다.
const RESUME = Object.freeze({ claude: ['claude', '--resume'], codex: ['codex', 'resume'] });
const CONTROL = /[\u0000-\u001f\u007f\\]/;      // 제어 문자·줄바꿈과 역슬래시(fish 같은 셸이 인용 안에서도 해석한다)

// 같은 스크립트가 argv 4개를 받는다: 작업 폴더, 실행 파일, 이어 하기 인자, 세션 id. 명령 한 줄은 이 안에서만 만든다.
// 모든 값(폴더·실행 파일·인자·세션 id)을 `quoted form of`로 감싼다: 고정값이어도 스크립트 문장에 값이 직접 들어가지 않는다.
const BUILD = 'on buildCommand(cwdPath, binName, verb, sessionId)\n'
  + '  return "cd " & quoted form of cwdPath & " && " & quoted form of binName & " " & quoted form of verb & " " & quoted form of sessionId\n'
  + 'end buildCommand\n';
export const SCRIPTS = Object.freeze({
  terminal: `${BUILD}on run argv\n  set theCommand to buildCommand(item 1 of argv, item 2 of argv, item 3 of argv, item 4 of argv)\n`
    + '  tell application "Terminal"\n    activate\n    do script theCommand\n  end tell\nend run\n',
  iterm: `${BUILD}on run argv\n  set theCommand to buildCommand(item 1 of argv, item 2 of argv, item 3 of argv, item 4 of argv)\n`
    + '  tell application "iTerm"\n    activate\n    set newWindow to (create window with default profile)\n'
    + '    tell current session of newWindow to write text theCommand\n  end tell\nend run\n'
});

export const terminalApp = (env = process.env) => (String(env.ROUNDTABLE_TERMINAL || '').toLowerCase() === 'iterm' ? 'iterm' : 'terminal');
// osascript 호출 인자: 스크립트는 -e 하나씩이 아니라 줄 단위로 넘기고, 값은 `--` 뒤 인자로만 간다.
export function terminalInvocation(session, app = terminalApp()) {
  const resume = RESUME[session.provider];
  check(resume, m('srvagents.terminal.notSupported'), 409);
  check(uuid(session.nativeId), m('srvagents.terminal.noConversation'), 409);
  const cwd = String(session.cwd ?? '');
  check(cwd.startsWith('/') && !CONTROL.test(cwd), m('srvagents.terminal.badPath'), 409);
  const lines = SCRIPTS[app].trimEnd().split('\n');
  return { command: 'osascript', args: [...lines.flatMap(line => ['-e', line]), '--', cwd, resume[0], resume[1], session.nativeId] };
}

export const terminalOpen = {
  // 열 수 있는 세션인가(화면의 버튼 표시와 서버 검사가 같은 규칙): 이 Mac의 관리 CLI 세션, 지금 일하지 않고 불확실한 전달이 없다.
  terminalBlock(session) {
    const msg = this.terminalBlockMsg(session);
    return msg ? String(msg) : null;
  },
  terminalBlockMsg(session) {
    if ((this.terminalPlatform ?? process.platform) !== 'darwin') return m('srvagents.terminal.macOnly');
    if (!connectionCapabilities(session).terminal) return m('srvagents.terminal.notManaged');
    if (this.intakeLeadClaims?.has(session.id)) return m('srvagents.terminal.intake');
    if (session.state === 'terminal') return m('srvagents.terminal.already');
    if (!['prepared', 'idle'].includes(session.state)) return m('srvagents.terminal.busyOrCheck');
    if (this.running.has(session.id) || this.editingSessions?.has(session.id)) return m('srvagents.terminal.busyOrEdit');
    const deliveries = this.store.where('deliveries', 'sessionId', session.id);
    if (deliveries.some(d => ['claimed', 'running'].includes(d.status))) return m('srvagents.terminal.openRequest');
    if (deliveries.some(d => d.status === 'uncertain')) return m('srvagents.delivery.checkUncertain');
    return null;
  },
  async openTerminal(key, { runner = this.terminalRunner ?? execute, by = 'local' } = {}) {
    let session = this.session(key);
    let blocked = this.terminalBlockMsg(session);
    check(!blocked, blocked, 409);
    check(await directory(session.cwd) === session.cwd, m('srvagents.agent.folderChanged'), 409);
    await this.workFolder(session.cwd);      // 지금 규칙으로도 작업 폴더인지(접수 때는 되던 폴더가 막혔을 수 있다)
    // await 동안 상태가 바뀌었을 수 있다(동시에 두 번 열기·전달 시작): 같은 틱에서 다시 검사하고 곧바로 표시한다.
    session = this.session(key);
    blocked = this.terminalBlockMsg(session);
    check(!blocked, blocked, 409);
    const { command, args } = terminalInvocation(session);
    session.state = 'terminal';      // 먼저 표시해 그 사이 전달이 나가지 않게 한다(열기에 실패하면 되돌린다)
    session.terminalSince = this.now();
    this.store.transaction(() => {
      this.store.put('sessions', session);
      this.store.event('session.terminal_opened', { sessionId: key, app: terminalApp(), by }, this.now());
    });
    let result;
    try {
      result = await runner(command, args, { timeoutMs: 15000, maxBytes: 20000 });
    } catch (error) {
      result = { code: 1, stderr: error.message };
    }
    if (result?.code !== 0) {
      const back = this.session(key);
      this.terminalReturn(back, 'open-failed');
      const why = result?.stderr || result?.reason;
      const msg = m('srvagents.terminal.openFailed', why ? String(why).trim().slice(0, 200) : m('srvagents.terminal.unknownCause'));
      throw Object.assign(new Error(String(msg)), { status: 409, msg });
    }
    return this.session(key);
  },
  // 터미널에서 돌려받는다: 다시 전달을 받을 수 있는 상태로(대화는 같은 UUID로 이어진다). 터미널 창은 닫지 않는다.
  releaseTerminal(key, { by = 'local' } = {}) {
    const session = this.session(key);
    check(session.state === 'terminal', m('srvagents.terminal.notInUse'), 409);
    return this.terminalReturn(session, 'released', by);
  },
  terminalReturn(session, why, by = 'local') {
    if (session.state !== 'terminal') return session;
    session.state = session.nativeId ? 'idle' : 'prepared';
    delete session.terminalSince;
    this.store.transaction(() => {
      this.store.put('sessions', session);
      // 터미널 때문에 기다린다고 적어 둔 목표 안내는 돌려받았다는 말로 바꾼다(다음 전환이 오기 전까지 낡은 문구가 남지 않게).
      for (const run of this.store.all('runs')) {
        if (isTerminalHeld(run.reason) && this.runSessionIds(run).includes(session.id)) {
          setMsg(run, 'reason', m('srvagents.terminal.returned'));
          this.store.put('runs', run);
        }
      }
      this.store.event('session.terminal_closed', { sessionId: session.id, why, by }, this.now());
    });
    return session;
  },
  // 목표가 쓰는 세션이 터미널에 있으면 그 이유를 목표 안내로 돌려준다(없으면 null). 전달은 큐에 남고 돌려받으면 이어서 시작한다.
  terminalHolder(run) {
    for (const sessionId of this.runSessionIds(run)) {
      if (this.store.get('sessions', sessionId)?.state === 'terminal') return sessionId;
    }
    return null;
  }
};
