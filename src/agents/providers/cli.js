import { uuid, check } from '../../core/util.js';
import { CATALOG, modelChoice } from '../models.js';
import { createEntryParser } from './stream-entries.js';
import { maskSecrets } from '../../core/diagnostics.js';
import { commandSummary } from '../../goals/safe-commands.js';
import { cliCommand } from './commands.js';
import { codexExecArgs, withNetwork } from './codex-permissions.js';
import { antigravityInvocation, emptyUsage, addUsage } from './antigravity.js';
import { CLAUDE_ACTOR_TOOLS } from '../../core/tool-names.js';
import { parseClaudeCapacity } from '../capacity.js';
import { m, setMsg } from '../../../public/i18n/index.js';

const MAX_COMMAND_LOG = 60;      // 전달 기록에 남기는 실행 명령 요약의 최대 개수
// 전달 결과의 사유: 한국어 문장(reason)과 키(reasonMsg).
const say = msg => setMsg({}, 'reason', msg);
const notSent = msg => ({ status: 'not_sent', ...say(msg) });
const keyOf = error => (error.msg ? { reasonMsg: error.msg } : {});
const cause = error => (error.msg && String(error.msg) === error.message ? error.msg : error.message);
function modelNotFound(error) {
  return error?.status === 400 && error?.error?.type === 'invalid_request_error' && error.error.code === 'model_not_found';
}
function structuredModelRejection(stderr) {
  return String(stderr || '').split('\n').some(line => {
    try { return modelNotFound(JSON.parse(line)); } catch { return false; }
  });
}

