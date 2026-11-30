// Resolve a decision against the exact current local state before leaving the inbox.
import { pendingDecision } from '../shared/decision-pending.js';
import { t } from '../i18n/index.js';
export function resolveManualDecision(ui, itemId) {
  if (ui.decisionsFailed || ui.decisions?.errors?.length) return null;
  const item = ui.decisions?.items?.find(i => i.id === itemId && i.kind === 'confirm' && i.here === true && i.page === 'run');
  const run = ui.state?.runs?.find(r => r.id === item?.runId);
  const criterion = run?.criteria?.find(c => c.id === item?.criterionId && c.type === 'manual' && c.status !== 'passed');
  if (!item || !run || !criterion || run.status !== 'awaiting_user' || pendingDecision(run,ui.state?.deliveries) || !item.resultId || run.lastDeliveryId !== item.resultId
    || item.id !== `confirm:${run.id}:v${run.version}:i${run.iteration}:${criterion.id}`) return null;
  return { runId: run.id, criterionId: criterion.id };
}
export async function openConfirmedManual(ui, itemId, { toast: showToast, refresh, view, closeSheet, openManual: showManual }) {
  const target = resolveManualDecision(ui, itemId);
  if (!target) {
    showToast(t('goals.manual.decisionChanged'), true);
    await refresh();
    return false;
  }
  ui.selectedRun = target.runId;
  view('goals');
  closeSheet();
  await showManual(target.criterionId);
  return true;
}
