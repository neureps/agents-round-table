import { check, id, uuid } from '../core/util.js';
import { isAllowedNow } from './sync-authorization.js';
import { m } from '../../public/i18n/index.js';

const DAY = 86400000, MAX_AGE = 7 * DAY, CONFIRM = 'result:confirm', REVIEW = 'result:review';
const key = value => `decision-grant:${value}`;

// Source-owned, project-scoped consent. No bearer token is stored in this record.
export class DecisionGrants {
  constructor(store, { now = Date.now, shared, joined }) {
    this.store=store;this.now=now;this.shared=shared;this.joined=joined;
  }
  create({ hubNodeId, projectId, joinRequestId, scopes, expiresAt = this.now()+DAY, publicAudience = false }) {
    check(uuid(hubNodeId) && uuid(projectId) && uuid(joinRequestId), m('srvdevices.relay.checkGrantTarget'));
    check(this.store.get('projects',projectId), m('srvdevices.relay.noProject'),404);
    check(Array.isArray(scopes) && scopes.length===2 && scopes.includes(CONFIRM) && scopes.includes(REVIEW), m('srvdevices.relay.bothScopes'));
    check(typeof publicAudience==='boolean', m('srvdevices.relay.checkAudience'));
    const now=this.now();check(Number.isSafeInteger(expiresAt) && expiresAt>now && expiresAt<=now+MAX_AGE,m('srvdevices.relay.checkExpiry'));
    check(isAllowedNow(this.joined(hubNodeId,joinRequestId)) && isAllowedNow(this.shared(hubNodeId,projectId)),m('srvdevices.relay.checkShare'),409);
    const grant={id:id(),kind:'decision-grant',hubNodeId,projectId,joinRequestId,scopes:[REVIEW,CONFIRM],publicAudience,
      createdAt:now,expiresAt,revision:1,revokedAt:null};
    this.store.put('meta',{...grant,id:key(grant.id),grantId:grant.id});
    return grant;
  }
  get(grantId) {
    const row=this.store.get('meta',key(grantId));
    return row ? {...row,id:row.grantId} : null;
  }
  authorize(grantId, { hubNodeId, projectId, revision, scope=CONFIRM, publicAudience=false } = {}) {
    const grant=this.get(grantId);
    check(grant && grant.hubNodeId===hubNodeId && grant.projectId===projectId && grant.revision===revision,m('srvdevices.relay.denied'),403);
    check(grant.revokedAt===null && grant.expiresAt>this.now() && grant.scopes.includes(scope)
      && (scope!==CONFIRM || grant.scopes.includes(REVIEW)),m('srvdevices.relay.revoked'),403);
    check(!publicAudience || grant.publicAudience,m('srvdevices.relay.publicDenied'),403);
    check(isAllowedNow(this.joined(hubNodeId,grant.joinRequestId)) && isAllowedNow(this.shared(hubNodeId,projectId)),m('srvdevices.relay.unshared'),403);
    return grant;
  }
  revoke(grantId) {
    return this.store.transaction(()=>{
      const grant=this.get(grantId);check(grant,m('srvdevices.relay.noGrant'),404);
      if(grant.revokedAt===null){grant.revokedAt=this.now();grant.revision++;this.store.put('meta',{...grant,id:key(grantId)});}
      return {revoked:true,revision:grant.revision};
    });
  }
}
