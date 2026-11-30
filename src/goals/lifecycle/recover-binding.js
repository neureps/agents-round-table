// Credential rotation and verified ownership rotation are committed together.
import { isAppInterface, isManagedTransport } from '../../agents/providers/index.js';
const snapshot=s=>({provider:s.provider,cwd:s.cwd,mode:s.mode,model:s.model??null,effort:s.effort??null,role:s.role,
  interface:s.interface,connection:s.connection??null,transport:s.transport,createdFor:s.createdFor??null,
  createdForRunId:s.createdForRunId??null,ownership:s.ownership??null});
export function recoverOwnedBinding(store,original,recovered,recoveryId) {
  let preparing=false;
  for(const row of store.all('meta')) {
    if(row.kind==='goal-start') {
      let changed=false;const roles={...row.roles};
      for(const [key,slot] of Object.entries(roles)) if(slot.status==='ready'&&slot.binding?.sessionId===original.id
        &&slot.binding.instance===original.instance&&JSON.stringify(slot.bindingSnapshot)===JSON.stringify(snapshot(original))
        &&(slot.ownership!=='exclusive'||original.createdForRunId===row.runId&&original.ownership==='exclusive')) {
        roles[key]={...slot,binding:{...slot.binding,instance:recovered.instance},
          instanceHistory:[...(slot.instanceHistory||[]),{from:original.instance,to:recovered.instance,recoveryId}]};
        changed=true;if(row.status==='preparing'&&slot.ownership==='exclusive') preparing=true;
      }
      if(changed) store.put('meta',{...row,roles});
    } else if(row.kind==='goal-role-owned'&&row.sessionId===original.id&&(row.currentInstance??row.instance)===original.instance
      &&original.createdForRunId===row.runId&&original.ownership==='exclusive'&&JSON.stringify(row.bindingSnapshot)===JSON.stringify(snapshot(original))) {
      store.put('meta',{...row,currentInstance:recovered.instance,instanceHistory:[...(row.instanceHistory||[]),{from:original.instance,to:recovered.instance,recoveryId}]});
    }
  }
  const test=original.connectionTest;
  if(preparing&&original.state==='prepared'&&!isAppInterface(original)&&isManagedTransport(original)&&!original.nativeId
    &&!test?.modelCalls&&!test?.responses?.length&&!test?.passes?.length&&!['running','uncertain'].includes(test?.status)
    &&!store.where('deliveries','sessionId',original.id).length) recovered.state='prepared';
  return recovered;
}
