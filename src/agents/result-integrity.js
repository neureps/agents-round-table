import { hash } from '../core/util.js';
import { boundReply } from './providers/binding.js';

// Proof concerns preservation of this RT result, not semantic completeness.
const cleanTerminal=turn=>Boolean(turn&&turn.status==='completed'&&!turn.error&&!turn.incompleteDetails&&!turn.incomplete_details
  &&!turn.outputLimit&&!turn.parseError&&!turn.cancelled&&(!turn.itemsView||turn.itemsView==='full')
  &&!['stopReason','stop_reason','finishReason','finish_reason'].some(k=>typeof turn[k]==='string'&&/limit|length|incomplete|cancel|error/i.test(turn[k])));
export function managedResultIntegrity({session,delivery,turn,result,chosen,terminalObserved=null}) {
  if(session?.provider!=='codex'||session?.interface!=='app'||session?.transport!=='managed'||session?.connection!=='app-server'
    ||!cleanTerminal(turn)||!cleanTerminal(terminalObserved)||terminalObserved.id!==turn.id
    ||typeof turn.id!=='string'||!turn.id||typeof delivery?.id!=='string'||!delivery.id
    ||typeof result!=='string'||!result.trim()||result.length>=48000)return null;
  const finals=(turn.items||[]).filter(item=>item.type==='agentMessage'&&item.phase==='final_answer');
  const observedFinals=(terminalObserved.items||[]).filter(item=>item.type==='agentMessage'&&item.phase==='final_answer');
  if(finals.length!==1||finals[0]!==chosen||chosen.status==='incomplete'||chosen.truncated===true
    ||observedFinals.length!==1||observedFinals[0].status==='incomplete'||observedFinals[0].truncated===true
    ||boundReply(observedFinals[0].text,delivery)!==result||boundReply(chosen?.text,delivery)!==result)return null;
  return {schemaVersion:1,provider:'codex',transport:'managed-app-server',deliveryId:delivery.id,turnId:turn.id,
    terminal:'turn/completed',bodyHash:hash(result),utf8Bytes:Buffer.byteLength(result,'utf8'),charLength:result.length};
}

export function validResultIntegrity(delivery) {
  const p=delivery?.resultIntegrity,body=delivery?.result;
  return Boolean(delivery?.status==='succeeded'&&p&&p.schemaVersion===1&&p.provider==='codex'&&p.transport==='managed-app-server'
    &&p.deliveryId===delivery.id&&p.turnId===delivery.remoteTurnId&&p.terminal==='turn/completed'
    &&typeof body==='string'&&body.trim()&&body.length<48000&&p.bodyHash===hash(body)
    &&p.charLength===body.length&&p.utf8Bytes===Buffer.byteLength(body,'utf8'));
}