// 공급자 CLI를 직접 실행하는 연결(codex·claude·gemini, 새 관리 CLI 세션). 앱 연결이 아닌 모든 세션이 여기로 온다.
// access: 사용자가 승인한 접근 허용(WO-11, goals/access-grants.js accessOf)이다. 읽기 전용 세션에는 쓰지 않는다(리뷰·접수 총괄·계획·리뷰 전달).
// folder 허용은 아직 인자로 나가지 않는다.
// readDirs: 대화 전용 세션(C4)에만 쓴다. Claude는 -p 모드에서 작업 폴더 밖을 읽지 못하므로 읽기 폴더·프로젝트 기록 폴더를 --add-dir로 연다. 그 밖의 세션은 빈 목록이라 인자가 늘 그대로다.
export function invocation(session, access = null, approval = null, { skipGitRepoCheck = false, readDirs = [], denyRules = [], codexPermissions = null } = {}) {
  if (session.provider === 'antigravity') {      // 모델 ID에 강도가 들어 있어 추론 강도는 보내지 않는다. 읽기 전용 세션은 antigravityInvocation이 거절한다.
    const { model } = modelChoice('antigravity', { model: session.model, effort: null });
    return antigravityInvocation({ ...session, model }, { denyRules });
  }
  const resume = Boolean(session.nativeId);
  const granted = session.mode === 'read-only' ? null : access;
  // 승인 도구(WO-12): 파일을 고치는 Claude 세션에만 붙인다. 읽기 전용 세션은 지금처럼 묻지 않는다(편집·실행은 거부).
  const asking = session.mode === 'read-only' ? null : approval;
  // 세션에 저장된 모델·추론 강도(WO-10)은 실행 때 다시 검사한다(저장소가 바뀌었거나 옛 데이터여도 인자로 끼어들 수 없다).
  // 값은 `--옵션=값`으로 붙여 넘겨 다른 옵션으로 읽힐 수 없게 한다. null이면 공급자 기본값 그대로(인자 없음).
  // 카탈로그에 추론 강도 목록이 있는 공급자에서 저장된 추론 강도가 목록 밖이면(옛 데이터·목록이 줄어든 뒤) 형식이 올바른 값은 거절하지 않고 그 값만 빼고 보낸다(공급자 기본 추론 강도).
  // 안내는 호출 결과(diagnostic)에 남는다. 형식이 깨진 값(따옴표 등)은 그대로 modelChoice가 거절한다.
  const efforts = CATALOG[session.provider]?.efforts ?? [], outside = session.provider !== 'codex' && session.effort && efforts.length && !efforts.includes(session.effort)
    && /^[a-z0-9][a-z0-9._-]{0,40}$/i.test(session.effort) ? session.effort : null;
  const { model, effort } = modelChoice(session.provider, { model: session.model, effort: outside ? null : session.effort });
  const notes = outside ? [`저장된 추론 강도 값 ${String(outside).slice(0, 20)}은(는) ${session.provider}의 목록(${efforts.join('/')})에 없어 보내지 않고 공급자 기본 추론 강도를 썼습니다.`] : [];
  if (session.provider === 'codex') {
    const config = [
      ...(skipGitRepoCheck ? ['--skip-git-repo-check'] : []),
      ...(model ? [`--model=${model}`] : []),
      ...(effort ? ['-c', `model_reasoning_effort=${JSON.stringify(effort)}`] : []),
      ...(codexPermissions ? codexExecArgs(granted?.network ? withNetwork(codexPermissions) : codexPermissions) : ['-c', `sandbox_mode=${JSON.stringify(session.mode)}`]),      // 권한 프로필(읽기 제외·쓰기 폴더·네트워크)이 있으면 sandbox_mode·-s를 보내지 않는다: 같이 보내면 프로필이 무시된다
      // 실측으로 동작을 확인한 형태: 샌드박스 네트워크 허용(ssh 대상만 제한할 수 없다).
      ...(granted?.network ? ['-c', 'sandbox_workspace_write.network_access=true'] : []),
      '-c',
      'approval_policy="never"',
      '-c',
      `forced_login_method=${JSON.stringify(session.authMode === 'api' ? 'api' : 'chatgpt')}`,
      '-c',
      'model_provider="openai"'
    ];
    return { command: 'codex', args: resume
      ? ['exec', 'resume', session.nativeId, '--json', ...config, '-']
      : ['exec', '--json', '-C', session.cwd, ...(codexPermissions ? [] : ['-s', session.mode]), ...config, '-'], ...(notes.length ? { notes } : {}) };
  }
  if (session.provider === 'gemini') {
    return {
      command: 'gemini',
      args: [
        '-p',
        'Follow the task provided on stdin.',
        '--output-format',
        'stream-json',
        '--approval-mode',
        session.mode === 'read-only' ? 'plan' : 'auto_edit',      // 헤드리스(-p)에서는 default가 편집 승인을 기다리며 막힌다. auto_edit은 편집 도구만 자동 승인한다(yolo는 쓰지 않는다)
        ...(model ? [`--model=${model}`] : []),
        resume ? '--resume' : '--session-id',
        session.nativeId || session.requestedId
      ]
    };
  }
  // 파일 수정 허용은 acceptEdits(작업 폴더 안 편집 자동 허용), 그 밖에 승인이 필요한 일은 --permission-prompts none이 자동 거부한다.
  // 읽기 전용은 manual(편집도 승인 대상이라 거부)에 읽기 도구만 남긴다.
  // 방해금지 + writeInFolder=false: default 모드(폴더 안 편집도 승인 도구를 거친다). 그 밖에는 acceptEdits.
  const args = ['-p', '--output-format', 'stream-json', '--verbose', '--permission-mode', session.mode === 'read-only' ? 'manual' : asking?.defaultMode === true ? 'default' : 'acceptEdits',
    '--permission-prompts', asking ? 'host' : 'none'];
  // 사용자의 전역 MCP 서버가 올라오지 않게 --strict-mcp-config를 유지한다. 설정은 비어 있거나(승인 도구 없음), 승인 서버 하나뿐이다.
  // 승인 서버는 전달마다 새로 뜨고 주소·토큰은 0600 파일에서 읽는다(--permission-prompt-tool이 그 도구를 승인 창구로 쓴다).
  const servers = asking ? { [asking.serverName]: { command: process.execPath, args: [asking.serverPath],
    env: { ROUNDTABLE_APPROVAL_FILE: asking.file } } } : {};      // 토큰은 명령줄에 없다: 0600 파일의 경로만 넘긴다
  args.push('--strict-mcp-config', '--mcp-config', JSON.stringify({ mcpServers: servers }));
  if (asking) args.push('--permission-prompt-tool', asking.tool);
  args.push('--tools', session.mode === 'read-only' ? 'Read,Glob,Grep' : CLAUDE_ACTOR_TOOLS.join(','));      // 실행 세션도 Glob·Grep을 받는다(기본 도구에는 없음)
  if (readDirs.length) args.push('--add-dir', ...readDirs);
  // 허용 규칙은 `Bash(ssh -- <별칭> *)`: 옵션 종료(`--`) 뒤의 원격 명령만 맞는다. `ssh <별칭> -o ProxyCommand=…`처럼 별칭 뒤에 ssh 옵션을 둔 명령은
  // 규칙에 맞지 않아 거부된다(OpenSSH는 목적지 뒤의 -o·-F도 해석하므로 `ssh <별칭> *`는 이 기기에서 임의 명령이 실행되게 한다).
  // `--` 형태도 Claude Code가 규칙에 맞는 명령으로 허용해 실행함을 실측으로 확인했다(2026-10-19, 공식 접두 문법 `:*`과는 다름).
  // 별칭은 grantValue가 형식을 검사한 값이다.
  // 안전 명령 자동 허용(WO-12d, goals/safe-commands.js): 접두 규칙 allow와 위험한 인자를 막는 deny. ssh 규칙과 한 --settings로 합친다.
  const allow = [...(granted?.ssh || []).map(alias => `Bash(ssh -- ${alias} *)`), ...(granted?.safe?.allow || [])], deny = granted?.safe?.deny || [];
  if (allow.length || deny.length) args.push('--settings', JSON.stringify({ permissions: { ...(allow.length ? { allow } : {}), ...(deny.length ? { deny } : {}) } }));
  if (model) args.push(`--model=${model}`);
  if (effort) args.push(`--effort=${effort}`);
  args.push(resume ? '--resume' : '--session-id', session.nativeId || session.requestedId);
  return { command: 'claude', args, ...(notes.length ? { notes } : {}) };
}

