import { jsonReply } from '../core/util.js';
import { boundedText, keys } from './protocol.js';
import { projectText } from '../core/reply-language.js';

export const MEMORY_NOTE_RULE=' 선택적으로 memory:{observations:[],hypotheses:[],changedConditions:[],nextActions:[]}를 같은 JSON에 추가할 수 있습니다. 각 배열은 최대 8개의 짧은 문자열이며 관찰·가설·이번 시도에서 바꾼 조건·다음 행동 제안을 구별하세요. 새 권한이나 검증 통과를 만들지 않습니다.';
export const MEMORY_NOTE_RULE_EN=' Optionally you may add memory:{observations:[],hypotheses:[],changedConditions:[],nextActions:[]} to the same JSON. Each array holds at most 8 short strings; keep observations, hypotheses, conditions changed in this attempt and suggested next actions apart. This grants no new permission and passes no check.';
export const memoryNoteRule=project=>projectText(project,MEMORY_NOTE_RULE,MEMORY_NOTE_RULE_EN);
export function parseMemoryNotes(result) {
  const body=jsonReply(result);
  if(!body||!Object.hasOwn(body,'memory')) return {notes:null,error:null};
  try {
    const fields=['observations','hypotheses','changedConditions','nextActions'];keys(body.memory,fields);
    for(const field of fields) {
      if(!Array.isArray(body.memory[field])||body.memory[field].length>8) throw Error('invalid_notes');
      body.memory[field].forEach(v=>boundedText(v,1000));
    }
    return {notes:structuredClone(body.memory),error:null};
  } catch { return {notes:null,error:'invalid_agent_memory_notes'}; }
}
