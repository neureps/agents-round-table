// 공급자가 한 줄씩 내보내는 스트림 이벤트를 현황창에 보일 항목으로 바꾼다(순수 함수, WO-16). 표시 전용이다: 항목은 판정·권한·근거에 쓰이지 않는다.
// 항목: { type: 'text' | 'tool' | 'tool_result', text?, tool?, target?, code?, error? }. 알 수 없는 이벤트는 항목이 없다.
// 한 줄이 아주 커도 여기서 64KB로 먼저 자른다(여유분: 마스킹이 큰 글에서 느려지지 않게). 마스킹은 기록 쪽에서 이 여유분 위에서 하고 그 뒤에 항목 2KB·출력 1KB로 다시 자른다
// (마스킹 전에 최종 길이로 자르면 경계에 걸린 비밀의 앞부분이 남는다). 저장은 완성된 블록 단위만이다: Claude의 assistant 메시지 블록, Codex의 item.started/item.completed.
// Claude/Codex 부분 델타와 thinking·redacted_thinking·reasoning 블록은 저장하지 않는다. Gemini 조각은 아래 전달별 파서에서 완성 블록으로 합친다.
import { antigravityTool } from './antigravity.js';
const CUT = 65536;
const cut = (value, max = CUT) => String(value ?? '').slice(0, max);
const toolId = value => typeof value === 'string' && /^[A-Za-z0-9_:-]{1,128}$/.test(value) ? { toolId: value } : {};
const FILE_TOOLS = new Set(['Read', 'Edit', 'Write', 'MultiEdit', 'NotebookEdit', 'Glob', 'Grep']);

const PLAN_STATUS = new Set(['pending', 'in_progress', 'completed', 'deleted']);
// 할 일 목록·계획 갱신(「지금 하는 일」의 근거). 모양이 다르면 항목을 만들지 않는다.
export const planItems = list => (Array.isArray(list) ? list : []).slice(0, 30).map(row => {
  const status = row?.completed === true ? 'completed' : row?.status === 'inProgress' ? 'in_progress' : PLAN_STATUS.has(row?.status) ? row.status : 'pending';
  const text = cut(row?.content ?? row?.step ?? row?.text ?? row?.subject, 300);
  return text ? { text, status, ...(row?.activeForm ? { activeText: cut(row.activeForm, 300) } : {}) } : null;
}).filter(Boolean);
function claudePlan(name, input) {
  if (name === 'TodoWrite') { const items = planItems(input.todos);return items.length ? { type: 'plan', items } : null; }
  if (name === 'TaskCreate' && input.subject) return { type: 'plan', task: { text: cut(input.subject, 300), ...(input.activeForm ? { activeText: cut(input.activeForm, 300) } : {}) } };
  if (name === 'TaskUpdate' && input.taskId !== undefined) return { type: 'plan', task: { id: cut(input.taskId, 40), ...(PLAN_STATUS.has(input.status) ? { status: input.status } : {}),
    ...(input.subject ? { text: cut(input.subject, 300) } : {}), ...(input.activeForm ? { activeText: cut(input.activeForm, 300) } : {}) } };
  return null;
}
function claudeToolUse(block) {
  const input = block.input && typeof block.input === 'object' ? block.input : {};
  const plan = claudePlan(block.name, input);
  if (plan) return plan;
  if (block.name === 'Bash') return { type: 'tool', tool: 'Bash', target: cut(input.command), ...toolId(block.id) };
  if (FILE_TOOLS.has(block.name)) return { type: 'tool', tool: String(block.name), target: cut(input.file_path ?? input.path ?? input.pattern), ...toolId(block.id) };
  return { type: 'tool', tool: cut(block.name), target: '', ...toolId(block.id) };
}
const resultText = content => (typeof content === 'string' ? content : Array.isArray(content)
  ? content.map(part => (typeof part?.text === 'string' ? part.text : '')).join('\n') : '');

