// Remove only Roundtable registration; historical display records and provider files stay intact.
import { check, hash } from '../core/util.js';
import { sessionUsageBlockers } from './session-usage.js';
import { m, setMsg } from '../../public/i18n/index.js';
const nativeHash = session => session.nativeId ? hash(`${session.provider}\0${session.nativeId}`) : null;
export const sessionDelete = {
  archivedSessions() {
    return this.store.all('meta').filter(m => m.kind === 'session-history').map(m => ({ ...m.session, removedAt: m.removedAt, state: 'removed' }));
  },
  assertSessionNotRemoved(session, attempt = null) {
    const removed = this.store.get('meta', `session-history:${session.id}`)
      || (nativeHash(session) && this.store.all('meta').find(m => m.kind === 'session-history' && m.nativeHash === nativeHash(session)));
    const receipt = attempt && this.store.get('meta', attempt.id);
    check(!removed && receipt?.status !== 'removed', m('srvagents.delete.removedRecovery'), 409);
  },
  sessionDeletionCheck(key) {
    const session = this.session(key), blockers = sessionUsageBlockers(this, session);
    return setMsg({ sessionId: key, instance: session.instance, name: session.name, provider: session.provider,
      scope: null, canDelete: blockers.length === 0, blockers }, 'scope', m('srvagents.delete.scope'));
  },
  deleteSession(key, input = {}, { by = 'local' } = {}) {
    // Synchronous transaction: no await between fresh reference check and registration removal.
    return this.store.transaction(() => {
      const found = this.sessionDeletionCheck(key), session = this.session(key);
      check(input.confirm === true && input.instance === session.instance && input.name === session.name, m('srvagents.delete.targetChanged'), 409);
      check(found.canDelete, m('srvagents.join.space', ...found.blockers.map(b => b.reasonMsg || b.reason)), 409);
      const fields = ['id', 'name', 'provider', 'role', 'model', 'effort', 'mode', 'interface', 'connection', 'createdFor', 'createdForRunId', 'ownership', 'instance', 'cwd'];
      const snapshot = Object.fromEntries(fields.filter(k => session[k] !== undefined).map(k => [k, session[k]]));
      this.store.put('meta', { id: `session-history:${key}`, kind: 'session-history', session: snapshot,
        nativeHash: nativeHash(session), removedAt: this.now(), by });
      for (const receipt of this.store.all('meta')) if (receipt.kind === 'session-creation' && receipt.session?.id === key)
        this.store.put('meta', { ...receipt, status: 'removed', removedAt: this.now() });
      for (const invite of this.store.all('invites').filter(i => i.sessionId === key))
        this.store.put('invites', { ...invite, used: true, revoked: true, removedAt: this.now() });
      this.store.purge('sessions', key);
      this.store.event('session.registration_removed', { sessionId: key, by }, this.now());
      return { removed: true, sessionId: key };
    });
  }
};
