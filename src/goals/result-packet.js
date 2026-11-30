import { jsonReply, hash } from '../core/util.js';
import { maskSecrets } from '../core/diagnostics.js';
const fields=['decisions','changes','verification','unresolved','references'];
// A packet is an untrusted model claim; it never enters evaluation or approval.
export function resultPacket(body,{deliveryId,sessionId,runId,version}={}) {
  if(typeof body!=='string'||body.length>48000)return null;
  const packet=jsonReply(body)?.resultPacket;
  if(!packet||typeof packet!=='object'||Array.isArray(packet)||Object.keys(packet).some(k=>!fields.includes(k)))return null;
  if(Buffer.byteLength(JSON.stringify(packet),'utf8')>8192)return null;
  const claim={};
  for(const key of fields){
    if(packet[key]===undefined)continue;
    if(!Array.isArray(packet[key])||packet[key].length>8||packet[key].some(s=>typeof s!=='string'||!s.trim()||s.length>400))return null;
    claim[key]=packet[key].map(value=>maskSecrets(value));
  }
  if(!Object.keys(claim).length)return null;
  return {version:1,kind:'model_claim',claim,source:{deliveryId,sessionId,runId,runVersion:version,bodyHash:hash(body),truncated:false}};
}
