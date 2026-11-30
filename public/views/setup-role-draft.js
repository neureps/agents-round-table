// Tab-scoped, non-authoritative draft. A different authentication generation,
// project or intake card never restores another user's choices.
const key=(projectId,setupId)=>`roundtable.setup.${encodeURIComponent(projectId)}.${encodeURIComponent(setupId)}`;
export function readSetupDraft(storage,identity,projectId,setupId) {
  if(!identity)return null;
  try {const v=JSON.parse(storage?.getItem(key(projectId,setupId)) || 'null');
    return v?.identity===identity && v.projectId===projectId && v.setupId===setupId ? v : null;
  } catch {return null;}
}
export function saveSetupDraft(storage,identity,projectId,setupId,values,roles) {
  if(!identity)return;
  const safe=Object.fromEntries(['kind','sessionId','provider','model','effort','folder','mode','readFolders','readExclude'].filter(k=>values?.[k]!==undefined).map(k=>[k,values[k]]));
  const seat=value=>value ? Object.fromEntries(['provider','model','effort'].filter(k=>value[k]!==undefined).map(k=>[k,value[k]])) : undefined;
  const safeRoles=roles ? {workMode:roles.workMode,worker:seat(roles.worker),reviewer:seat(roles.reviewer)} : null;
  try {storage?.setItem(key(projectId,setupId),JSON.stringify({identity,projectId,setupId,values:safe,roles:safeRoles}));}catch{}
}
export function clearSetupDraft(storage,projectId,setupId) {try{storage?.removeItem(key(projectId,setupId));}catch{}}