// ctx는 CliAdapters(runner와 authenticate를 가진다). 결과와 상태 문구는 예전 CliAdapters.deliver와 같다.
// 실제로 띄울 Claude 인자의 --settings 거부 규칙에 읽기 제외 규칙이 모두 들어 있는가(규칙이 없으면 true가 아니다: 확인되지 않은 것으로 본다).
export function readDenyApplied(args, rules) {
  if (!Array.isArray(rules) || !rules.length) return false;
  let deny = [];
  try { deny = JSON.parse(args[args.indexOf('--settings') + 1])?.permissions?.deny || []; } catch { deny = []; }
  return rules.every(rule => deny.includes(rule));
}
async function deliverCli(ctx, session, delivery, { signal, onEvent = () => {}, timeoutMs, goalRemaining, access = null, approval = null, skipGitRepoCheck = false, verifyManagedGit = null, beforeDispatch = null, beforeSend = null, readDirs = [], denyRules = [], codexPermissions = null, tolerateOptionalDenials = false } = {}) {
    let authentication;
    for (let tryNo = 1; ; tryNo++) {      // 로그인 확인 시간 초과(transient)는 로그아웃이 아니므로 잠시 뒤 두 번까지 다시 확인한다
      try { authentication = await ctx.authenticate(session, ctx.runner);break; }
      catch (error) {
        if (error.transient && tryNo < 3 && !signal?.aborted) { await new Promise(resolve => setTimeout(resolve, ctx.authRetryMs ?? 3000));continue; }
        return { status: 'not_sent', reason: error.message, ...keyOf(error), ...(error.transient ? { transient: true } : {}) };
      }
    }
    if (signal?.aborted) return notSent(m('srvagents.deliver.cancelled'));
    try { beforeSend?.(); } catch (error) { return {status:'not_sent', reason:error.message, ...keyOf(error)}; }
    let call;
    try { if (verifyManagedGit) skipGitRepoCheck = verifyManagedGit(); }
    catch (error) { return { ...notSent(m('srvagents.deliver.folderCheck', cause(error))), code: 'work_folder_invalid' }; }
    try {
      call = invocation(session, access, approval, { skipGitRepoCheck, readDirs, denyRules, codexPermissions });
    } catch (error) {
      return notSent(m('srvagents.deliver.badModel', cause(error)));
    }
    if (session.provider === 'claude' && Array.isArray(access?.readExcludeRules)) {      // 읽기 제외 경로의 거부 규칙이 실제로 세션 인자에 들어갔는지 확인하고 알린다(서버가 이 확인이 있을 때만 폴더 검색을 허용한다)
      const verified = readDenyApplied(call.args, access.readExcludeRules);
      try { onEvent({ kind: 'read_deny', verified, rules: verified ? access.readExcludeRules : [] }); } catch { /* 기록 실패는 전달과 격리한다 */ }
    }
    let nativeId = session.nativeId, resultText = '', completed = false, failed = false, denied = false, usage = null, denials = [], commandLog = [];
    let optionalDenials = false, readOnlyDenials = false, moreDenied = 0, observedModel = null, providerError = null, modelRejected = false, progressed = false;
    const usageSum = emptyUsage();      // Antigravity: 이번 호출의 단계 사용량 합
    const parser = createEntryParser(session.provider);
    const emitEntries = entries => {
      for (const entry of entries) {
        try { onEvent({ kind: 'stream', entry }); } catch { /* 표시 실패는 전달과 격리한다. */ }
      }
    };
    try { beforeDispatch?.(); } catch(error) { return {status:'not_sent',reason:error.message, ...keyOf(error)}; }
    const run = () => ctx.runner(call.command, call.args, { cwd: session.cwd, input: call.wrapInput ? call.wrapInput(delivery.body) : delivery.body, timeoutMs:goalRemaining ? Infinity : timeoutMs, goalRemaining,
      maxBytes: 4 * 1024 * 1024, signal, env: authentication.env, onLine: line => {
        const event = JSON.parse(line);
        if (signal?.aborted) parser.finish(false);
        emitEntries(parser.push(event));      // 실패 result/error는 버퍼를 버리고 일반 경계는 직전 블록을 내보낸다
        if (session.provider === 'codex') {
          if (['item.started', 'item.updated', 'item.completed'].includes(event.type)) progressed = true;
          if (event.type === 'thread.started') {
            check(uuid(event.thread_id), m('srvagents.deliver.badThreadId'));
            check(!nativeId || nativeId === event.thread_id, m('srvagents.deliver.threadIdMismatch'));
            nativeId = event.thread_id;
            onEvent({ kind: 'identity', nativeId });
          }
          if (event.type === 'item.completed' && event.item?.type === 'agent_message') resultText = event.item.text || '';
          if (event.type === 'turn.completed') {
            completed = true;
            usage = event.usage || null;
          }
          if (['turn.failed', 'error'].includes(event.type)) {
            failed = true;
            resultText = event.error?.message || event.message || '공급자 실행 실패';
            if (typeof event.error?.message === 'string') providerError = event.error.message;
            if ((event.type === 'turn.failed' && event.error?.code === 'model_not_found') || modelNotFound(event)) modelRejected = true;
          }
          if (event.type === 'item.started') onEvent({ kind: 'working', itemType: event.item?.type });
        } else if (session.provider === 'antigravity') {
          if (event.event === 'init') {
            check(uuid(event.conversation_id), m('srvagents.deliver.badConversationId'));
            check(!nativeId || nativeId === event.conversation_id, m('srvagents.deliver.conversationIdMismatch'));
            nativeId = event.conversation_id;
            if (typeof event.init?.model === 'string' && /^[a-z0-9][a-z0-9._-]{0,60}$/i.test(event.init.model)) observedModel = event.init.model;
            onEvent({ kind: 'identity', nativeId });
          }
          if (event.event === 'step_update') {
            const step = event.step_update ?? {};
            progressed = true;
            if (step.step_type === 'agent_response' && step.state === 'DONE') addUsage(usageSum, step.usage);
            if (step.step_type === 'agent_response' || step.step_type === 'tool') onEvent({ kind: 'working' });
          }
          if (event.event === 'result') {
            const r = event.result ?? {};
            completed = true;
            failed = r.status !== 'SUCCESS';
            resultText = r.response || r.error || '';
            if (failed && typeof r.error === 'string') providerError = r.error;
            usage = usageSum;
            denied = Array.isArray(r.denied_actions) && r.denied_actions.length > 0;
            denials = (Array.isArray(r.denied_actions) ? r.denied_actions : []).slice(0, 5).map(item => ({ tool: String(item?.action ?? '').slice(0, 40), target: '' }));
          }
        } else if (session.provider === 'gemini') {
          if (event.type === 'init') {
            const observed = event.session_id;
            check(uuid(observed) && observed === (nativeId || session.requestedId), m('srvagents.deliver.geminiIdMismatch'));
            nativeId = observed;
            onEvent({ kind: 'identity', nativeId });
          }
          if (event.type === 'message' && event.role === 'assistant') resultText += event.content || '';
          if (event.type === 'tool_use') onEvent({ kind: 'working' });
          if (event.type === 'result') {
            completed = true;
            failed = event.status !== 'success';
            usage = event.stats || null;
          }
        } else {
          if (event.session_id) {
            check(uuid(event.session_id) && event.session_id === (nativeId || session.requestedId), m('srvagents.deliver.sessionIdMismatch'));
            nativeId = event.session_id;
            onEvent({ kind: 'identity', nativeId });
          }
          if (event.type === 'rate_limit_event') { const parsed = parseClaudeCapacity(event);if (parsed) onEvent({ kind: 'capacity', capacity: parsed }); }      // 스트림에 이미 오는 용량 값(모델을 따로 부르지 않는다)
          if (event.type === 'result') {
            completed = true;
            failed = Boolean(event.is_error);
            resultText = event.result || (event.errors || []).join('\n');
            usage = event.usage || null;
            denied = Boolean(event.permission_denials?.length);
            denials = summarizeDenials(event.permission_denials);
            readOnlyDenials = onlyReadDenials(event.permission_denials);      // 화면용 요약은 5개로 자르므로 판정은 자르기 전 전체 목록으로 한다
            optionalDenials = Array.isArray(event.permission_denials) && event.permission_denials.length > 0 && event.permission_denials.every(entry => OPTIONAL_TOOLS.has(entry?.tool_name));
            moreDenied = deniedMore(event.permission_denials);      // 요약에 못 담은 (중복을 합친) 거절 개수
          }
          if (event.type === 'assistant') {
            if (typeof event.message?.model === 'string' && /^[a-z0-9][a-z0-9._-]{0,60}$/i.test(event.message.model)) observedModel = event.message.model;
            onEvent({ kind: 'working' });
            for (const block of Array.isArray(event.message?.content) ? event.message.content : []) {      // 실행한 명령의 요약(앞 80자, WO-12d)
              if (block?.type === 'tool_use' && block.name === 'Bash' && typeof block.input?.command === 'string' && commandLog.length < MAX_COMMAND_LOG)
                commandLog.push(commandSummary(block.input.command, maskSecrets));
            }
          }
        }
        return completed;      // 최종 결과 이벤트를 받았다: 러너가 일정 시간 안에 프로세스가 안 끝나면 그 CLI만 정리하고 전달을 닫는다
      } });
    // 실행 파일이 시작되지 못한 ENOENT는 「실행 파일 없음」과 「작업 폴더 없음」이 같은 코드다(작업 폴더를 잠깐 다시 만드는 일이 있다): 짧게 두 번 다시 시도하고, 끝내 안 되면 어느 쪽인지 이유에 적는다.
    let result = await run();
    for (let tryNo = 1; !result.spawned && result.reason === 'ENOENT' && tryNo <= 2 && !signal?.aborted; tryNo++) {
      await new Promise(resolve => setTimeout(resolve, ctx.spawnRetryMs ?? 2000));
      result = await run();
    }
    if (!result.spawned && result.reason === 'ENOENT') {
      let folderExists = true;
      try { folderExists = (await import('node:fs')).statSync(session.cwd).isDirectory(); } catch { folderExists = false; }
      return { ...notSent(folderExists ? m('srvagents.deliver.noExecutable', call.command) : m('srvagents.deliver.noFolder', String(session.cwd))),
        code: folderExists ? 'executable_missing' : 'work_folder_missing', transient: !folderExists };
    }
    emitEntries(parser.finish(Boolean(result.spawned && !result.reason && completed && nativeId && !failed && result.code === 0 && !signal?.aborted)));
    if (!result.spawned) return notSent(m('srvagents.deliver.startFailed', String(result.reason)));
    const diagnostic = maskSecrets(String(providerError || result.stderr || '')).slice(0, 4000) || null;
    if (session.provider === 'codex' && (modelRejected || result.code !== 0 && structuredModelRejection(result.stderr))
      && !progressed && !result.reason && !completed)
      return { status: 'refused', nativeId, providerFailed: true, code: 'model_not_found', diagnostic,
        result: '선택한 모델을 Codex가 지원하지 않는다고 응답했습니다.' };
    if (result.reason || !completed || !nativeId)
      return { status: 'uncertain', nativeId, ...(result.reason ? { reason: result.reason } : say(m('srvagents.deliver.noCompletion'))), diagnostic, usage, usageScope:usage ? (session.provider==='codex'?'turn':'delivery') : 'unknown' };
    // refused의 이유를 화면에 보일 수 있게 거절된 도구(이름·대상 파일 이름만)와 실패 여부를 함께 돌려준다. 거절만 있고 공급자 실패가 아니면 providerFailed는 false다.
    // 방해금지 작업에서 에이전트가 거절된 명령·조회(셸, 웹 검색·가져오기, 읽기) 뒤에도 정상 결론을 낸 경우: 그 거절 이력만으로 목표를 막지 않는다(거절 개수는 남긴다). 파일을 쓰지 못한 거절은 결과가 빠졌을 수 있어 막는다.
    const ignoredDenials = denied && tolerateOptionalDenials && optionalDenials && !failed && result.code === 0 && String(resultText || '').trim() ? Math.max(1, denials.length + moreDenied) : 0;
    if (failed || result.code !== 0 || (denied && !ignoredDenials)) return { status: 'refused', nativeId, result: resultText, usage, usageScope:session.provider==='codex'?'turn':'delivery', diagnostic, actualModel: observedModel ? { model: observedModel, source: 'assistant.message.model' } : null, denials, readOnlyDenials,
      deniedMore: moreDenied, commandLog,
      providerFailed: failed
      || result.code !== 0,
      ...say(denied ? m('srvagents.deliver.toolDenied', deniedNames(denials)) : m('srvagents.deliver.providerFailed')) };
    return { status: 'succeeded', nativeId, result: resultText, usage, ...(ignoredDenials ? { deniedIgnored: ignoredDenials, denials } : {}), usageScope:session.provider==='codex'?'turn':'delivery', actualModel: observedModel ? { model: observedModel, source: 'assistant.message.model' } : null, commandLog, authSource: authentication.source, ...(call.notes
      ? { diagnostic: call.notes.join(' ') } : {}) };
}

