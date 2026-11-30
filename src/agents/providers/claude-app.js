import { readFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { ClaudeHost } from './claude-host.js';
import { check } from '../../core/util.js';
import { execute } from '../process.js';
import { boundReply, markerInstruction, deliveryMarker, englishRequest } from './binding.js';
import { m, setMsg } from '../../../public/i18n/index.js';

const failure = msg => Object.assign(new Error(String(msg)), { msg });

export function claudeReply(rows, delivery) {
  const textOf = content => typeof content === 'string' ? content : (content || []).filter(c => c.type === 'text').map(c => c.text).join('\n');
  // 요청 본문이 같아도 다른 요청의 응답은 인정하지 않는다: 이 delivery의 표지로 시작하는 완료 메시지만 이 요청의 회신이다(binding.js).
  const fragments = new Map();
  for (const row of rows) {
    if (row.type !== 'assistant') continue;
    const message = row.message || {}, key = message.id || row.uuid;
    const text = textOf(message.content);
    if (text.trim()) fragments.set(key, [...(fragments.get(key) || []), text]);
    // Streaming transcripts may mark a thinking-only fragment end_turn before
    // appending the visible text of the very same assistant message.
    const result = (fragments.get(key) || []).join('\n').trim();
    const bound = message.stop_reason === 'end_turn' ? boundReply(result, delivery) : null;
    if (bound) return { status: 'succeeded', result: bound, remoteTurnId: key, authSource: 'claude.ai' };
  }
  return null;
}

export class ClaudeApps {
  constructor({ runner = execute, now = Date.now, sleep = ms => new Promise(resolve => setTimeout(resolve,ms)) } = {}) {
    this.sessions = new Map();
    this.runner = runner;
    this.now = now;this.sleep = sleep;
  }
  async permissionState(session) {
    const result = await this.runner('claude', ['agents', '--json', '--cwd', session.cwd], { timeoutMs: 5000, maxBytes: 256000 });
    check(result.code === 0, m('srvagents.claudeApp.permissionQuery'));
    const agent = JSON.parse(result.stdout).find(s => s.sessionId === session.nativeId && s.cwd === session.cwd);
    check(agent, m('srvagents.claudeApp.notListed'));
    return agent.status === 'waiting' && agent.waitingFor === 'permission prompt';
  }
  async transcript(session) {
    const root = process.env.CLAUDE_CONFIG_DIR || path.join(os.homedir(), '.claude');
    const filename = path.join(root, 'projects', session.cwd.replace(/[^a-zA-Z0-9]/g, '-'), `${session.nativeId || session.requestedId}.jsonl`);
    const raw = await readFile(filename, 'utf8').catch(error => {
      if (error.code === 'ENOENT') return '';
      throw error;
    });
    check(raw.length < 32 * 1024 * 1024, m('srvagents.claudeApp.tooLarge'));
    return raw.split('\n').filter(Boolean).flatMap(line => {
      try {
        return [JSON.parse(line)];
      } catch {
        return [];
      }
    });
  }
  async open(session) {
    check(process.platform !== 'win32', m('srvagents.claudeApp.platform'));
    const host = new ClaudeHost(session);
    const args = [session.nativeId ? '--resume' : '--session-id', session.nativeId || session.requestedId,
      '--name', session.name, '--remote-control', session.name, '--permission-mode', 'manual', '--ax-screen-reader',
      '--append-system-prompt', englishRequest(session) ? `Role: ${session.role}. ${session.instructions || ''}\nYou may read and edit files as requested inside the selected project. Do only the requested work and do not create subagents.`
        : `역할: ${session.role}. ${session.instructions || ''}\n선택한 프로젝트 안에서 요청된 파일 읽기와 수정을 수행할 수 있습니다. 요청된 작업만 수행하고 하위 에이전트를 만들지 마세요.`];
    args.push('--', englishRequest(session) ? 'This checks the connection of a new Roundtable session. Do not run tools or read or edit files; answer in one sentence that you are ready.'
      : '새 Roundtable 세션 연결 확인입니다. 도구를 실행하거나 파일을 읽거나 수정하지 말고 준비됐다고 한 문장으로 답하세요.');
    await host.open(args);
    this.sessions.set(session.id, host);
    return host;
  }
  async create(session, timeoutMs = 90000) {
    const host = await this.open(session), status = await host.status(), deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      await host.status();
      const rows = (await this.transcript(session)).filter(r => Date.parse(r.timestamp || '') >= status.startedAt);
      const bridge = rows.filter(r => r.type === 'system' && r.subtype === 'bridge_status').at(-1);
      const url = typeof bridge?.content === 'string'
        && bridge.content.includes('/remote-control is active')
        ? bridge.content.match(/https:\/\/claude\.ai\/code\/session_[A-Za-z0-9]+/)?.[0]
        : null;
      if (url) return { nativeId: session.nativeId || session.requestedId, appUrl: url, state: 'idle' };
      await new Promise(resolve => setTimeout(resolve, 500));
    }
    throw failure(m('srvagents.claudeApp.connectTimeout'));
  }
  async deliver(session, delivery, { signal, timeoutMs = 120000, goalRemaining, onEvent = () => {}, beforeDispatch = null } = {}) {
    const host = this.sessions.get(session.id) || new ClaudeHost(session);
    let sent = false;
    try {
      check(!signal?.aborted, m('srvagents.deliver.cancelled'));
      check(!/[\x00-\x08\x0b-\x1f]/.test(delivery.body), m('srvagents.claudeApp.controlCharacters'));
      await host.status();
      // Lost acknowledgements are uncertain. Never resend or kill the session.
      if(!beforeDispatch) sent=true;
      await host.send(delivery.id, `${delivery.body}\n${markerInstruction(delivery, session)}`,{beforeDispatch:()=>{beforeDispatch?.();sent=true;}});
      const deadline = goalRemaining ? Infinity : this.now() + timeoutMs;
      let nextStatusCheck = 0, permissionPending;
      while (this.now() < deadline && (!goalRemaining || goalRemaining()>0)) {
        check(!signal?.aborted, m('srvagents.claudeApp.waitStopped'));
        const answer = claudeReply(await this.transcript(session), delivery);
        if (answer) return { ...answer, nativeId: session.nativeId };
        await host.status();
        if (this.now() >= nextStatusCheck) {
          nextStatusCheck = this.now() + 5000;
          try {
            const waiting = await this.permissionState(session);
            if (waiting !== permissionPending) {
              permissionPending = waiting;
              onEvent({ kind: 'permission', pending: waiting });
            }
          } catch { /* A status query failure is not a reason to resend or stop the review. */ }
        }
        await this.sleep(500);
      }
      throw failure(m('srvagents.claudeApp.replyTimeout'));
    } catch (error) {
      return { status: sent ? 'uncertain' : 'not_sent', reason: error.message, ...(error.msg ? { reasonMsg: error.msg } : {}), nativeId: session.nativeId };
    }
  }
  async recoverReply(session, delivery) {
    const answer = claudeReply(await this.transcript(session), delivery);
    check(answer, m('srvagents.claudeApp.noReply'));
    return { ...answer, nativeId: session.nativeId };
  }
  // 대화 기록에서 이 전달의 표지(delivery ID)를 찾는다: replied(완료 회신 있음) / absent(요청 흔적 없음, 기록을 읽었는데도) / unknown(흔적은 있으나 회신 없음, 또는 기록을 못 읽음).
  async trace(session, delivery) {
    const rows = await this.transcript(session);
    if (!rows.length) return { state: 'unknown' };
    const answer = claudeReply(rows, delivery);
    if (answer) return { state: 'replied', reply: { ...answer, nativeId: session.nativeId } };
    const marker = deliveryMarker(delivery);
    return { state: rows.some(row => JSON.stringify(row).includes(marker)) ? 'unknown' : 'absent' };
  }
  close() { this.sessions.clear(); } // The independent hosts own Claude's lifetime.
}

