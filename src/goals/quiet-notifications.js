import {quietEnabled} from './quiet-v2.js';
// Quiet projects keep the underlying records and their decision items, but emit no push or badge (notify=false).
// 방해금지 v2: 항목은 결정함에 그대로 보이고 알림만 끈다.
// Session-only incidents belong to a quiet project only when every known owner is quiet;
// ambiguous/shared sessions and device-wide incidents remain visible.
function quietItemMatcher({projects=[],runs=[],sessions=[]}={}) {
 const byProject=new Map(projects.map(p=>[p.id,p])),byRun=new Map(runs.map(r=>[r.id,r])),owners=new Map();
 const add=(sessionId,projectId)=>{if(!sessionId || !byProject.has(projectId))return;const ids=owners.get(sessionId)||new Set();ids.add(projectId);owners.set(sessionId,ids);};
 for(const run of runs) for(const id of [run.sessionId,run.coordinatorId,run.workerId,run.reviewerId])add(id,run.projectId);
 for(const p of projects){for(const id of [p.roles?.leadSessionId,p.roles?.workerSessionId,p.roles?.agentSessionId,p.roles?.reviewerSessionId,p.intake?.lead?.sessionId])add(id,p.id);}
 for(const s of sessions)add(s.id,s.createdFor);
 return item=>{
  const projectId=item.projectId || byRun.get(item.runId)?.projectId;
  if(projectId)return quietEnabled(byProject.get(projectId));
  const ids=owners.get(item.sessionId);return Boolean(ids?.size && [...ids].every(id=>quietEnabled(byProject.get(id))));
 };
}
export function applyQuietNotificationPolicy(items, context={}) {
 const isQuiet=quietItemMatcher(context);
 for(const item of items) if(isQuiet(item)){item.notify=false;}
 return items;
}
