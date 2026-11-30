import { check, hash, secret, uuid } from '../core/util.js';
import { maskSecrets } from '../core/diagnostics.js';
import { isAllowedNow } from './sync-authorization.js';
import { manualDecisionVersion } from './manual-gate.js';
import { validResultIntegrity } from '../agents/result-integrity.js';
import { validDetailIntegrity } from '../goals/detail-integrity.js';
import { m } from '../../public/i18n/index.js';

const MAX_BYTES=65536, MAX_RESULT_CHARS=48000, DEFAULT_TTL=5*60000;
const canonical=value=>Array.isArray(value)?value.map(canonical):value&&typeof value==='object'
  ?Object.fromEntries(Object.keys(value).sort().map(k=>[k,canonical(value[k])])):value;
const digest=value=>hash(JSON.stringify(canonical(value)));
export const reviewSourceDigest=(binding,run,delivery)=>digest({binding,runId:run.id,projectId:run.projectId,status:run.status,
  version:run.version,iteration:run.iteration,goal:run.goal,criteria:run.criteria,lastDeliveryId:run.lastDeliveryId,
  deliveryId:delivery.id,deliveryRunId:delivery.runId,deliveryVersion:delivery.version,deliveryStatus:delivery.status,
  result:delivery.result,resultIntegrity:delivery.resultIntegrity});
const hasPrivatePath=value=>{
  let s=value.normalize('NFKC');
  for(let n=0;n<2;n++)if(/%[a-f0-9]{2}/i.test(s)){try{s=decodeURIComponent(s);}catch{return true;}}
  s=s.replaceAll('\\','/');
  return /file:|(?:^|[^a-z0-9])(?:\/(?!\/)\S+|[a-z]:\/\S+|~\/\S+)/i.test(s);
};
const safeStrings=value=>typeof value==='string' ? maskSecrets(value)===value&&!hasPrivatePath(value)
  : Array.isArray(value) ? value.every(safeStrings)
    : value&&typeof value==='object' ? Object.entries(value).every(([key,item])=>safeStrings(key)&&safeStrings(item)) : true;
const criterionKeys=new Set(['id','label','type','status','required','evidence']);
const evidenceKeys=new Set(['id','source','at','version','passed','deliveryId','iteration','detail','detailIntegrity']);

export function validReviewPacket(packet,{now=Date.now()}={}) {
  try {
    const keys=new Set(['sourceNodeId','hubNodeId','projectId','grantId','grantRevision','joinRequestId','publicAudience','runId','runVersion',
      'decisionVersion','iteration','goal','deliveryId','result','criterion','criteria','sourceHash','issuedAt','expiresAt','stamp','packetHash']);
    if(!packet||typeof packet!=='object'||Array.isArray(packet)||Object.keys(packet).some(k=>!keys.has(k))
      ||![packet.sourceNodeId,packet.hubNodeId,packet.projectId,packet.grantId,packet.joinRequestId,packet.runId].every(uuid)
      ||!Number.isSafeInteger(packet.grantRevision)||packet.grantRevision<=0||!Number.isSafeInteger(packet.runVersion)||!Number.isSafeInteger(packet.iteration)
      ||!Number.isSafeInteger(packet.issuedAt)||!Number.isSafeInteger(packet.expiresAt)||packet.expiresAt<=now
      ||packet.expiresAt>packet.issuedAt+DEFAULT_TTL||packet.issuedAt>now||typeof packet.publicAudience!=='boolean'
      ||typeof packet.goal!=='string'||!packet.goal.trim()||typeof packet.result!=='string'||!packet.result.trim()
      ||packet.result.length>=MAX_RESULT_CHARS||typeof packet.deliveryId!=='string'||!packet.deliveryId
      ||!Array.isArray(packet.criteria)||!packet.criteria.length||packet.criteria.length>30
      ||!/^[a-f0-9]{64}$/.test(packet.sourceHash)||!/^[a-f0-9]{64}$/.test(packet.decisionVersion)
      ||!/^[A-Za-z0-9_-]{43}$/.test(packet.stamp)||!/^[a-f0-9]{64}$/.test(packet.packetHash))return false;
    for(const c of packet.criteria){
      if(!c||Object.keys(c).some(k=>!criterionKeys.has(k))||!/^[A-Za-z0-9_-]{1,40}$/.test(c.id)
        ||typeof c.label!=='string'||c.label.length>500||!['actor','reviewer','manual'].includes(c.type)||typeof c.status!=='string'
        ||!Array.isArray(c.evidence)||c.evidence.some(e=>!e||Object.keys(e).some(k=>!evidenceKeys.has(k))
          ||Object.entries(e).some(([key,value])=>key!=='detailIntegrity'&&value!==null&&!['string','number','boolean'].includes(typeof value))
          ||!validDetailIntegrity(e,c.id)))return false;
    }
    const selected=packet.criteria.find(c=>c.id===packet.criterion?.id);
    if(!selected||JSON.stringify(canonical(selected))!==JSON.stringify(canonical(packet.criterion)))return false;
    const {packetHash,...signed}=packet;
    return digest(signed)===packetHash&&Buffer.byteLength(JSON.stringify(packet),'utf8')<=MAX_BYTES&&safeStrings(packet);
  } catch {return false;}
}