export function entriesOf(provider, event) {
  const out = [];
  if (!event || typeof event !== 'object') return out;
  if (provider === 'claude') {
    const blocks = Array.isArray(event.message?.content) ? event.message.content : [];
    if (event.type === 'assistant') {
      for (const block of blocks) {
        if (block?.type === 'text' && block.text?.trim()) out.push({ type: 'text', text: cut(block.text),...(block.text.length>CUT?{truncated:true}:{}) });
        else if (block?.type === 'tool_use') out.push(claudeToolUse(block));
      }
    } else if (event.type === 'user') {
      for (const block of blocks) if (block?.type === 'tool_result') out.push({ type: 'tool_result', text: cut(resultText(block.content)),
        error: block.is_error === true, ...toolId(block.tool_use_id) });      // Claude는 실패에만 is_error를 붙인다
    }
    return out;
  }
  if (provider === 'codex') {
    const item = event.item;
    if (!item || typeof item !== 'object') return out;
    if (item.type === 'todo_list') {
      const items = planItems(item.items);
      const next = items.findIndex(row => row.status !== 'completed');      // Codex의 목록에는 진행 중 표시가 없다: 아직 끝나지 않은 첫 항목이 지금 하는 일이다
      if (next >= 0) items[next] = { ...items[next], status: 'in_progress' };
      if (items.length) out.push({ type: 'plan', items });
    } else if (event.type === 'item.completed' && item.type === 'agent_message' && item.text?.trim()) out.push({ type: 'text', text: cut(item.text),...(item.text.length>CUT?{truncated:true}:{}) });
    else if (event.type === 'item.started' && item.type === 'command_execution') out.push({ type: 'tool', tool: 'Bash', target: cut(item.command), ...toolId(item.id) });
    else if (event.type === 'item.completed' && item.type === 'command_execution') {
      out.push({ type: 'tool_result', text: cut(item.aggregated_output), code: Number.isInteger(item.exit_code) ? item.exit_code : null,
        ...(Number.isInteger(item.exit_code)?{error:item.exit_code !== 0}:{}), ...toolId(item.id) });
    } else if (event.type === 'item.completed' && item.type === 'file_change') {
      for (const change of (Array.isArray(item.changes) ? item.changes : []).slice(0, 8)) out.push({ type: 'tool', tool: 'Edit', target: cut(change?.path) });
    }
    return out;
  }
  if (provider === 'gemini') {
    if (event.type === 'tool_use') out.push({ type: 'tool', tool: cut(event.tool_name ?? event.name),
      target: cut(typeof event.parameters === 'string' ? event.parameters : JSON.stringify(event.parameters ?? {})) });
    else if (event.type === 'tool_result') out.push({ type: 'tool_result', text: cut(event.output ?? event.result),
      ...(['success','error'].includes(event.status)?{error:event.status==='error'}:{}) });
  }
  return out;
}
// 전달마다 하나씩 만든다. Gemini message는 조각이므로 이 상태를 갖는 경로에서만 항목으로 만든다.
// 64KB를 넘긴 블록은 일부도 내보내지 않고 다음 경계까지 폐기한다(잘린 비밀을 저장하지 않는다).
export function createEntryParser(provider) {
  let buffer = '', dropped = false, ended = false;
  if (provider === 'antigravity') return antigravityParser();
  const flush = () => {
    const out = !dropped && buffer.trim() ? [{ type: 'text', text: buffer }] : [];
    buffer = '';
    dropped = false;
    return out;
  };
  const discard = () => { buffer = ''; dropped = false; };
  return {
    push(event) {
      if (ended) return [];
      if (provider !== 'gemini') return entriesOf(provider, event);
      if (!event || typeof event !== 'object') return [];
      // 실패/취소와 result는 보통 경계와 다르다. 정상 result도 프로세스의 성공 종료를 확인한 뒤 finish에서 flush한다.
      if (['error', 'cancelled', 'canceled'].includes(event.type) || (event.type === 'result' && event.status !== 'success')) {
        discard();
        ended = true;
        return [];
      }
      if (event.type === 'result') return [];
      if (event.type === 'message' && event.role === 'assistant') {
        const piece = String(event.content ?? '');
        if (!dropped && buffer.length + piece.length <= CUT) buffer += piece;
        else { buffer = ''; dropped = true; }
        return [];
      }
      return [...flush(), ...entriesOf(provider, event)];
    },
    finish(success) {
      if (ended) return [];
      ended = true;
      if (provider === 'gemini' && success) return flush();
      discard();
      return [];
    }
  };
}
// 공개 화면용(사용자 결정 정정): 글·승인 대기·최종 요약만 그대로 보낸다. 도구 호출(이름·명령·파일 이름)과 출력은 내용 없이 표식만 보낸다(마스킹이 모든 비밀 모양을 알지 못한다).
export function publicEntry(entry) {
  if (!entry || typeof entry !== 'object') return null;
  if (entry.type === 'tool' || entry.type === 'tool_result') return { type: entry.type, hidden: true };
  if (entry.type === 'final') return { type: 'final', summary: entry.summary ?? null, text: entry.summary ? '' : String(entry.text ?? '').slice(0, 400),
    ...(!entry.summary && entry.textMsg ? { textMsg: entry.textMsg } : {}), ...(!entry.summary && entry.exactText===true ? {exactText:true}: {}) };
  if (entry.type === 'supervisor') return { type: 'supervisor', subtype: String(entry.subtype ?? 'prompt'), summary: String(entry.summary ?? '').slice(0, 300), ...(entry.summaryMsg ? { summaryMsg: entry.summaryMsg } : {}), text: '' };
  if (entry.type === 'user') return { type: 'user', text: String(entry.text ?? ''), ...(entry.targetRole ? { targetRole: String(entry.targetRole) } : {}) };
  if (entry.type === 'plan') return { type: 'plan', ...(entry.items ? { items: entry.items } : {}), ...(entry.task ? { task: entry.task } : {}) };      // 에이전트가 쓴 할 일 글(답 글과 같은 공개 범위)
  if (entry.type === 'text') return {type:'text',text:String(entry.text ?? ''),...(entry.truncated===true?{truncated:true}:{})};
  return { type: entry.type, text: String(entry.text ?? ''), ...(entry.textMsg ? { textMsg: entry.textMsg } : {}) };
}

