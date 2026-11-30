import { check, hash, id, uuid } from '../core/util.js';
import { isAllowedNow } from './sync-authorization.js';
import { m } from '../../public/i18n/index.js';

const key = credentialId => `decision-credential:${credentialId}`;

// Hub stores only a relay-token hash. Registration requires a separately verified bootstrap.
export class DecisionCredentials {
  constructor(store,{now=Date.now,isActive}) {this.store=store;this.now=now;this.isActive=isActive;this.requests=new Map();}
  register({sourceNodeId,grantId,grantRevision,projectId,joinRequestId,expiresAt,tokenHash}) {
    check([sourceNodeId,grantId,projectId,joinRequestId].every(uuid)&&Number.isSafeInteger(grantRevision)&&grantRevision>0
      &&Number.isSafeInteger(expiresAt)&&expiresAt>this.now()&&expiresAt<=this.now()+7*86400000
      &&/^[a-f0-9]{64}$/.test(tokenHash),m('srvdevices.relay.checkSetup'));
    return this.store.transaction(()=>{
      const rows=this.store.all('meta').filter(row=>row.kind==='decision-credential');
      const previous=rows.find(row=>row.grantId===grantId&&row.grantRevision===grantRevision);
      if(previous){
        check(previous.sourceNodeId===sourceNodeId&&previous.projectId===projectId&&previous.joinRequestId===joinRequestId
          &&previous.expiresAt===expiresAt&&previous.tokenHash===tokenHash,m('srvdevices.relay.registeredDiffers'),409);
        check(previous.revokedAt===null&&previous.expiresAt>this.now()&&isAllowedNow(this.isActive(previous)),
          m('srvdevices.relay.checkLinked'),403);
        return {credentialId:previous.credentialId};
      }
      check(!rows.some(row=>row.tokenHash===tokenHash),m('srvdevices.relay.duplicateCredential'),409);
      const credentialId=id(),row={id:key(credentialId),kind:'decision-credential',credentialId,sourceNodeId,grantId,grantRevision,projectId,joinRequestId,
        expiresAt,tokenHash,revokedAt:null};
      check(isAllowedNow(this.isActive(row)),m('srvdevices.relay.checkLinked'),403);this.store.put('meta',row);
      return {credentialId};
    });
  }
  authenticate(token) {
    if(typeof token!=='string'||token.length<32)return null;
    const tokenHash=hash(token),row=this.store.all('meta').find(item=>item.kind==='decision-credential'&&item.tokenHash===tokenHash);
    if(!row||row.revokedAt!==null||row.expiresAt<=this.now()||!isAllowedNow(this.isActive(row)))return null;
    const now=this.now(),recent=(this.requests.get(row.sourceNodeId)||[]).filter(at=>at>now-1000&&at<=now);
    check(recent.length<2,m('srvdevices.relay.tooManyRequests'),429);
    recent.push(now);this.requests.set(row.sourceNodeId,recent);
    return {credentialId:row.credentialId,sourceNodeId:row.sourceNodeId,projectId:row.projectId,grantId:row.grantId,grantRevision:row.grantRevision,joinRequestId:row.joinRequestId};
  }
  principalActive(principal) {
    const row=principal&&this.store.get('meta',key(principal.credentialId));
    return Boolean(row&&['sourceNodeId','projectId','grantId','grantRevision','joinRequestId'].every(k=>row[k]===principal[k])
      &&row.revokedAt===null&&row.expiresAt>this.now()&&isAllowedNow(this.isActive(row)));
  }
  revoke(credentialId) {
    return this.store.transaction(()=>{
      const row=this.store.get('meta',key(credentialId));check(row,m('srvdevices.relay.noConnection'),404);
      if(row.revokedAt===null){row.revokedAt=this.now();this.store.put('meta',row);}
      return {revoked:true};
    });
  }
}
