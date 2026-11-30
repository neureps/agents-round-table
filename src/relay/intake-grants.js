import { check, id, uuid } from '../core/util.js';
import { isAllowedNow } from './sync-authorization.js';
import { m } from '../../public/i18n/index.js';

const key = value => `r2-decision-grant:${value}`;
const scopesAllowed = new Set(['intake:answer', 'plan:confirm']);
const maxAge = 7 * 86400000;

// R2 consent is separate from result review/confirmation and is never public.
export class IntakeGrants {
  constructor(store, { now = Date.now, shared, joined } = {}) {
    this.store = store; this.now = now; this.shared = shared; this.joined = joined;
  }
  create({ hubNodeId, projectId, joinRequestId, scopes, expiresAt = this.now() + 86400000, publicAudience = false }) {
    check([hubNodeId, projectId, joinRequestId].every(uuid), m('srvdevices.relay.checkGrantTarget'));
    check(this.store.get('projects', projectId), m('srvdevices.relay.noProject'), 404);
    check(Array.isArray(scopes) && scopes.length > 0 && scopes.length <= scopesAllowed.size
      && new Set(scopes).size === scopes.length && scopes.every(scope => scopesAllowed.has(scope)), m('srvdevices.relay.checkScopes'));
    check(publicAudience === false, m('srvdevices.relay.noPublic'), 409);
    const now = this.now();
    check(Number.isSafeInteger(expiresAt) && expiresAt > now && expiresAt <= now + maxAge, m('srvdevices.relay.checkExpiry'));
    check(isAllowedNow(this.joined?.(hubNodeId, joinRequestId)) && isAllowedNow(this.shared?.(hubNodeId, projectId)),
      m('srvdevices.relay.checkShare'), 409);
    const grant = { id:id(), kind:'r2-decision-grant', hubNodeId, projectId, joinRequestId,
      scopes:[...scopes].sort(), publicAudience:false, createdAt:now, expiresAt, revision:1, revokedAt:null };
    this.store.put('meta', { ...grant, id:key(grant.id), grantId:grant.id });
    return grant;
  }
  get(grantId) {
    const row = this.store.get('meta', key(grantId));
    return row ? { ...row, id:row.grantId } : null;
  }
  authorize(grantId, { hubNodeId, projectId, revision, scope, publicAudience = false } = {}) {
    const grant = this.get(grantId);
    check(grant && grant.hubNodeId === hubNodeId && grant.projectId === projectId && grant.revision === revision,
      m('srvdevices.relay.denied'), 403);
    check(scopesAllowed.has(scope) && grant.scopes.includes(scope) && grant.revokedAt === null
      && grant.expiresAt > this.now() && publicAudience === false && grant.publicAudience === false,
      m('srvdevices.relay.revoked'), 403);
    check(isAllowedNow(this.joined?.(hubNodeId, grant.joinRequestId)) && isAllowedNow(this.shared?.(hubNodeId, projectId)),
      m('srvdevices.relay.unshared'), 403);
    return grant;
  }
  revoke(grantId) {
    return this.store.transaction(() => {
      const grant = this.get(grantId); check(grant, m('srvdevices.relay.noGrant'), 404);
      if (grant.revokedAt === null) {
        grant.revokedAt = this.now(); grant.revision++; this.store.put('meta', { ...grant, id:key(grantId) });
      }
      return { revoked:true, revision:grant.revision };
    });
  }
}
