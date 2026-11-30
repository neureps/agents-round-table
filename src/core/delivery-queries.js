import { hash } from './util.js';
import { sshCommandSeen } from '../../public/shared/network-evidence.js';
import { maskSecrets } from './diagnostics.js';
import { excerpt } from '../../public/shared/reply-text.js';
const registered = new WeakSet();
function prepare(store) {
  if (!registered.has(store.db)) {
    store.db.function('browser_reply_excerpt', { deterministic: true }, value => excerpt(maskSecrets(String(value ?? '')), 220));
    store.db.function('browser_delivery_version', { deterministic: true }, value => hash(String(value)));
    store.db.function('browser_ssh_attempted', { deterministic: true }, value => {
      try { return sshCommandSeen(JSON.parse(value || '[]')) ? 1 : 0; } catch { return 0; }
    });
    registered.add(store.db);
  }
}
// Read projections never deserialize historical delivery bodies into the browser state.
const fields = ['id', 'runId', 'projectId', 'sessionId', 'kind', 'status', 'version', 'createdAt', 'finishedAt', 'inReplyTo', 'hardwareExecution', 'evaluated'];
const parts = fields.flatMap(key => [`'${key}'`, `json_extract(data,'$.${key}')`]);
const projection = `json_object(${parts.join(',')},
 'reason',browser_reply_excerpt(json_extract(data,'$.reason')),
 'detailVersion',browser_delivery_version(data),
 'attemptCount',coalesce(json_array_length(data,'$.attempts'),0),
 'hasResult',length(coalesce(json_extract(data,'$.result'),''))>0,
 'summary',json_extract(data,'$.summary'),
 '_excerpt',browser_reply_excerpt(json_extract(data,'$.result')),
 '_ssh',browser_ssh_attempted(json_extract(data,'$.commandLog')),
 '_networkError',instr(lower(coalesce(json_extract(data,'$.reason'),'')||coalesce(json_extract(data,'$.diagnostic'),'')),'operation not permitted')>0
   or instr(lower(coalesce(json_extract(data,'$.reason'),'')||coalesce(json_extract(data,'$.diagnostic'),'')),'eperm')>0,
 '_agentClaim',instr(lower(coalesce(json_extract(data,'$.result'),'')),'operation not permitted')>0
   or instr(lower(coalesce(json_extract(data,'$.result'),'')),'eperm')>0)`;
const decode = rows => rows.map(row => {const value=JSON.parse(row.value);if(value.evaluated!==null)value.evaluated=Boolean(value.evaluated);return {...value, recordCursor:row.seq};});
// 같은 전달·목표·세션 기록이면 같은 결과다: 요약 요청이 매번 수백 건의 전달 열을 SQL로 투영하지 않게 마지막 결과를 재사용한다(바뀐 뒤 첫 요청만 다시 계산한다).
export function overviewDeliveries(store, runs, sessions) {
  const key = store.versionKey?.('deliveries', 'runs', 'sessions');
  if (key && store.overviewCache?.key === key) return store.overviewCache.rows.slice();
  const rows = computeOverviewDeliveries(store, runs, sessions);
  if (key) store.overviewCache = { key, rows };
  return rows.slice();
}
function computeOverviewDeliveries(store, runs, sessions) {
  prepare(store);
  const rows = new Map(), add = values => { for (const row of decode(values)) rows.set(row.id, row); };
  const recent = store.db.prepare(`select rowid seq, ${projection} value from deliveries where json_extract(data,'$.runId')=? order by rowid desc limit 8`);
  for (const run of runs) add(recent.all(run.id));
  const session = store.db.prepare(`select rowid seq, ${projection} value from deliveries where json_extract(data,'$.sessionId')=? order by rowid desc limit 3`);
  const abandoned = store.db.prepare(`select rowid seq, ${projection} value from deliveries
    where json_extract(data,'$.sessionId')=? and json_extract(data,'$.kind')='handoff_summary' order by rowid desc limit 1`);
  for (const s of sessions) { add(session.all(s.id)); if (s.state === 'unknown') add(abandoned.all(s.id)); }
  const last = store.db.prepare(`select rowid seq, ${projection} value from deliveries where id=?`);
  for (const run of runs) if (run.lastDeliveryId && !rows.has(run.lastDeliveryId)) add(last.all(run.lastDeliveryId));
  for (const run of runs) if (run.decisionNotice?.deliveryId && !rows.has(run.decisionNotice.deliveryId)) add(last.all(run.decisionNotice.deliveryId));
  const active = store.db.prepare(`select rowid seq, ${projection} value from deliveries
    where json_extract(data,'$.status') in ('queued','waiting_for_binding','claimed','running','uncertain')`);
  add(active.all());
  return [...rows.values()].sort((a,b) => a.recordCursor - b.recordCursor);
}
export function deliveryPage(store, runId, { before = Number.MAX_SAFE_INTEGER, limit = 40 } = {}) {
  prepare(store);
  const rows = store.db.prepare(`select rowid seq, ${projection} value from deliveries
    where json_extract(data,'$.runId')=? and rowid<? order by rowid desc limit ?`).all(runId, before, limit + 1);
  const more = rows.length > limit, kept = decode(rows.slice(0, limit));
  return { deliveries: kept, next: more ? kept.at(-1).recordCursor : null };
}

// Accounting projection deliberately never returns prompt, result, raw usage or
// another project's content to JavaScript.
export function usageDeliveries(store, projectId, runIds) {
  const ids=[...new Set(runIds)], marks=ids.map(()=>'?').join(',');
  const condition=ids.length ? `json_extract(data,'$.projectId')=? OR json_extract(data,'$.runId') IN (${marks})`
    : `json_extract(data,'$.projectId')=?`;
  const sql=`SELECT json_object('id',id,'projectId',json_extract(data,'$.projectId'),
    'runId',json_extract(data,'$.runId'),'status',json_extract(data,'$.status'),
    'modelDispatchIntentAt',json_extract(data,'$.modelDispatchIntentAt'),
    'dispatchStatus',json_extract(data,'$.telemetry.dispatchStatus'),
    'usageEvidence',json_object(
      'scope',CASE WHEN json_extract(data,'$.telemetry.usageEvidence.scope') IN ('turn','delivery','session','unknown') THEN json_extract(data,'$.telemetry.usageEvidence.scope') ELSE NULL END,
      'status',CASE WHEN json_extract(data,'$.telemetry.usageEvidence.status') IN ('measured','partial','unknown') THEN json_extract(data,'$.telemetry.usageEvidence.status') ELSE NULL END,
      'total',CASE WHEN json_type(data,'$.telemetry.usageEvidence.total')='integer' THEN json_extract(data,'$.telemetry.usageEvidence.total') ELSE NULL END)) AS value FROM deliveries WHERE ${condition}`;
  return store.db.prepare(sql).all(projectId,...ids).map(row=>JSON.parse(row.value));
}
