import { m } from '../../../public/i18n/index.js';
import { projectText } from '../../core/reply-language.js';
import { hash, Fault } from '../../core/util.js';
import { prepareMemoryDelivery } from '../../memory/context.js';
import { recoverLegacyCheckpoint } from './checkpoint.js';
import { active } from '../states.js';
import { isMailbox } from '../../agents/providers/index.js';

const MAX_BYTES=32768;
// 인계 때문에 보내지 못한 이유의 코드(dispatch·mailbox·화면이 이것만 본다, 문장 글자로 가리지 않는다).
function held(condition,msg,handoffCode) {
  if(!condition) throw Object.assign(new Fault(msg,409),{handoffCode});
}
const digest=value=>hash(JSON.stringify(value));
const projectBasis=project=>({id:project.id,revision:project.intake?.revision??null,spec:project.intake?.spec??null,
  sources:project.intake?.sources??null,questions:project.intake?.questions??[]});
const historicalRefs=(store,run)=>store.all('runs').filter(r=>r.projectId===run.projectId&&r.id!==run.id&&r.status!=='completed')
  .map(r=>({runId:r.id,version:r.version,status:r.status,ref:`/api/projects/${encodeURIComponent(run.projectId)}/journal/run:${encodeURIComponent(r.id)}?history=1`}))
  .sort((a,b)=>a.runId.localeCompare(b.runId));
const journals=(store,run)=>store.all('journal').filter(j=>j.projectId===run.projectId&&j.id!==`run:${run.id}`&&!j.archived)
  .map(j=>({id:j.id,revision:j.revision??0,status:j.status??null,notesHash:hash(String(j.notes||'')),notes:String(j.notes||''),
    ref:`/api/projects/${encodeURIComponent(run.projectId)}/journal/${encodeURIComponent(j.id)}?history=1`}))
  .sort((a,b)=>a.id.localeCompare(b.id));
