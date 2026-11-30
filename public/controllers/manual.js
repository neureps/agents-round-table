// Manual-result controller: all I/O, navigation state, rendering and refresh are injected.
import { pendingDecision } from '../shared/decision-pending.js';
import { t } from '../i18n/index.js';
export function createManualController({ document, ui, $, api, toast, refresh, identity, manualRequest, manualSuggestion, renderManualBody }) {
  const listeners = [];
  const listen = (element, kind, handler, options) => {
    if (!element) return;
    element.addEventListener(kind,handler,options); listeners.push(() => element.removeEventListener(kind,handler,options));
  };
  let sequence = 0, target = null, disposed = false;
  const noticeBinding = run => { const n=run?.decisionNotice; return JSON.stringify([run?.decisionRequested,run?.iteration,run?.reviewedIteration,
    n?.id,n?.deliveryId,n?.status,n?.reason,n?.recommendation]); };
  const current = context => {
    const run = ui.state?.runs.find(r => r.id === context?.runId);
    const revisions=run?.criteria?.map(c=>[c.id,c.detailVersion]);
    return context.auth === identity() && context.view === ui.currentView && run && ui.selectedRun === run.id
      && run.version === context.version && run.lastDeliveryId === context.deliveryId
      && !pendingDecision(run,ui.state?.deliveries) && !run.quietDeciding
      && JSON.stringify(revisions)===context.criteriaVersions && noticeBinding(run)===context.noticeBinding
      && !['completed','cancelled','waiting_result','evaluating','waiting_review'].includes(run.status)
      && run.criteria.some(c => c.id === context.criterionId && c.type === 'manual');
  };
  const whyOff = context => {
    const run = ui.state?.runs.find(r => r.id === context?.runId);
    if (!run || context.auth !== identity() || run.version !== context.version) return 'goals.manual.stale';
    if (['waiting_result','evaluating','waiting_review'].includes(run.status)) return 'goals.manual.busyWork';
    return run.quietDeciding || pendingDecision(run,ui.state?.deliveries) ? 'goals.manual.waiting' : 'goals.manual.stale';
  };
  const disable = () => document.querySelectorAll('#manual-body [data-manual-decide],#manual-body [data-manual-seen],#manual-body [data-manual-suggest]').forEach(b => { b.disabled = true; });
  function validateManual() {
    if (!target || !$('#manual-dialog').open) return;
    if (target.view !== ui.currentView) { $('#manual-dialog').close(); return; }
    if (!current(target)) {
      target.ready = false; ++sequence; disable();
      let notice = $('#manual-body [data-manual-stale]');
      if (!notice) { notice = document.createElement('p'); notice.dataset.manualStale = ''; notice.className = 'warning-box'; $('#manual-body').prepend(notice); }
      notice.textContent = t(whyOff(target));      // 왜 누를 수 없는지 말한다
    }
  }
  async function openManual(criterionId) {
    if (disposed) return;
    const run = ui.state?.runs.find(r => r.id === ui.selectedRun), criterion = run?.criteria.find(c => c.id === criterionId);
    const context = { seq: ++sequence, runId: run?.id, version: run?.version, deliveryId: run?.lastDeliveryId, criteriaVersions:JSON.stringify(run?.criteria?.map(c=>[c.id,c.detailVersion])), noticeBinding:noticeBinding(run), criterionId, auth: identity(), view: ui.currentView, ready: false };
    target = context; ui.manualTarget = criterionId;
    $('#manual-body').textContent = t('goals.manual.loading');
    if (!$('#manual-dialog').open) $('#manual-dialog').showModal();
    if (!run || !criterion || !context.deliveryId) { $('#manual-body').textContent = t('goals.manual.nothing'); return; }
    if (pendingDecision(run,ui.state?.deliveries)) { $('#manual-body').textContent=t('goals.manual.waiting');return; }
    try {
      const { delivery } = await api(`/deliveries/${encodeURIComponent(context.deliveryId)}`);
      if (context.seq !== sequence || !$('#manual-dialog').open || context.auth !== identity() || context.view !== ui.currentView) return;
      if (!current(context) || delivery.id !== context.deliveryId || delivery.runId !== context.runId
        || delivery.version !== context.version || delivery.status !== 'succeeded' || typeof delivery.result !== 'string' || !delivery.result.trim()) {
        $('#manual-body').textContent = t('goals.manual.notLatest'); return;
      }
      const gate=await api(`/relay/manual-version?runId=${encodeURIComponent(context.runId)}&criterionId=${encodeURIComponent(criterionId)}`);
      if(context.seq!==sequence||!$('#manual-dialog').open||!current(context))return;
      if(gate.required){
        const revisions=(run.criteria||[]).map(c=>[c.id,c.detailVersion]),expected=(gate.criteriaVersions||[]).map(c=>[c.id,c.detailVersion]);
        if(gate.runId!==context.runId||gate.runVersion!==context.version||gate.deliveryId!==context.deliveryId
          ||gate.deliveryDetailVersion!==delivery.detailVersion||JSON.stringify(revisions)!==JSON.stringify(expected)){
          $('#manual-body').textContent=t('goals.manual.changed');return;
        }
        context.criteriaVersions=JSON.stringify(revisions);context.decisionVersion=gate.decisionVersion;
      }
      let report = null, artifacts = {hash:null,files:[]}, readError = false;
      try {
        ({ report } = await api(`/runs/${encodeURIComponent(context.runId)}/manual-report`));
        if(report && (report.version!==context.version || report.deliveryId!==context.deliveryId || !/^[a-f0-9]{64}$/.test(report.hash))) throw Error('changed');
      } catch { readError = true; }
      if(context.seq!==sequence||!$('#manual-dialog').open||!current(context))return;
      context.reportHash = report?.hash || null;
      try {
        if (run.projectId) artifacts = await api(`/projects/${encodeURIComponent(run.projectId)}/runs/${encodeURIComponent(context.runId)}/manual-artifacts`);
        if (artifacts.hash && !/^[a-f0-9]{64}$/.test(artifacts.hash)) throw Error('changed');
      } catch { readError = true; artifacts = {hash:null,files:[]}; }
      if(context.seq!==sequence||!$('#manual-dialog').open||!current(context))return;
      context.artifactHash = artifacts.hash || null; context.blocked = readError;
      context.suggestion = manualSuggestion?.(run) || '';
      context.ready = true;
      $('#manual-body').innerHTML = renderManualBody({ run, criterion, deliveries: [delivery], report, artifacts: artifacts.files || [], readError });
    } catch {
      if (context.seq !== sequence || !$('#manual-dialog').open || context.auth !== identity() || context.view !== ui.currentView) return;
      $('#manual-body').textContent = t('goals.manual.loadFailed');
    }
  }
  listen($('#manual-dialog'), 'close', () => {
    if ($('#manual-dialog').open) return; // A queued close event must not invalidate a newly reopened dialog.
    ++sequence; target = null;
  });
  const seen = on => {
    const approve = $('[data-manual-decide="approve"]');
    if (approve) approve.disabled = !(on && target?.ready && !target.blocked && current(target));
  };
  listen(document, 'change', event => { if (event.target.matches?.('[data-manual-seen]')) seen(event.target.checked); });
  listen(document, 'click', async event => {
    const suggestion=event.target.closest?.('[data-manual-suggest]');
    if(suggestion) {
      const context=target;
      if(!context?.ready || !current(context)) { validateManual(); return; }
      const field=$('#manual-detail');
      if(field) { if(!field.value) field.value=context.suggestion; field.focus(); }
      return;
    }
    const artifact = event.target.closest?.('[data-manual-artifact]');
    if (artifact) {
      const context = target, id = artifact.dataset.manualArtifact;
      if (!context?.ready || !context.artifactHash || !current(context)) { validateManual(); return; }
      artifact.disabled = true;
      try {
        const run = ui.state.runs.find(r => r.id === context.runId);
        const data = await api(`/projects/${encodeURIComponent(run.projectId)}/runs/${encodeURIComponent(context.runId)}/manual-artifacts/${encodeURIComponent(id)}`);
        if (target !== context || !$('#manual-dialog').open || !current(context)) return;
        if (data.hash !== context.artifactHash || typeof data.text !== 'string') throw Error('changed');
        const output = artifact.parentElement.querySelector('[data-manual-artifact-text]');
        if (output) { output.textContent = data.text; output.hidden = false; }
        artifact.textContent = t('goals.manual.loaded');
      } catch { if(target === context) { context.blocked = true; const approve = $('[data-manual-decide="approve"]'); if (approve) approve.disabled = true; toast(t('goals.manual.fileFailed'), true); } }
      finally { if(artifact.isConnected) artifact.disabled = false; }
      return;
    }
    const full = event.target.closest?.('[data-manual-report-full]');
    if (full) {
      const context = target;
      if (!context?.ready || !context.reportHash || !current(context)) { validateManual(); return; }
      full.disabled = true;
      try {
        const { report } = await api(`/runs/${encodeURIComponent(context.runId)}/manual-report/full`);
        if (target !== context || !$('#manual-dialog').open || !current(context)) return;
        if (!report || report.hash !== context.reportHash || report.deliveryId !== context.deliveryId || report.version !== context.version)
          throw Error('changed');
        const output = $('#manual-body [data-manual-report-text]');
        if (output) { output.textContent = report.text; output.hidden = false; }
        full.textContent = t('goals.manual.loaded');
      } catch { if (target === context) { context.blocked = true; const approve = $('[data-manual-decide="approve"]'); if (approve) approve.disabled = true; toast(t('goals.manual.reportFailed'), true); } }
      finally { if (full.isConnected) full.disabled = false; }
      return;
    }
    const button = event.target.closest?.('[data-manual-decide]'); if (!button) return;
    const context = target;
    if (!context?.ready || !current(context)) { validateManual(); disable(); toast(t('goals.manual.readLatest'), true); return; }
    const approve = button.dataset.manualDecide === 'approve';
    if (approve && context.blocked) { toast(t('goals.manual.recheck'), true); return; }
    const request = manualRequest({ approve, seenChecked: Boolean($('[data-manual-seen]')?.checked), detail: $('#manual-detail')?.value,
      resultId: context.deliveryId, criterionId: context.criterionId });
    if (request.error) { toast(request.error, true); return; }
    if(context.decisionVersion){request.body.seen=context.deliveryId;request.body.decisionVersion=context.decisionVersion;}
    if(context.reportHash) request.body.reportHash = context.reportHash;
    if(context.artifactHash) request.body.artifactHash = context.artifactHash;
    disable();
    try {
      await api(`/runs/${encodeURIComponent(context.runId)}/manual`, request.body);
      if (target === context) $('#manual-dialog').close();
      toast(approve ? t('goals.manual.approved') : t('goals.manual.sent'));
    } catch (error) { context.ready = false; toast(error.message, true); }
    await refresh().catch(error => toast(error.message,true));
  });
  return { openManual, validateManual, dispose() {
    if (disposed) return;
    disposed = true; ++sequence; target = null; disable();
    if ($('#manual-dialog').open) $('#manual-dialog').close();
    for (const remove of listeners.splice(0)) remove();
  } };
}
