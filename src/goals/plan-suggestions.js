import path from 'node:path';
import { maskSecrets } from '../core/diagnostics.js';
import { planFiles } from './intake-plan.js';

// Suggestions are untrusted: admit only small text-like outputs and never source attachments.
export function suggestedPlanFiles(value, attachments = []) {
  if (!Array.isArray(value)) return [];
  const names = new Set(attachments.map(a => String(a?.name || '').toLowerCase()).filter(Boolean));
  const result = [];
  for (const raw of value.slice(0, 28)) {
    if (typeof raw !== 'string' || maskSecrets(raw) !== raw) continue;
    let file;
    try { [file] = planFiles([raw]); } catch { continue; }
    if (maskSecrets(file) !== file || !/\.(?:md|txt|json|ya?ml|csv|log)$/i.test(file)
      || names.has(path.posix.basename(file).toLowerCase())) continue;
    if (!result.includes(file)) result.push(file);
  }
  return result;
}
export const suggestionChoice = (goal, intake) => {
  if (!intake.planApprovalRequired) return {};
  const files = suggestedPlanFiles(goal?.files, intake.attachments || []);
  return files.length ? { files } : {};
};
