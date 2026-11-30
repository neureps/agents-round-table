// Approved file criteria only; no caller-provided filesystem path is accepted.
import path from 'node:path';
import { check, Fault, hash } from '../core/util.js';
import { artifactBytes } from './artifact-bytes.js';
import { criterionRevision } from './criterion-revision.js';
import { m } from '../../public/i18n/index.js';

const supported = /\.(?:md|txt|json|ya?ml|csv|log)$/i;
const tokens = new WeakMap();
export function manualArtifacts(run, options = {}) {
  try { return readArtifacts(run, options); }
  catch (error) { if (error instanceof Fault) throw error; throw new Fault(m('srverrors.artifact.recheck'), 409); }
}
function readArtifacts(run) {
  const approved = run?.planBasis?.approvalId && Array.isArray(run.planBasis.approvedFiles) ? new Set(run.planBasis.approvedFiles) : new Set();
  const files = (run?.criteria || []).filter(c => c.type === 'file' && c.status === 'passed' && approved.has(c.path) && supported.test(c.path));
  if (!files.length) return { hash: null, files: [] };
  for (const c of files) {
    const proof = c.evidence?.at(-1);
    check(proof?.source === 'file' && proof.passed === true && proof.version === run.version && /^[a-f0-9]{64}$/.test(proof.hash || ''), m('srverrors.artifact.recheck'), 409);

  }
  const info = files.map(c => ({ id: c.id, name: path.basename(c.path), revision: criterionRevision(c), hash: c.evidence.at(-1).hash }));
  const binding = hash(JSON.stringify([run.id,run.version,run.lastDeliveryId,info]));
  return { hash: binding, files: info.map(({id,name}) => ({id,name})) };
}

export async function prepareManualArtifacts(engine, runId, artifactHash) {
  const run = engine.run(runId), manifest = manualArtifacts(run);
  if (!manifest.hash) return null;
  check(manifest.hash === artifactHash, m('srverrors.artifact.recheck'), 409);
  for (const file of manifest.files) {
    const bytes = await artifactBytes(run, run.criteria.find(c => c.id === file.id));
    const value = bytes.toString('utf8');
    check(!value.includes('\0') && Buffer.from(value).equals(bytes), m('srverrors.artifact.textOnly'), 409);
  }
  const fresh = engine.run(runId);
  check(manualArtifacts(fresh).hash === manifest.hash, m('srverrors.artifact.changed'), 409);
  const token = {}; tokens.set(token,{runId, hash:manifest.hash}); return token;
}
export function verifiedManualArtifacts(token, run, expected) {
  const binding = token && tokens.get(token);
  return Boolean(binding && binding.runId === run.id && binding.hash === expected && manualArtifacts(run).hash === expected);
}
