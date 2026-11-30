import { check, uuid } from '../core/util.js';
import { isAllowedNow } from './sync-authorization.js';
import { m } from '../../public/i18n/index.js';

// The transport proves the calling device. The source must have separately
// recorded consent before it sends this registration, and the host must verify
// current join/observation membership again in the credential transaction.
export function bootstrapRelay(credentials, isCurrentJoin, principal, input) {
  const allowed=['grantId','grantRevision','projectId','joinRequestId','expiresAt','tokenHash'];
  check(input && typeof input==='object' && !Array.isArray(input)
    && Object.keys(input).length===allowed.length && Object.keys(input).every(k=>allowed.includes(k))
    && uuid(principal?.nodeId),m('srvdevices.relay.checkSetup'));
  const binding={...input,sourceNodeId:principal.nodeId};
  return credentials.store.transaction(()=>{
    check(isAllowedNow(isCurrentJoin(binding)),m('srvdevices.relay.needJoin'),403);
    return credentials.register(binding);
  });
}
