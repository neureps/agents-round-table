import { canonical, bytes } from './protocol.js';

const profiles = new Set(['work','review','decision']);
const changed = item => item.kind==='note' && (item.changedConditions?.length || item.nextActions?.length);
const failed = item => item.kind==='evidence' && item.verification?.state==='failed';
const evidence = item => item.kind==='evidence';
// Lower numbers are supplied first; no category turns a report into a verified fact.
export function memoryRank(item, profile) {
  if(profile==='work') return failed(item)||changed(item)?0:['decision','context'].includes(item.kind)?1:2;
  if(profile==='review') return evidence(item)?0:item.kind==='decision'||(item.kind==='note'&&item.changedConditions?.length)?1:2;
  if(profile==='decision') return item.kind==='decision'?0:evidence(item)?1:changed(item)?2:3;
  return 0;
}
const fallback = (a,b) => (a.lifetime==='working'?0:1)-(b.lifetime==='working'?0:1)||b.updatedAt.localeCompare(a.updatedAt)||a.id.localeCompare(b.id);
const fields=['facts','hypotheses','changedConditions','nextActions','verification','contentIntegrity'];
function duplicateKey(item, order) {
  if(item.kind!=='evidence'||!Array.isArray(item.sourceRefs)||item.sourceRefs.length!==1) return null;
  const ref=item.sourceRefs[0], integrity=item.contentIntegrity;
  if(!ref || !['file','command','numeric'].includes(ref.sourceType) || !Number.isSafeInteger(ref.evidenceId) || ref.evidenceId<=0
    || !order.has(item.id) || !integrity || ['omitted','truncated','sourceUnavailable'].some(k=>integrity[k]!==false)
    || fields.some(k=>!Object.hasOwn(item,k)) || ['runId','runVersion','criterionId','sourceType','sha256'].some(k=>!Object.hasOwn(ref,k))) return null;
  if(typeof ref.id!=='string'||!ref.id || ['facts','hypotheses','changedConditions','nextActions'].some(k=>!Array.isArray(item[k])
    ||item[k].some(v=>!v||!Array.isArray(v.sourceRefs)||v.sourceRefs.length!==1||v.sourceRefs[0]!==ref.id))) return null;
  try { return canonical({runId:ref.runId,runVersion:ref.runVersion,criterionId:ref.criterionId,source:ref.sourceType,hash:ref.sha256,
    ...Object.fromEntries(fields.map(k=>[k,item[k]]))}); } catch { return null; }
}

// order is a map of item IDs to verified original positive evidence sequence IDs.
export function selectLocalMemory(items,{profile=null,order=new Map(),limit,show}) {
  const active=profiles.has(profile), sorted=[...items].sort((a,b)=>(active?memoryRank(a,profile)-memoryRank(b,profile):0)
    ||(active&&['review','decision'].includes(profile)&&evidence(a)&&evidence(b)?Number(failed(b))-Number(failed(a)):0)||fallback(a,b));
  const positionsById=new Map(sorted.map((item,index)=>[item.id,index]));
  const keys=new Map(), groups=new Map();
  if(active) for(const item of sorted) {
    const key=duplicateKey(item,order); if(key===null) continue;
    keys.set(item.id,key); if(!groups.has(key)) groups.set(key,[]); groups.get(key).push(item);
  }
  // Reorder only equal records within their existing slots; other fallback order stays intact.
  for(const group of groups.values()) {
    if(group.length<2 || new Set(group.map(i=>order.get(i.id))).size!==group.length) { for(const i of group) keys.delete(i.id); continue; }
    const positions=group.map(i=>positionsById.get(i.id)).sort((a,b)=>a-b);
    group.sort((a,b)=>order.get(b.id)-order.get(a.id));positions.forEach((p,i)=>{sorted[p]=group[i];});
  }
  const selected=[], seen=new Set(), disabled=new Set(); let used=0, duplicateEvidenceCount=0, budgetOmittedCount=0;
  for(const item of sorted) {
    const key=keys.get(item.id); if(key && !disabled.has(key) && seen.has(key)) { duplicateEvidenceCount++;continue; }
    const shown=show(item), size=bytes(shown);
    if(used+size>limit) { budgetOmittedCount++;if(key&&!seen.has(key)) disabled.add(key);continue; }
    selected.push({item,shown});used+=size;if(key&&!disabled.has(key)) seen.add(key);
  }
  return {selected,candidateCount:items.length,duplicateEvidenceCount,budgetOmittedCount};
}
