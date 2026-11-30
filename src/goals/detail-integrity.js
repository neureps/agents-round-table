import { hash } from '../core/util.js';
import { isDefaultManualNote } from '../core/reason-codes.js';

// This proves only that RT stored the parsed reason without truncation.
export function detailIntegrity({source,criterionId,passed,deliveryId,version,detail,kind}) {
  if(!['actor','reviewer','manual'].includes(source)||typeof criterionId!=='string'||!criterionId
    ||typeof passed!=='boolean'||typeof deliveryId!=='string'||!deliveryId||!Number.isSafeInteger(version)
    ||typeof detail!=='string'||!detail.trim()||detail.length>(source==='manual'?4000:8000)
    ||!(source==='manual'?['provided','default'].includes(kind):kind==='report')
    ||(kind==='default'&&(!passed||!isDefaultManualNote(detail))))return null;
  return {schemaVersion:1,source,criterionId,passed,deliveryId,version,kind,bodyHash:hash(detail),
    utf8Bytes:Buffer.byteLength(detail,'utf8'),charLength:detail.length};
}

export function validDetailIntegrity(evidence,criterionId) {
  const p=evidence?.detailIntegrity;
  if(!p||Object.keys(p).some(k=>!['schemaVersion','source','criterionId','passed','deliveryId','version','kind','bodyHash','utf8Bytes','charLength'].includes(k)))return false;
  const expected=detailIntegrity({...evidence,criterionId,kind:p.kind});
  return Boolean(expected&&Object.keys(expected).every(k=>expected[k]===p[k]));
}