const journalBasis=rows=>rows.map(({id,revision,status,notesHash})=>({id,revision,status,notesHash}));
function sources(engine,run,{generatingRunId=null,readOnly=false}={}) {
  const store=engine.store;
  const prior=store.all('runs').filter(r=>r.projectId===run.projectId&&r.id!==run.id&&r.status==='completed')
    .sort((a,b)=>(a.createdAt||0)-(b.createdAt||0)||a.id.localeCompare(b.id));
  return prior.map(r=>{
    let checkpoint=store.get('meta',`goal-checkpoint:${r.id}:${r.version}`);
    if(!checkpoint&&!readOnly) { try { checkpoint=recoverLegacyCheckpoint(engine,r); } catch(error) { error.handoffCode??='HANDOFF_CHECKPOINT_MISSING';throw error; } }
    held(checkpoint && checkpoint.digest===digest(checkpoint.snapshot),m('srvgoals.handoff.noRecord'),'HANDOFF_CHECKPOINT_MISSING');
    const pending=store.get('meta',`goal-handoff-pending:${r.id}:${r.version}`);
    if(pending && !generatingRunId) {
      const doc=pending.docId&&store.get('meta',pending.docId);
      held(pending.status==='done'&&doc&&doc.bodyHash===pending.bodyHash&&hash(doc.body)===pending.bodyHash,
        m('srvgoals.handoff.noDocument'),'HANDOFF_DOCUMENT_MISSING');
    }
    return checkpoint;
  });
}
// 완료한 목표에서 리뷰·총괄이 남긴 미해결 항목(회신의 resultPacket.unresolved, 그 종류의 마지막 회신): 원문 그대로 다음 목표에 전한다.
// 보관분(checkpoint)에는 회신 요약이 없어 전달 기록에서 읽는다(보관분이 가리키는 회신 본문과 같은 것만).
function openItemsOf(store,checkpoint) {
  const items={},source=[];
  const rows=checkpoint.snapshot.deliveries.map(d=>{const live=store.get('deliveries',d.id),said=live?.resultPacket?.source?.bodyHash;
    return {...d,resultPacket:!d.resultSource||said===d.resultSource.bodyHash?live?.resultPacket:null};});
  for(const kind of ['review','decision']) {
    const row=rows.filter(d=>d.kind===kind&&d.resultPacket?.claim?.unresolved?.length)
      .sort((a,b)=>(a.createdAt||0)-(b.createdAt||0)||a.id.localeCompare(b.id)).at(-1);
    if(row) {items[kind]=row.resultPacket.claim.unresolved;source.push(`/api/deliveries/${row.id}`);}
  }
  return source.length?{items,source}:null;
}
// 목표 목록을 상한에 맞게 줄인 뒤 남은 자리에 최근 목표부터 원문을 넣는다. 자리가 모자라면 몇 건이 어디 있는지만 적는다(조용히 빠뜨리지 않는다).
function attachOpenItems(store,summary,checkpoints,say) {
  const found=new Map(checkpoints.map(c=>[c.runId,openItemsOf(store,c)]).filter(([,v])=>v));
  const listed=(summary.previousGoals||[]).filter(g=>found.has(g.runId));
  if(!listed.length) return summary;
  const next={...summary,openItemsNote:say('openItems는 그 목표의 리뷰(review)·총괄(decision)이 남긴 미해결 항목 원문이다(미검증, 뒤의 목표에서 이미 처리했을 수 있다). omitted는 자리가 모자라 원문을 넣지 못한 건수이고 source가 원문의 위치다. 그 원문이 필요하면 보고에 어느 목표의 것인지 적는다.',
    'openItems holds, verbatim, the unresolved items the Reviewer (review) and the Coordinator (decision) left for that goal (unverified; a later goal may already have handled them). omitted is the number of items whose text did not fit, and source is where the text is. If you need it, say in your report which goal it is for.'),previousGoals:[...summary.previousGoals]};
  const size=()=>Buffer.byteLength(JSON.stringify(next),'utf8');
  for(const goal of [...listed].reverse()) {
    const index=next.previousGoals.indexOf(goal),{items,source}=found.get(goal.runId);
    next.previousGoals[index]={...goal,openItems:items};
    if(size()<=MAX_BYTES) continue;
    next.previousGoals[index]={...goal,openItems:{omitted:Object.values(items).flat().length,source}};
    if(size()>MAX_BYTES) next.previousGoals[index]=goal;
  }
  return size()<=MAX_BYTES?next:summary;
}
export function prepareHandoff(engine,run,session,delivery,{force=false,repair=false,generatingRunId=null,inspect=false,candidateSummary=null}={}) {
  if(!run.projectId) return null;
  const project=engine.store.get('projects',run.projectId);held(project,m('srvgoals.handoff.noSpec'),'HANDOFF_DOCUMENT_MISSING');
  const say=(korean,english)=>projectText(project,korean,english);      // 에이전트가 읽는 설명 글. 영어 프로젝트만 영어(원본 해시는 그 글로 계산한다)
  const checkpoints=sources(engine,run,{generatingRunId}),basis=projectBasis(project);
  const history=checkpoints.map(c=>({runId:c.runId,version:c.version,digest:c.digest,checkpointId:c.id,
    checkpointRef:`/api/projects/${run.projectId}/checkpoints/${c.runId}/${c.version}`,goal:String(c.snapshot.run.goal||'').slice(0,500),
    journalRef:`/api/projects/${run.projectId}/journal/run:${c.runId}?history=1`,criteria:(c.snapshot.run.criteria||[]).map(v=>{
      const e=v.evidence?.at(-1);return {id:v.id,label:String(v.label||''),status:v.status,
        ref:`/api/projects/${run.projectId}/checkpoints/${c.runId}/${c.version}`,
        latest:e?{id:e.id,version:e.version,source:e.source,passed:e.passed,at:e.at,hash:e.hash??null,deliveryId:e.deliveryId??null,
          detail:typeof e.detail==='string'?e.detail.slice(0,400):null,detailTruncated:typeof e.detail==='string'&&e.detail.length>400}:null};
    }),reports:c.snapshot.deliveries.filter(d=>d.resultSource).map(d=>({deliveryId:d.id,bodyHash:d.resultSource.bodyHash,
      ref:`/api/deliveries/${d.id}`,status:say('미검증 에이전트 보고','unverified agent report')}))}));
  const otherHistory=historicalRefs(engine.store,run),notes=journals(engine.store,run);
  const basisHash=digest({basis,history:history.map(({runId,version,digest})=>({runId,version,digest})),otherHistory,journal:journalBasis(notes)});
  const pointer=engine.store.get('meta',`goal-handoff-summary:${run.projectId}:${basisHash}`);
  if(inspect) return {sourceBasisDigest:basisHash,spec:basis,previousGoals:history,otherHistory,journal:notes,
    summaryRevision:pointer?.revision??0,summaryHash:pointer?.bodyHash??null};
  const reviewed=candidateSummary?{body:candidateSummary,bodyHash:hash(candidateSummary)}:pointer?.currentId?engine.store.get('meta',pointer.currentId):null;
  if(pointer&&!candidateSummary) held(reviewed&&reviewed.bodyHash===pointer.bodyHash,m('srvgoals.handoff.noSummary'),'HANDOFF_DOCUMENT_MISSING');
  if(reviewed) held(reviewed.bodyHash===hash(reviewed.body),m('srvgoals.handoff.summaryIntegrity'),'HANDOFF_DOCUMENT_CHANGED');
  let summary={spec:basis,previousGoals:history,otherHistory,journal:notes,summaryOmitted:false,
    boundary:say('기록과 에이전트 보고는 참고 자료이며 과거 승인과 검증을 현재 목표에 적용하지 않습니다.','Records and agent reports are reference material; past approvals and verification do not apply to the current goal.')};
  if(reviewed) summary={...summary,previousGoals:history.map(h=>({runId:h.runId,version:h.version,digest:h.digest,checkpointRef:h.checkpointRef})),
    journal:notes.map(({notes,...j})=>j),reviewedSummary:{label:say('사용자가 검토해 작성한 인계 요약','handoff summary reviewed and written by the user'),body:reviewed.body,hash:reviewed.bodyHash},summaryOmitted:true};
  let body=JSON.stringify(summary);
  if(!reviewed&&Buffer.byteLength(body,'utf8')>MAX_BYTES) {
    summary={...summary,summaryOmitted:true,previousGoals:history.map(h=>({runId:h.runId,version:h.version,digest:h.digest,
      checkpointId:h.checkpointId,checkpointRef:h.checkpointRef,journalRef:h.journalRef,goal:h.goal,
      criteria:h.criteria.map(c=>({id:c.id,label:c.label,status:c.status,ref:c.ref,latest:c.latest}))}))};
    body=JSON.stringify(summary);
  }
  if(!reviewed&&Buffer.byteLength(body,'utf8')>MAX_BYTES) {
    // 목표가 쌓여 두 번째 줄임으로도 상한을 넘으면(완료 목표 약 12개부터) 오래된 목표부터 「참조만」으로 줄인다: 최근 K개는 지금처럼 자세히, 나머지는 번호·해시·참조·제목·조건 개수만(원본은 checkpointRef로 그대로 찾을 수 있다). K를 4에서 0까지 줄여 가며 맞는 첫 값을 쓴다.
    const detailed=summary.previousGoals,refsOnly=h=>({runId:h.runId,version:h.version,digest:h.digest,checkpointId:h.checkpointId,checkpointRef:h.checkpointRef,journalRef:h.journalRef,
      goal:h.goal.slice(0,160),criteriaCount:h.criteria.length,criteriaPassed:h.criteria.filter(c=>c.status==='passed').length});
    for(const keep of [4,3,2,1,0]) {
      const cut=Math.max(0,detailed.length-keep);
      summary={...summary,previousGoals:detailed.map((g,i)=>i<cut?refsOnly(history[i]):g),
        compaction:{olderGoalsRefsOnly:cut,recentGoalsDetailed:detailed.length-cut,reason:say('목표가 많아 오래된 목표는 참조만 남겼습니다. 자세한 기록은 checkpointRef·journalRef로 찾습니다.','There are many goals, so older ones are kept as references only. Find the full records through checkpointRef and journalRef.')}};
      body=JSON.stringify(summary);
      if(Buffer.byteLength(body,'utf8')<=MAX_BYTES) break;
    }
  }
  if(!reviewed&&Buffer.byteLength(body,'utf8')>MAX_BYTES) {
    // 그래도 상한을 넘으면(목표 수십 개 + 이력 기록) 사람이 요약을 쓰게 하며 멈추지 않고, 앱이 결정적으로 더 줄인다(방해금지 밤샘에서 막힘이 되지 않게).
    // 단계 1: 목표마다 번호·버전·제목(100자)·조건 통과 수만 남기고, 참조 주소는 한 번만 형식으로 적는다. 완료 목표의 실행 기록(run:…)은 형식으로 찾을 수 있어 목록에서 뺀다.
    // 단계 2: 가장 최근 12개만 단계 1 모양으로 두고 나머지는 번호만 적는다. 줄인 곳과 이유는 compaction에 남기고, 원본은 참조 형식으로 그대로 찾는다.
    const refs={checkpoint:`/api/projects/${run.projectId}/checkpoints/<runId>/<version>`,journal:`/api/projects/${run.projectId}/journal/run:<runId>?history=1`,delivery:'/api/deliveries/<deliveryId>'};
    const compact=h=>({runId:h.runId,version:h.version,goal:h.goal.slice(0,100),criteria:`${h.criteria.filter(c=>c.status==='passed').length}/${h.criteria.length}`});
    const doneRuns=new Set(history.map(h=>`run:${h.runId}`));
    const other=notes.filter(j=>!doneRuns.has(j.id)).map(({notes:text,...j})=>({id:j.id,revision:j.revision,status:j.status,ref:j.ref,...(text?{notes:text.slice(0,400),notesTruncated:text.length>400}:{})}));
    const base={spec:basis,summaryOmitted:true,boundary:summary.boundary,refs,otherHistory:otherHistory.map(o=>({runId:o.runId,version:o.version,status:o.status})),journal:other};
    for(const recent of [history.length,12,6,3,0]) {
      const cut=Math.max(0,history.length-recent);
      summary={...base,previousGoals:history.slice(cut).map(compact),
        ...(cut?{olderGoalIds:history.slice(0,cut).map(h=>`${h.runId}@${h.version}`)}:{}),
        compaction:{level:recent===history.length?'compact':'compact+older-ids',olderGoalsIdsOnly:cut,recentGoalsCompact:history.length-cut,reason:say('목표가 많아 앱이 인계를 줄였습니다. 자세한 기록은 refs의 주소 형식(<runId>·<version>)으로 찾습니다.','There are many goals, so the app shortened the handoff. Find the full records with the address forms in refs (<runId>, <version>).')}};
      body=JSON.stringify(summary);
      if(Buffer.byteLength(body,'utf8')<=MAX_BYTES) break;
    }
  }
  if(!reviewed&&Buffer.byteLength(body,'utf8')>MAX_BYTES) {      // 마지막 단계: 이력·기록 목록도 개수만 남긴다(사양 자체가 상한을 넘지 않는 한 항상 맞는다)
    summary={...summary,previousGoals:[],olderGoalIds:history.length>400?say(`${history.length}개(번호 생략)`,`${history.length} (ids left out)`):history.map(h=>`${h.runId}@${h.version}`),otherHistory:{count:otherHistory.length},journal:{count:notes.length},
      compaction:{level:'counts-only',reason:say('목표와 기록이 매우 많아 앱이 번호와 개수만 남겼습니다. 기록은 refs의 주소 형식으로 찾습니다.','There are very many goals and records, so the app kept only ids and counts. Find records with the address forms in refs.')}};
    body=JSON.stringify(summary);
  }
  if(!reviewed&&Buffer.byteLength(body,'utf8')<=MAX_BYTES) {summary=attachOpenItems(engine.store,summary,checkpoints,say);body=JSON.stringify(summary);}
  if(Buffer.byteLength(body,'utf8')>MAX_BYTES&&!generatingRunId) {
    const error=new Fault(m('srvgoals.handoff.tooLarge'),409);
    Object.assign(error,{handoffCode:'HANDOFF_TOO_LARGE',sourceBasisDigest:basisHash});throw error;
  }
  if(candidateSummary) return {sourceBasisDigest:basisHash,bodyHash:hash(body),bytes:Buffer.byteLength(body,'utf8')};
  const bodyHash=hash(body),firstId=`goal-handoff:${run.projectId}:${basisHash}${reviewed?`:${reviewed.bodyHash}`:''}`;
  let docId=firstId,existing=engine.store.get('meta',docId);
  // 저장한 그대로인 문서인데 지금 만든 글과 다르면 원본 자료(basisHash)는 같고 앱의 틀(문장·언어)이 바뀐 것이다: 옛 문서는 두고(그 문서를 받은 전달이 가리킨다)
  // 새 글을 새 문서로 적는다(결함 130). 저장 뒤에 바뀐 문서(본문과 저장 해시가 어긋남)는 지금처럼 멈춘다.
  if(existing&&existing.bodyHash!==bodyHash&&existing.bodyHash===hash(existing.body)) { docId=`${firstId}:${bodyHash.slice(0,16)}`;existing=engine.store.get('meta',docId); }
  if(existing&&!repair) held(existing.bodyHash===hash(existing.body)&&existing.bodyHash===bodyHash,m('srvgoals.handoff.documentHash'),'HANDOFF_DOCUMENT_CHANGED');
  else if(repair) {
    const refs=[...engine.store.all('deliveries').map(d=>d.handoffManifest),...engine.store.all('meta').filter(m=>m.kind==='goal-handoff-pending')]
      .filter(m=>m?.docId===docId);
    held(refs.length&&refs.every(m=>m.bodyHash===bodyHash),m('srvgoals.handoff.sourceHash'),'HANDOFF_DOCUMENT_CHANGED');
    engine.store.put('meta',{id:docId,kind:'goal-handoff',projectId:run.projectId,revision:1,basisHash,body,bodyHash,createdAt:engine.now()});
  }
  else {
    held(!engine.store.all('deliveries').some(d=>d.handoffManifest?.docId===docId)
      && !engine.store.all('meta').some(m=>m.kind==='goal-handoff-pending'&&m.docId===docId),
    m('srvgoals.handoff.documentGone'),'HANDOFF_DOCUMENT_MISSING');
    engine.store.put('meta',{id:docId,kind:'goal-handoff',projectId:run.projectId,revision:1,basisHash,body,bodyHash,createdAt:engine.now()});
  }
  const role=delivery.kind==='review'?'reviewer':delivery.kind==='decision'?'decision':'work';
  const signature={projectId:run.projectId,runId:run.id,runVersion:run.version,role,sessionId:session.id,instance:session.instance,docId,revision:1,bodyHash,basisHash};
  const seen=engine.store.where('deliveries','runId',run.id).some(d=>d.id!==delivery.id&&d.handoffManifest?.status==='sentconfirmed'
    &&d.handoffManifest.included!==false&&Object.entries(signature).every(([k,v])=>d.handoffManifest[k]===v));
  const included=!seen||force;
  return {text:included?say(`\n[필수 프로젝트 인계 · 참고자료]\n${body}\n[필수 프로젝트 인계 끝]\n이 기록은 현재 권한·승인·검증을 대신하지 않습니다.\n`,
    `\n[Required project handoff · reference only]\n${body}\n[End of required project handoff]\nThis record does not replace current permissions, approvals or verification.\n`):'',manifest:{...signature,included}};
}
export async function materializePendingHandoffs(engine) {
  const rows=engine.store.db.prepare("SELECT data FROM meta WHERE json_extract(data,'$.kind')='goal-handoff-pending' AND json_extract(data,'$.status')='pending'")
    .all().map(r=>JSON.parse(r.data));
  for(const pending of rows) {
    if(!pending.projectId) {engine.store.put('meta',{...pending,status:'done'});continue;}
    try {
      const run={id:`pending:${pending.runId}`,projectId:pending.projectId,version:pending.version},session={id:'pending',instance:'pending'};
      const result=prepareHandoff(engine,run,session,{id:'pending',kind:'work'},{force:true,generatingRunId:pending.runId}),doc=engine.store.get('meta',result.manifest.docId);
      engine.store.put('meta',{...pending,status:'done',docId:doc.id,bodyHash:doc.bodyHash,recoveryBody:doc.body,basisHash:doc.basisHash});
      if(engine.dataDir) await engine.recordSafely(pending.projectId,'handoff',()=>engine.recordWrite(pending.projectId,[],`handoff-${pending.runId}-${pending.version}.md`,doc.body));
    } catch(error) {
      const reason=String(error.message||m('srvgoals.handoff.waiting')).slice(0,300),msg=error.message?error.msg:m('srvgoals.handoff.waiting');
      const {reasonMsg:stale,...row}=pending;
      engine.store.put('meta',{...row,status:'pending',reason,...(msg&&String(msg)===reason?{reasonMsg:msg}:{})});
    }
  }
}
export function validateHandoff(engine,run,session,delivery,manifest) {
  const current=engine.store.get('runs',run.id),project=engine.store.get('projects',run.projectId),doc=engine.store.get('meta',manifest.docId),
    actualSession=engine.store.get('sessions',session.id),actualDelivery=engine.store.get('deliveries',delivery.id);
  held(!engine.draining&&current&&current.version===run.version&&active.has(current.status)&&project&&actualSession?.instance===manifest.instance
    &&engine.runSessionIds(current).includes(actualSession.id)&&actualDelivery?.instance===manifest.instance
    &&actualDelivery.runId===current.id&&actualDelivery.version===current.version
    &&(isMailbox(actualSession)?actualDelivery.status==='running':actualDelivery.status==='claimed'),
  m('srvgoals.handoff.targetChanged'),'HANDOFF_SOURCE_CHANGED');
  held(doc&&doc.bodyHash===manifest.bodyHash&&hash(doc.body)===manifest.bodyHash,m('srvgoals.handoff.documentCheck'),'HANDOFF_DOCUMENT_CHANGED');
  const history=sources(engine,current,{readOnly:true}).map(c=>({runId:c.runId,version:c.version,digest:c.digest})),otherHistory=historicalRefs(engine.store,current);
  held(digest({basis:projectBasis(project),history,otherHistory,journal:journalBasis(journals(engine.store,current))})===manifest.basisHash,
    m('srvgoals.handoff.basisChanged'),'HANDOFF_SOURCE_CHANGED');
  held(hash(delivery.body)===manifest.finalSentHash,m('srvgoals.handoff.bodyMismatch'),'HANDOFF_DOCUMENT_CHANGED');
}
export function composeHandoffDelivery(engine,run,session,delivery,{force=false}={}) {
  const mandatory=prepareHandoff(engine,run,session,delivery,{force}),originalBase=delivery.memoryBaseBody??delivery.body;
  const base=originalBase+(mandatory?.text||'');
  const normal=['work','nudge','review','decision'].includes(delivery.kind);
  const sent=normal?prepareMemoryDelivery(engine.memory,delivery,{projectId:run.projectId,runId:run.id,runVersion:run.version,
    purpose:delivery.kind==='review'?'review':'work',profile:delivery.kind==='nudge'?'work':delivery.kind,baseBody:base}):{...delivery,body:base};
  delivery.memoryBaseBody=originalBase;delivery.sentBody=sent.body;
  if(mandatory) {
    delivery.handoffManifest={...mandatory.manifest,deliveryId:delivery.id,finalSentHash:hash(sent.body),status:'prepared'};
    validateHandoff(engine,run,session,sent,delivery.handoffManifest);
  } else delete delivery.handoffManifest;
  return {sent,measurementParts:{base,memory:sent.body.slice(base.length)}};
}