// 공급자 레지스트리 항목: Claude 앱(Remote Control) 연결. ctx는 CliAdapters(claudeApps·authenticate·runner를 매번 읽는다).
export const claudeAppProvider = {
  id: 'claude-app',
  route: { provider: 'claude', connection: 'remote-control', label: 'Claude' },
  matches: s => s.provider === 'claude' && s.interface === 'app' && s.transport === 'managed',
  async probe(ctx, cwd) {
    await ctx.authenticate({ provider: 'claude', cwd, authMode: 'subscription' }, ctx.runner);
    const python = await ctx.runner('python3', ['--version'], { timeoutMs: 5000 });
    check(process.platform !== 'win32' && python.code === 0, m('srvagents.claudeApp.needsPython'));
    return setMsg({ connected: true, reason: null }, 'reason', m('srvagents.claudeApp.connected'));
  },
  async create(ctx, session) {
    await ctx.authenticate(session, ctx.runner);
    return ctx.claudeApps.create(session);
  },
  async inspect(ctx, session) {
    const status = await new ClaudeHost(session).status();
    check(status.alive, m('srvagents.claudeApp.hostEnded'));
    check(!await ctx.claudeApps.permissionState(session), m('srvagents.claudeApp.permissionPending', String(session.name)));
    return { nativeId: status.nativeId, state: 'idle' };
  },
  deliver: (ctx, session, delivery, { signal, timeoutMs, goalRemaining, onEvent, beforeDispatch } = {}) => ctx.claudeApps.deliver(session, delivery, { signal, timeoutMs, goalRemaining, onEvent, beforeDispatch }),
  recoverReply: (ctx, session, delivery) => ctx.claudeApps.recoverReply(session, delivery),
  trace: (ctx, session, delivery) => ctx.claudeApps.trace(session, delivery),
  close: ctx => ctx.claudeApps.close()
};