// Antigravity(agy) stream-json: step_update의 agent_response는 text_delta 조각이므로 단계가 끝날 때(DONE) 한 글로 합친다. 도구 단계는 ACTIVE에서 tool, DONE·ERROR에서 tool_result.
function antigravityParser() {
  const pieces = new Map();      // step_index → 글 조각
  let ended = false;
  return {
    push(event) {
      if (ended || !event || typeof event !== 'object') return [];
      if (event.event === 'result' && event.result?.status !== 'SUCCESS') { pieces.clear();ended = true;return []; }
      if (event.event !== 'step_update') return [];
      const step = event.step_update;
      if (!step || typeof step !== 'object') return [];
      const index = Number.isInteger(step.step_index) ? step.step_index : -1, id = `agy-${index}`;
      if (step.step_type === 'agent_response') {
        if (typeof step.text_delta === 'string') pieces.set(index, (pieces.get(index) ?? '') + step.text_delta);
        if (step.state === 'DONE' || step.state === 'ERROR') {
          const text = (pieces.get(index) ?? '').trim();
          pieces.delete(index);
          return text && step.state === 'DONE' ? [{ type: 'text', text: cut(text), ...(text.length > CUT ? { truncated: true } : {}) }] : [];
        }
        return [];
      }
      if (step.step_type === 'tool') {
        const info = step.tool_info && typeof step.tool_info === 'object' ? step.tool_info : {};
        if (step.state === 'ACTIVE') {
          const { tool, target } = antigravityTool(step.tool_name ?? info.name, info.parameters);
          return [{ type: 'tool', tool: cut(tool, 80), target: cut(target), ...toolId(id) }];
        }
        if (step.state === 'DONE') return [{ type: 'tool_result', text: cut(typeof info.output === 'string' ? info.output : ''), error: false, ...toolId(id) }];
        if (step.state === 'ERROR') return [{ type: 'tool_result', text: cut(info.error?.message ?? ''), error: true, ...toolId(id) }];
      }
      return [];
    },
    finish() { ended = true;pieces.clear();return []; }
  };
}
