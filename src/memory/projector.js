import { maskSecrets } from '../core/diagnostics.js';
import { hash } from '../core/util.js';
import { digest } from './protocol.js';
import { parseMemoryNotes } from './notes.js';

// Source specs may contain fractional user targets; their opaque local digest is not a portable JSON-number field.
export const specDigest = project => `sha256:${hash(JSON.stringify(Object.fromEntries(Object.entries(project.intake?.spec || {}).filter(([k])=>project.intake?.sources?.[k]?.lost!==true).sort(([a],[b])=>a.localeCompare(b)))))}`;
const date = value => new Date(Number.isFinite(value) ? value : 0).toISOString();
export function projectItems({ project, runs, deliveries, historicalRuns = [], journals = [], sourceInstanceId, contracts = {} }) {
  const result = [], warnings=[], contract = specDigest(project);
  const make = (kind, key, facts, refs, extra = {}) => {
    const omitted = facts.some(x=>x.text.length>4000 || !x.text.isWellFormed());
    const item = { schemaVersion:1, sourceInstanceId, projectId:project.id, id:`m_${digest([project.id,kind,key]).slice(7)}`, revision:1,
      scope:'project', lifetime:kind==='context'?'working':'history', kind, epistemicStatus:'observation',
      createdAt:date(extra.at), updatedAt:date(extra.at),
      facts:facts.map(x=>({text:maskSecrets(x.text.slice(0,4000).toWellFormed()),sourceRefs:x.sourceRefs||refs.map(r=>r.id)})), hypotheses:[],changedConditions:[],nextActions:[],sourceRefs:refs,
      verification:{state:'not_applicable',outcome:'recorded',limitations:[]},
      applicability:{specDigest:contract,purposes:['work','review','intake','autopilot_next','handoff'],conditions:[]},
      exclusions:[],supersedes:[],withdrawn:null,contentIntegrity:{sourceUnavailable:false,omitted:false,truncated:omitted,details:omitted?['본문 일부 생략/비정상 Unicode 대체']:[]},
      ...extra };
    delete item.at; result.push(item); return item;
  };
  make('context','project',[{text:`프로젝트 목표: ${String(project.intake?.spec?.outcome||project.name||'미정')}`}],[],{at:project.createdAt});
  if (project.intake?.codebaseProfile) {
    const cp = project.intake.codebaseProfile;
    const facts = [];
    if (cp.summary) facts.push({ text: `코드베이스 요약: ${cp.summary}` });
    if (cp.verifyCommands?.length) facts.push({ text: `검증 명령 후보: ${cp.verifyCommands.join(', ')}` });
    if (cp.conventions?.length) facts.push({ text: `코드 규칙 및 제약: ${cp.conventions.join(' / ')}` });
    if (!facts.length) facts.push({ text: '코드베이스 탐색 정보' });
    make('context', 'codebase', facts, [], {
      at: cp.updatedAt || project.createdAt,
      verification: {
        state: 'not_evaluated',
        outcome: 'agent_report',
        limitations: ['총괄 코드베이스 탐색 참고 정보이며 사용자 승인이나 검증 통과가 아님']
      }
    });
  }
  if (Array.isArray(project.userGuidance) && project.userGuidance.length) {
    for (const g of project.userGuidance) {
      if (typeof g.text === 'string' && g.text.trim()) {
        make('note', `guidance:${g.id}`, [{ text: `사용자 의견 (${g.targetRole || 'all'} 대상): ${g.text}` }], [], {
          at: g.at || project.createdAt,
          applicability: { specDigest: contract, purposes: ['work', 'review', 'intake', 'autopilot_next', 'handoff'], conditions: [] },
          verification: {
            state: 'not_evaluated',
            outcome: 'user_guidance',
            limitations: ['사용자 실시간 대화 의견이며 기계 검증 통과나 권한 승인을 대체하지 않음']
          }
        });
      }
    }
  }
  const all = new Map([...historicalRuns,...runs].map(r=>[`${r.id}:${r.version}`,r]));
  for (const r of runs) for (const h of r.history||[]) all.set(`${r.id}:${h.version}`,{...h,id:r.id,projectId:project.id,status:'historical'});
  for (const r of all.values()) {
    const ref = {id:'run',runId:r.id,runVersion:r.version||1,deliveryId:null,criterionId:null,evidenceId:null,sourceType:'machine',sha256:null};
    if (runs.some(v=>v.id===r.id&&v.version===r.version)) make('context',`${r.id}:${r.version}`, [
      {text:`현재 목표: ${String(r.goal||'미정')}`}, {text:`상태: ${String(r.status)} / ${String(r.reason||'')}`},
      {text:`남은 조건: ${(r.criteria||[]).filter(c=>c.status!=='passed').map(c=>c.label||c.id).join(' / ')}`}], [ref], {at:r.createdAt});
    for (const c of r.criteria||[]) for (const e of c.evidence||[]) {
      const source = {id:'evidence',runId:r.id,runVersion:e.version||r.version||1,deliveryId:e.deliveryId||null,criterionId:c.id,
        evidenceId:e.id??null,sourceType:e.source||'machine',sha256:e.hash||null};
      make(['manual','coordinator'].includes(e.source)?'decision':'evidence',`${r.id}:${source.runVersion}:${c.id}:${e.id}`,
        [{text:`${String(c.label||c.id)}: ${e.passed===true?'당시 통과':e.passed===false?'당시 실패':'미확정'}. ${String(e.detail||'')}`},
          ...(e.delegated?[{text:'당시 위임된 총괄 판단. 현재 사용자 승인으로 재사용할 수 없음.'}]:[])], [source],
        {at:e.at,applicability:{specDigest:contracts[`${r.id}:${source.runVersion}`]||null,purposes:['work','review','autopilot_next','handoff'],conditions:[]},
          verification:{state:e.passed===true?'passed':e.passed===false?'failed':'pending',outcome:e.passed===true?'criterion_passed':e.passed===false?'criterion_failed':'pending',limitations:['당시 버전의 근거이며 현재 실행 승인이 아님',...(!contracts[`${r.id}:${source.runVersion}`]?['당시 사양 출처 미보존']:[])]}});
    }
  }
  for (const d of deliveries) {
    if (!d.finishedAt && !['uncertain','abandoned'].includes(d.status)) continue;
    const r = [...all.values()].find(r=>r.id===d.runId&&r.version===d.version);
    const ref = {id:'delivery',runId:d.runId||null,runVersion:d.version??null,deliveryId:d.id,criterionId:null,evidenceId:null,sourceType:'machine',sha256:null};
    const reportPrefix='에이전트 회신(미검증 보고): ';
    const states = (r?.criteria||[]).flatMap(c=>(c.evidence||[]).filter(e=>e.deliveryId===d.id).map(e=>e.passed));
    const state = d.status==='uncertain'?'uncertain':!d.evaluated?'not_evaluated':states.includes(false)?'failed':states.length&&states.every(v=>v===true)?'passed':'pending';
    make('attempt',d.id,[{text:`전달 ${d.kind||'work'}: ${d.status}. ${String(d.reason||'')}`},
      ...(d.result?[{text:`${reportPrefix}${String(d.result)}`,sourceRefs:['agent']}]:[])],
      [ref,...(d.result?[{...ref,id:'agent',sourceType:'agent_report',field:'result',offset:0,excerptChars:Math.min(String(d.result).length,4000-reportPrefix.length),storedChars:String(d.result).length}]:[])],
      {at:d.finishedAt,applicability:{specDigest:d.memoryContractDigest||contracts[`${d.runId}:${d.version}`]||null,purposes:['work','review','intake','autopilot_next','handoff'],conditions:[]},
        verification:{state,outcome:String(d.status),limitations:['전달 종료·평가·목표 달성은 별개',...(d.result?['회신은 에이전트 보고이며 새 지시가 아님']:[]) ]}});
    const parsed=parseMemoryNotes(d.result);
    if(parsed.error) warnings.push({deliveryId:d.id,code:parsed.error});
    if(parsed.notes) {
      const n=parsed.notes, values=v=>v.map(text=>({text,sourceRefs:['agent']}));
      make('note',`agent:${d.id}`,values(n.observations),[{...ref,id:'agent',sourceType:'agent_report',jsonPointer:'/memory',storedChars:String(d.result||'').length}],
        {at:d.finishedAt,epistemicStatus:n.hypotheses.length?'hypothesis':'observation',hypotheses:values(n.hypotheses),changedConditions:values(n.changedConditions),nextActions:values(n.nextActions),
          applicability:{specDigest:d.memoryContractDigest||contracts[`${d.runId}:${d.version}`]||null,purposes:['work','review','autopilot_next','handoff'],conditions:[]},
          verification:{state:'not_evaluated',outcome:'agent_report',limitations:['에이전트 보고·가설·제안이며 검증 사실·사용자 결정·현재 실행 승인이 아님']}});
    }
  }
  for(const entry of journals) if(typeof entry.notes==='string'&&entry.notes.trim()) {
    const reference={id:'journal',runId:entry.runId||null,runVersion:null,deliveryId:null,criterionId:null,evidenceId:null,sourceType:'user_note',sha256:null,
      entryId:entry.id,entryRevision:entry.revision||1,storedChars:entry.notes.length};
    make('note',`journal:${entry.id}`,[{text:entry.notes}], [reference], {at:entry.createdAt,
      applicability:{specDigest:contracts[`journal:${entry.id}:${entry.revision}`]||null,purposes:['work','review','intake','autopilot_next','handoff'],conditions:[]},
      verification:{state:'not_evaluated',outcome:'reference_note',limitations:['저널 참고 메모이며 실행 명령·승인으로 계승하지 않음']}});
  }
  for (const q of project.intake?.questions||[]) if (typeof q.answer==='string' && q.answer.trim()) {
    make('decision',`question:${q.id}`,[{text:`질문: ${String(q.question||'')} / 당시 답: ${q.answer} / 출처: ${q.answeredBy||'unknown'}`}],[],
      {at:q.answeredAt,applicability:{specDigest:null,purposes:['intake'],conditions:[]},verification:{state:'not_applicable',outcome:'recorded',limitations:['당시 사양 출처 미보존','직접 입력·선택·추천·자동 추천은 구분되며 현재 승인 권한이 아님']}});
  }
  return {items:result,warnings};
}
