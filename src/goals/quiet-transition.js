import {quietEnabled} from './quiet-v2.js';
import {isExternalApp} from '../agents/providers/index.js';
// A turn sent to an external app before quiet mode cannot be un-sent. Keep
// reporting transition while it is live or its termination remains uncertain.
export function quietTransition(project,{runs=[],deliveries=[],sessions=[]}={}) {
 if(!quietEnabled(project))return false;
 const ids=new Set(runs.filter(r=>r.projectId===project.id).map(r=>r.id)),bySession=new Map(sessions.map(s=>[s.id,s]));
 return deliveries.some(d=>{
  if(!(d.projectId===project.id || ids.has(d.runId)) || !['claimed','running','uncertain'].includes(d.status))return false;
  if(Number.isFinite(d.createdAt) && Number.isFinite(project.quietMode.startedAt) && d.createdAt>project.quietMode.startedAt)return false;
  const s=bySession.get(d.sessionId);return !s || isExternalApp(s);
 });
}
