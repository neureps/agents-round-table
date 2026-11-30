// WO-12: Claude CLI 세션의 승인 요청(--permission-prompt-tool)을 결정함으로 잇는다.
// 전달마다 무작위 토큰을 만들어(메모리에만) 0600 파일에 주소와 함께 써 두고, 그 전달의 승인 MCP 서버(src/agents/mcp-approval.js)가 파일에서 읽어
// 127.0.0.1 엔드포인트로 묻는 요청을 ApprovalQueue와 같은 규칙으로 결정함에 올린다: 이번 한 건만 허용, 10분 무응답 거절, 일시정지·종료·전달 취소 시 거절.
// 토큰은 명령줄·환경·이벤트·상태 어디에도 없다. 요청은 전달 id(토큰)와 MCP 서버 pid에 묶이고 전달당 동시 3건까지다. 모든 실패는 거절이다.
import { m } from '../../public/i18n/index.js';
import { quietEnabled } from './quiet-v2.js';
import { inEnglish, projectText } from '../core/reply-language.js';
import path from 'node:path';
import { lstat, mkdir, readdir, rm } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { Fault, check, secret } from '../core/util.js';
import { writePrivateFile } from '../core/private-files.js';
import { TOOL_METHOD } from '../agents/approvals.js';
import { commandAllowed } from './access-grants.js';
import { TOOL_NAME, SERVER_NAME } from '../agents/mcp-approval.js';
import { quietApprove } from './quiet/tool-decision.js';

export const MCP_SERVER_PATH = fileURLToPath(new URL('../agents/mcp-approval.js', import.meta.url));
export const PERMISSION_TOOL = `mcp__${SERVER_NAME}__${TOOL_NAME}`;
// 켜고 끄는 지점은 여기 한 곳이다(사용자 재확인 중): 새 목표의 기본 켬 여부, 공개 주소(폰)에서 답할 수 있는지.
export const APPROVAL_POLICY = Object.freeze({ askByDefault: true, publicMayAnswer: true });
export const MAX_OPEN_PER_DELIVERY = 3;
export const MAX_COMMAND_CHARS = 8000;      // 이보다 긴 명령은 일부만 보여 줄 수 없으니(뒤에 숨은 부분이 없게) 묻지 않고 거절한다
const APPROVAL_DIR = 'agent-approvals';

// 입력 객체를 키 순서가 일정한 JSON으로(중첩 포함). 카드에 보이는 문자열과 비교에 쓰는 문자열이 같은 모양이 되게 한다.
const sorted = value => (Array.isArray(value) ? value.map(sorted) : value && typeof value === 'object'
  ? Object.fromEntries(Object.keys(value).sort().map(key => [key, sorted(value[key])])) : value);
export const canonicalInput = input => JSON.stringify(sorted(input && typeof input === 'object' ? input : {}), null, 2);
// 명령 실행 도구의 입력: command(문자열)에 화면에 영향이 없는 보조 칸만 있을 때. 이 모양일 때만 '항상 허용'이 가능하고 명령 원문이 곧 입력이다.
// 그 밖의 칸(예: 샌드박스 해제 같은 실행 방식)이 하나라도 있으면 명령만 같다고 같은 요청이 아니므로 입력 전체를 보여 주고 이번만 허용한다.
export const PLAIN_COMMAND_KEYS = Object.freeze(['command', 'description', 'timeout', 'run_in_background']);
export const isPlainCommand = (input, tool = 'Bash') => tool === 'Bash' && Boolean(input) && typeof input === 'object'
  && typeof input.command === 'string' && Object.keys(input).every(key => PLAIN_COMMAND_KEYS.includes(key));
// 도구 입력을 사람이 볼 문자열로: 일반 명령이면 원문 그대로(줄바꿈 포함, 줄이지 않는다), 그 밖의 도구(Write·Edit·…)는 입력 전체(정규화 JSON, 내용 포함).
export function toolSummary(tool, input) {
  return isPlainCommand(input, tool) ? input.command : canonicalInput(input);
}