export const cliProvider = { id: 'cli', matches: () => true, deliver: deliverCli };

// 허용 범위에 쓰는 공급자 CLI 값이 설치된 CLI의 --help에 실제로 있는지 보는 준비 검사의 기준(모델 호출 없음).
export const MODE_SUPPORT = {
  claude: { args: ['--help'], needs: ['acceptEdits', '--permission-prompts', '--tools', '--strict-mcp-config'] },
  gemini: { args: ['--help'], needs: ['auto_edit', 'plan', '--approval-mode'] },
  codex: { args: ['exec', '--help'], needs: ['--sandbox', 'workspace-write', 'read-only'] },
  antigravity: { args: ['--help'], needs: ['--conversation', '--input-format', '--settings', '--add-dir'] }
};
const modes = (status, detail) => setMsg(setMsg({ id: 'modes', label: null, status, detail: null }, 'label', m('srvagents.modes.label')), 'detail', detail);
export async function modeSupport(provider, runner) {
  const rule = MODE_SUPPORT[provider];
  const help = await runner(cliCommand(provider), rule.args, { timeoutMs: 8000, maxBytes: 200000 }).catch(() => null);
  const text = help && help.code === 0 ? `${help.stdout}\n${help.stderr || ''}` : '';
  if (!text) return modes('unknown', m('srvagents.modes.noHelp'));
  const missing = rule.needs.filter(token => !text.includes(token));
  return missing.length
    ? modes('unknown', m('srvagents.modes.missing', missing.join(', ')))
    : modes('ready', m('srvagents.modes.supported'));
}

