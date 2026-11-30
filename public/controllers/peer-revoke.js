import { t } from '../i18n/index.js';
export function createPeerRevoke({ peers, api, refresh, toast }) {
  const busy = new Set();
  return async id => {
    if (!id || busy.has(id) || !peers().some(peer => peer.id === id)) return;
    busy.add(id);
    try {
      const result = await api(`/peers/${encodeURIComponent(id)}/revoke`, {});
      if (result?.revoked !== true) throw new Error(t('devices.peer.unconfirmed'));
      try { await refresh(); toast(t('devices.peer.revoked')); }
      catch { toast(t('devices.peer.revokedStale'), true); }
    } finally { busy.delete(id); }
  };
}