export const agentApprovals = {
  approvalFile(deliveryId) {
    return path.join(this.dataDir, APPROVAL_DIR, `${String(deliveryId).replace(/[^A-Za-z0-9-]/g, '')}.json`);
  },
  // 전달 하나의 승인 연결: 토큰과 0600 파일. 데이터 폴더나 승인 서버 주소가 없으면 null(승인 도구 없이 지금처럼 묻지 않는다).
  async issueApproval(delivery, session) {
    if (!this.dataDir || !this.approvalEndpoint) return null;
    const token = secret(), file = this.approvalFile(delivery.id);
    await mkdir(path.dirname(file), { recursive: true, mode: 0o700 });
    check(!(await lstat(path.dirname(file))).isSymbolicLink(), m('srvgoals.approval.linkFolder'), 409);
    const projectId = delivery.projectId ?? (delivery.runId ? this.store.get('runs', delivery.runId)?.projectId : null);
    const english = Boolean(projectId) && inEnglish(this.store.get('projects', projectId));      // 승인 서버가 스스로 쓰는 거절 문장의 언어(영어 프로젝트만 칸이 있다)
    await writePrivateFile(file, { url: this.approvalEndpoint, token, ...(english ? { language: 'en' } : {}) });
    this.approvalTokens.set(token, { runId: delivery.runId, deliveryId: delivery.id, sessionId: session.id, pid: null, file });
    return { token, file };
  },
  async revokeApproval(issued, deliveryId) {
    if (issued?.token) this.approvalTokens?.delete(issued.token);
    if (deliveryId) this.approvals.declineDelivery(deliveryId, 'finished');      // 끝난 전달에 남은 대기 요청은 거절한다
    if (issued?.file) await rm(issued.file, { force: true });
  },
  // 서버가 시작할 때 지난 실행에서 남은 연결 파일을 지운다(전달은 서버와 함께 끝났다).
  async sweepApprovalFiles() {
    if (!this.dataDir) return;
    const dir = path.join(this.dataDir, APPROVAL_DIR);
    const failures = [];
    for (const name of await readdir(dir).catch(() => [])) {
      await rm(path.join(dir, name), { force: true }).catch(error => failures.push(error.code || error.message));      // 못 지운 것은 건너뛰고 계속한다
    }
    if (failures.length) throw new Error(`승인 연결 파일 ${failures.length}개를 지우지 못했습니다(${[...new Set(failures)].join(', ')}).`);
  },
  // 승인 도구 요청 하나(토큰은 서버가 Authorization 헤더에서 꺼내 준다). {id, answer}를 돌려주고 answer는 allow/deny 결정으로 정해진다.
  async requestAgentApproval(token, body) {
    const owner = this.approvalTokens?.get(token);
    if (!owner) throw new Fault(m('srvgoals.approval.credential'), 401);
    check(body && typeof body === 'object' && typeof body.tool_name === 'string' && body.tool_name.length <= 200, m('srvgoals.approval.toolName'));
    check(Number.isInteger(body.pid) && body.pid > 0, m('srvgoals.approval.noServer'), 403);
    owner.pid ??= body.pid;      // 처음 요청한 MCP 서버 프로세스에 묶는다
    check(owner.pid === body.pid, m('srvgoals.approval.wrongServer'), 403);
    let run = this.store.get('runs', owner.runId);
    const quietOwner = this.quietRunOwner(run);
    check((run?.askApprovals === true || quietOwner) && !this.draining, m('srvgoals.approval.notAsking'), 409);
    check(this.approvals.list().filter(e => e.deliveryId === owner.deliveryId).length < MAX_OPEN_PER_DELIVERY, m('srvgoals.approval.tooMany'), 429);
    const plain = isPlainCommand(body.input, body.tool_name), text = toolSummary(body.tool_name, body.input);
    const askedBy = run?.projectId ? this.store.get('projects', run.projectId) : null;
    const say = (korean, english) => projectText(askedBy, korean, english);      // 에이전트에게 돌려주는 거절 문장의 언어
    if (text.length > MAX_COMMAND_CHARS) {      // 일부만 보고 허용하게 하지 않는다
      return { id: null, answer: Promise.resolve({ behavior: 'deny', message: say(`입력이 ${MAX_COMMAND_CHARS}자보다 길어 묻지 않고 거절했습니다. 나눠서 실행하세요.`, `Denied without asking: the input is longer than ${MAX_COMMAND_CHARS} characters. Split it and run the parts.`) }) };
    }
    if (!quietOwner && run?.projectId && quietEnabled(this.store.get('projects', run.projectId))) {      // 켜져 있지만 running이 아니다(idle·멈춤): 사람 승인 대기열로 보내지 않고 거절한다
      this.store.event('approval.quiet_declined', { runId: run.id, deliveryId: owner.deliveryId, tool: body.tool_name.slice(0, 80) }, this.now());
      return { id: null, answer: Promise.resolve({ behavior: 'deny', message: say('방해금지가 쉬는 중이라 도구 요청을 거절했습니다.', 'The tool request was denied because Quiet Mode is resting.') }) };
    }
    if (quietOwner) {      // 방해금지: 판정 순서 ① 반드시 멈출 일 ② 폴더 안 ③ 안전·테스트 목록·기존 허용 ④ 거절(+접근 거절 경로). 사용자에게 묻지 않는다.
      const decision = await quietApprove(this, run, { tool: body.tool_name, input: body.input, deliveryId: owner.deliveryId });
      return { id: null, answer: Promise.resolve(decision.allow ? { behavior: 'allow' } : { behavior: 'deny', message: say(decision.message, decision.messageEn) }) };
    }
    // 이 프로젝트에서 '항상 허용'된 정확히 같은 명령이면 묻지 않고 허용한다(허용 기록은 허용된 접근 카드에서 철회한다). 기록을 읽지 못하면 평소처럼 묻는다.
    const grants = run.projectId ? await this.readAccessGrants(run.projectId).catch(() => null) : null;
    run=this.store.get('runs',owner.runId);
    if(!run || (run.askApprovals!==true && !quietOwner) || this.draining)return {id:null,answer:Promise.resolve({behavior:'deny',message:say('목표 또는 실행 상태가 변경됐습니다.','The goal or run state changed.')})};
    if (plain && commandAllowed(grants, body.tool_name, text)) {      // 항상 허용은 일반 명령에만 있다(Write·Edit 등은 매번 묻는다)
      this.store.event('approval.auto_allowed', { runId: owner.runId, deliveryId: owner.deliveryId }, this.now());      // 명령 원문은 기록하지 않는다
      return { id: null, answer: Promise.resolve({ behavior: 'allow' }) };
    }
    // 접근 카드로 허용한 것과 읽기 전용 git 확인은 방해금지가 꺼져 있어도 다시 묻지 않는다(반드시 멈출 일·삭제는 묻는다). 판정하지 못하면 평소처럼 묻는다.
    const allowedBy = await this.quietOffAllows(run, body.tool_name, body.input).catch(() => null);
    run = this.store.get('runs', owner.runId);
    if (!run || run.askApprovals !== true || this.draining) return { id: null, answer: Promise.resolve({ behavior: 'deny', message: say('목표 또는 실행 상태가 변경됐습니다.', 'The goal or run state changed.') }) };
    if (allowedBy) {
      this.store.event('approval.auto_allowed', { runId: owner.runId, deliveryId: owner.deliveryId, by: allowedBy }, this.now());      // 명령 원문은 기록하지 않는다
      return { id: null, answer: Promise.resolve({ behavior: 'allow' }) };
    }
    const pending = this.approvals.request({ runId: owner.runId, deliveryId: owner.deliveryId, sessionId: owner.sessionId, method: TOOL_METHOD,
      params: { tool: body.tool_name.slice(0, 80), command: text, cwd: run.cwd, always: plain } });
    this.recordStream(owner.deliveryId, { type: 'approval', state: 'waiting', text: m('srvcards.stream.approvalWaiting', body.tool_name.slice(0, 40)) });      // 현황창에 승인 대기 표시(명령 원문은 승인 카드에만)
    const answer = pending.answer.then(decision => {
      const [state, text] = decision === 'accept' ? ['allowed', m('srvcards.stream.approved')] : pending.outcome() === 'timeout' ? ['timeout', m('srvcards.stream.timedOut')]
        : pending.outcome() === 'declined' ? ['denied', m('srvcards.stream.denied')] : ['denied', m('srvcards.stream.rejected')];
      this.recordStream(owner.deliveryId, { type: 'approval', state, text });
      if (decision !== 'accept') {      // 멈춤 이유가 「앱이 막은 명령」과 「사용자가 거절한 명령」을 구분하게 남긴다
        const delivery = this.store.get('deliveries', owner.deliveryId);
        if (delivery) this.store.put('deliveries', { ...delivery, approvalDeclined: true });
      }
      return decision === 'accept' ? { behavior: 'allow' } : { behavior: 'deny', message: say('사용자가 거절했거나 시간이 지나 거절됐습니다.', 'Denied by the user, or because no answer came in time.') };
    });
    return { id: pending.id, answer };
  }
};