// 거절된 것이 모두 읽기 도구(Read·Glob·Grep)인가(자르기 전 전체 목록으로). 하나라도 다른 도구면 false, 목록이 비면 false.
export const READ_TOOLS = new Set(['Read', 'Glob', 'Grep']);
export const onlyReadDenials = list => Array.isArray(list) && list.length > 0 && list.every(entry => READ_TOOLS.has(entry?.tool_name));

// 거절된 도구 호출의 요약: 도구 이름과 대상(파일은 이름만, 명령은 앞부분을 비밀 가려서). 최대 5개.
// 요약은 같은 도구·같은 대상을 한 번만 세어 5개까지다. 쓰기·명령 같은 읽기 도구가 아닌 거절을 먼저 남기고(읽기 거절에 가려 안 보이는 일이 없게),
// 나머지 개수는 deniedMore로 알린다(중복을 합친 기준).
function describeDenial(entry) {
  const input = entry?.tool_input && typeof entry.tool_input === 'object' ? entry.tool_input : {};
  const file = [input.file_path, input.path, input.notebook_path].find(value => typeof value === 'string');
  const target = file ? file.split('/').filter(Boolean).at(-1) ?? '' : typeof input.command === 'string' ? maskSecrets(input.command,
    { bounded: true }).split('\n')[0].slice(0, 60)
    : typeof input.pattern === 'string' ? maskSecrets(input.pattern.split('/').filter(Boolean).at(-1) ?? '', { bounded: true }).slice(0, 60) : '';
  return { tool: String(entry?.tool_name ?? '').slice(0, 40), target: target.slice(0, 80) };
}
function distinctDenials(list) {
  if (!Array.isArray(list)) return [];
  const ordered = [...list.filter(entry => !READ_TOOLS.has(entry?.tool_name)), ...list.filter(entry => READ_TOOLS.has(entry?.tool_name))];
  const seen = new Set();
  return ordered.map(describeDenial).filter(item => {
    const key = `${item.tool}\0${item.target}`;
    return seen.has(key) ? false : (seen.add(key), true);
  });
}
// 거절된 도구의 이름(사용자가 읽는 말 + 도구 이름), 최대 3개.
const OPTIONAL_TOOLS = new Set(['Bash', 'WebSearch', 'WebFetch', 'Read', 'Glob', 'Grep', 'ToolSearch', 'Skill', 'TaskStop']);
const TOOL_WORDS = { Bash: 'command', WebSearch: 'webSearch', WebFetch: 'webFetch', Read: 'read', Glob: 'read', Grep: 'read', Write: 'write', Edit: 'write', MultiEdit: 'write', NotebookEdit: 'write' };
export const deniedNames = denials => {
  const names = [...new Set((denials || []).map(row => String(row?.tool || row?.tool_name || '').slice(0, 40)).filter(Boolean))].slice(0, 3);
  return m('srvagents.deliver.toolNames', names.length, ...names.map(name => (TOOL_WORDS[name] ? m(`srvagents.tool.${TOOL_WORDS[name]}`, name) : name)));
};
export const deniedMore = list => Math.max(0, distinctDenials(list).length - 5);
export const summarizeDenials = list => distinctDenials(list).slice(0, 5);
