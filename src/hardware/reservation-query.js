// A read failure is never evidence that hardware has been returned.
const STATES = new Set(['queued', 'reserved', 'running', 'uncertain', 'completed', 'cancelled', 'failed']);
const HELD = new Set(['running', 'uncertain']);
const object = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const identifier = value => typeof value === 'string' && value.trim().length > 0;
const unknown = reason => ({ state: 'unknown', reason });
export function reservationUsage(resources, { taskIds = [], sessionIds = [] } = {}) {
  if (resources === null || resources === undefined) return { state: 'none', reason: 'unconfigured' };
  try {
    if (!resources.scheduler || typeof resources.scheduler.snapshot !== 'function') return unknown('unavailable');
    const snapshot = resources.scheduler.snapshot();
    if (!object(snapshot) || !Array.isArray(snapshot.reservations)) return unknown('invalid-snapshot');
    if (snapshot.reservations.some(row => !object(row) || !STATES.has(row.status)
      || (!identifier(row.taskId) && !identifier(row.sessionId))
      || ['taskId', 'sessionId'].some(key => row[key] !== undefined && !identifier(row[key])))) return unknown('invalid-reservation');
    let incomplete = false;
    for (const row of snapshot.reservations) {
      if (!HELD.has(row.status)) continue;
      if (taskIds.includes(row.taskId) || sessionIds.includes(row.sessionId)) return { state: 'held' };
      if ((taskIds.length && !identifier(row.taskId)) || (sessionIds.length && !identifier(row.sessionId))) incomplete = true;
    }
    return incomplete ? unknown('missing-ownership') : { state: 'none', reason: 'checked' };
  } catch { return unknown('query-failed'); }
}
