import { check, hash, id, uuid } from '../core/util.js';
import { maskSecrets } from '../core/diagnostics.js';
import { m } from '../../public/i18n/index.js';
import { projectText } from '../core/reply-language.js';

const scrubReport = (value, hidden) => maskSecrets(value).replace(/(^|[\s`"'(])\/(?!\/)[^\s`"'<>),;]+/gm, `$1${hidden}`)
  .replace(/\b[A-Za-z]:\\(?:[^\s`"'<>]+\\)*[^\s`"'<>]*/g, hidden);
const key = id => `manual-report:${id}`;
function checked(engine, runId, version, deliveryId) {
  check(uuid(runId), m('srverrors.report.goal'));
  const run = engine.run(runId), delivery = engine.store.get('deliveries', deliveryId);
  check(run.status === 'awaiting_user' && run.version === version && run.lastDeliveryId === deliveryId
    && delivery?.id === deliveryId && delivery.runId === run.id && delivery.version === run.version && delivery.status === 'succeeded'
    && !engine.runSessionIds(run).some(id => engine.running.has(id)), m('srverrors.report.resultChanged'), 409);
  return run;
}
export function registerManualReport(engine, runId, input) {
  check(input && Object.keys(input).every(k => ['version','deliveryId','sourceHash','summary','text'].includes(k)), m('srverrors.report.input'));
  check(Number.isSafeInteger(input.version) && uuid(input.deliveryId) && /^[a-f0-9]{64}$/.test(input.sourceHash || ''), m('srverrors.report.binding'));
  check(typeof input.text === 'string' && input.text.trim() && Buffer.byteLength(input.text) <= 131072 && !input.text.includes('\0')
    && Buffer.from(input.text, 'utf8').toString('utf8') === input.text, m('srverrors.report.format'));
  check(hash(input.text) === input.sourceHash, m('srverrors.report.hash'), 409);
  check(typeof input.summary === 'string' && input.summary.trim() && input.summary.length <= 2000, m('srverrors.report.summary'));
  return engine.store.transaction(() => {
    const projectId = engine.run(runId).projectId, hidden = projectText(projectId ? engine.store.get('projects', projectId) : null, '[경로 가림]', '[path hidden]');
    const body = scrubReport(input.text, hidden), summary = scrubReport(input.summary, hidden).trim(), bodyHash = hash(body), summaryHash = hash(summary);
    const run = checked(engine, runId, input.version, input.deliveryId);
    if (activeManualReport(run)) {
      const prior = engine.store.get('meta', key(run.manualReport.id));
      check(prior && prior.bodyHash === bodyHash && prior.summaryHash === summaryHash && prior.sourceHash === input.sourceHash,
        m('srverrors.report.exists'), 409);
      return { id: prior.reportId, bodyHash, summaryHash };
    }
    const reportId = id(), report = { id: key(reportId), kind: 'manual-report', reportId, runId, version: run.version,
      deliveryId: input.deliveryId, body, summary, bodyHash, summaryHash, sourceHash: input.sourceHash, createdAt: engine.now() };
    engine.store.put('meta', report);
    run.manualReport = { id: reportId, version: run.version, deliveryId: input.deliveryId, bodyHash, summaryHash };
    engine.store.put('runs', run);
    engine.store.event('run.manual_report_registered', { runId, version: run.version, deliveryId: input.deliveryId, reportId }, engine.now());
    return { id: reportId, bodyHash, summaryHash };
  });
}
export function readManualReport(engine, runId, full = false) {
  const run = engine.run(runId), binding = activeManualReport(run);
  if (!binding) return null;
  checked(engine, runId, binding.version, binding.deliveryId);
  const report = engine.store.get('meta', key(binding.id));
  check(report && report.runId === run.id && report.version === run.version && report.deliveryId === run.lastDeliveryId
    && report.bodyHash === binding.bodyHash && report.summaryHash === binding.summaryHash
    && hash(report.body) === binding.bodyHash && hash(report.summary) === binding.summaryHash, m('srverrors.report.changed'), 409);
  return { id: report.reportId, version: run.version, deliveryId: run.lastDeliveryId,
    hash: hash(JSON.stringify([binding.id, binding.bodyHash, binding.summaryHash])), summary: report.summary, ...(full ? { text: report.body } : {}) };
}
export const activeManualReport = run => run && run.manualReport && run.manualReport.version === run.version && run.manualReport.deliveryId === run.lastDeliveryId
  ? run.manualReport : null;