// Pure source-side gate; callers must read current records and validate both
// scopes, project sharing, join and audience through the synchronous ports.
// A provider-specific completeness proof is mandatory; legacy records have none.
export function buildReviewPacket({binding,run,delivery,criterionId,now=Date.now(),ttlMs=DEFAULT_TTL,authorize}) {
  check(binding&&[binding.sourceNodeId,binding.hubNodeId,binding.projectId,binding.grantId,binding.joinRequestId].every(uuid)
    &&Number.isSafeInteger(binding.grantRevision)&&binding.grantRevision>0&&typeof binding.publicAudience==='boolean',m('srvdevices.relay.checkReviewPermission'));
  check(isAllowedNow(authorize(binding)),m('srvdevices.relay.noReviewPermission'),403);
  check(run&&run.projectId===binding.projectId&&run.status==='awaiting_user'&&typeof run.goal==='string'&&run.goal.trim()&&delivery
    &&delivery.id===run.lastDeliveryId&&delivery.runId===run.id&&delivery.version===run.version
    &&delivery.status==='succeeded',m('srvdevices.relay.latestHere'),409);
  const criterion=run.criteria?.find(c=>c.id===criterionId&&c.type==='manual'&&c.status!=='passed');
  check(criterion&&typeof criterion.label==='string'&&Array.isArray(criterion.evidence)
    &&typeof delivery.result==='string'&&delivery.result.trim()&&delivery.result.length<MAX_RESULT_CHARS
    &&validResultIntegrity(delivery),m('srvdevices.relay.completeHere'),409);
  check(Number.isSafeInteger(now)&&Number.isSafeInteger(ttlMs)&&ttlMs>0&&ttlMs<=DEFAULT_TTL,m('srvdevices.relay.checkTtl'));
  const permittedCriteria=criterionKeys,permittedEvidence=evidenceKeys;
  const hasValue=v=>v!==undefined&&v!==null&&v!==''&&(!Array.isArray(v)||v.length>0);
  const criteria=run.criteria.map(c=>{
    check(c&&['actor','reviewer','manual'].includes(c.type)&&Array.isArray(c.evidence)&&Object.entries(c).every(([k,v])=>permittedCriteria.has(k)||!hasValue(v)),
      m('srvdevices.relay.criteriaHere'),409);
    const evidence=c.evidence.map(e=>{
      check(e&&validDetailIntegrity(e,c.id)&&Object.entries(e).every(([k,v])=>permittedEvidence.has(k)||!hasValue(v)),
        m('srvdevices.relay.evidenceHere'),409);
      return Object.fromEntries(Object.entries(e).filter(([k])=>permittedEvidence.has(k)));
    });
    return {id:c.id,label:c.label,type:c.type,status:c.status,...(c.required===undefined?{}:{required:c.required}),evidence};
  });
  const selected=criteria.find(c=>c.id===criterionId);
  const content=JSON.parse(JSON.stringify({sourceNodeId:binding.sourceNodeId,hubNodeId:binding.hubNodeId,projectId:binding.projectId,grantId:binding.grantId,
    grantRevision:binding.grantRevision,joinRequestId:binding.joinRequestId,publicAudience:binding.publicAudience,runId:run.id,runVersion:run.version,
    decisionVersion:manualDecisionVersion(run,delivery),
    iteration:run.iteration,goal:run.goal,deliveryId:delivery.id,result:delivery.result,
    criterion:selected,criteria}));
  check(safeStrings(content),m('srvdevices.relay.unshareableHere'),409);
  const sourceHash=reviewSourceDigest(binding,run,delivery);
  const packet={...content,sourceHash,issuedAt:now,expiresAt:now+ttlMs,stamp:secret()};
  packet.packetHash=digest(packet);
  check(Buffer.byteLength(JSON.stringify(packet),'utf8')<=MAX_BYTES,m('srvdevices.relay.tooLargeHere'),409);
  check(validReviewPacket(packet,{now}),m('srvdevices.relay.dataHere'),409);
  check(isAllowedNow(authorize(binding)),m('srvdevices.relay.noReviewPermission'),403);
  return packet;
}
