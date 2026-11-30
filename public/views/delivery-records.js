import { modelDisplayName } from '../shared/model-names.js';
import { authIdentity } from '../shared/auth-identity.js';
// Paged metadata and user-opened delivery detail. It never fills ui.state with raw bodies.
import { api } from '../shared/api.js';
import { esc, badge, time } from '../shared/format.js';
import { ui } from '../ui.js';
import { renderSummaryBlock, summaryOf } from './reply-summary.js';
import { t } from '../i18n/index.js';
const pages = new Map(), details = new Map(); let authentication;
function pageFor(runId) {
  if (authentication !== authIdentity(ui)) { pages.clear(); details.clear(); authentication = authIdentity(ui); }
  if (!pages.has(runId)) pages.set(runId, { rows: [], next: null, loaded: false, loading: false, generation: 0 });
  return pages.get(runId);
}
const detailKey = d => `${d.id}:${d.detailVersion || d.finishedAt || d.status}`;
export function modelEvidence(delivery) {
  const requested = delivery.requestedModel;
  if (!requested) return `<p class="hint">${t('decisions.record.noModel')}</p>`;
  const name = id => (id ? modelDisplayName(requested.provider, id) : '');
  const label = requested.controlled ? `${name(requested.model) || t('decisions.record.providerDefault')} · ${requested.effort || t('decisions.record.providerDefault')}` : t('decisions.record.externalApp');
  return `<p class="hint">${t('decisions.record.model', esc(label), esc(name(delivery.actualModel?.model) || t('decisions.record.unknown')))}</p>`;
}
export function memorySelection(manifest) {
  if(manifest?.builderVersion!==2) return '';
  const label={work:t('decisions.record.profile.work'),review:t('decisions.record.profile.review'),decision:t('decisions.record.profile.decision')}[manifest.profile]||t('decisions.record.profile.other');
  const number=n=>Number.isSafeInteger(n)&&n>=0?n:0;
  return `<p class="hint">${t('decisions.record.memory', label, number(manifest.selectedCount), number(manifest.candidateCount), number(manifest.duplicateEvidenceCount),
    number(manifest.budgetOmittedCount))}</p>`;
}
function contents(d, runId) {
  const found = details.get(detailKey(d));
  if (!found) return `<p class="hint" data-record-placeholder>${t('decisions.record.expand')}</p>`;
  if (found.loading) return `<p class="hint">${t('decisions.record.loading')}</p>`;
  if (found.error) return `<p class="warning-box">${t('decisions.record.failed')}</p>`;
  const delivery = found.delivery;
  const claim=delivery.resultPacket?.claim, evidence=delivery.observedEvidence || [];
  const claimLabels={decisions:t('decisions.record.claim.decisions'),changes:t('decisions.record.claim.changes'),verification:t('decisions.record.claim.verification'),
    unresolved:t('decisions.record.claim.unresolved'),references:t('decisions.record.claim.references')};
  const packet=claim ? `<details><summary>${t('decisions.record.claimTitle')}</summary><p class="hint">${t('decisions.record.claimHint')}</p>`
    + Object.entries(claim).map(([key,items])=>`<p><strong>${esc(claimLabels[key]||key)}</strong></p><ul>${items.map(item=>`<li>${esc(item)}</li>`).join('')}</ul>`).join('') + '</details>' : '';
  const observed=evidence.length ? `<details><summary>${t('decisions.record.evidence', evidence.length)}</summary>`
    + evidence.map(e=>`<p>${esc(e.criterionId)} · ${esc(e.source)} · ${e.passed?t('decisions.record.passed'):t('decisions.record.notPassed')} · v${esc(e.version)}</p>`).join('') + '</details>' : '';
  // metrics는 RT 요청 본문의 크기다(공급자 이력·도구·wrapper 제외).
  const metrics=delivery.telemetry?.requestBytes;
  return modelEvidence(delivery) + memorySelection(delivery.memoryContext) + (delivery.resultSource?.truncated ? `<p class="warning-box">${t('decisions.record.truncated')}</p>` : '') + (metrics ? `<p class="hint">${t('decisions.record.bytes', esc(metrics.total))}</p>` : '') + packet + observed
    + `<p class="hint">${t('decisions.record.replyTo', esc(delivery.inReplyTo?.slice(0,8)||t('decisions.record.firstRequest')))}</p>`
    + (delivery.hardwareExecution ? `<p class="hint">${t('decisions.record.dedicated', esc(delivery.hardwareExecution.state), esc(delivery.hardwareExecution.executionId))}</p>` : '')
    + (delivery.hardwareVerification ? `<details><summary>${t('decisions.record.dedicatedCheck')}</summary><pre>${esc(delivery.hardwareVerification.evidence)}</pre></details>` : '')
    + `<h3>${t('decisions.record.sent')}</h3><pre>${esc(delivery.sentBody || delivery.body || '')}</pre><h3>${t('decisions.record.received')}</h3>`
    + (delivery.result ? renderSummaryBlock(summaryOf(delivery), { runId, detail: `<pre>${esc(delivery.result)}</pre>` }) : `<p>${t('decisions.record.waiting')}</p>`)
    + (delivery.usage ? `<p class="hint">${t('decisions.record.auth', esc(delivery.authSource || 'CLI'), esc(JSON.stringify(delivery.usage)))}</p>` : '')
    + (delivery.diagnostic ? `<details><summary>${t('decisions.record.diagnostic')}</summary><pre>${esc(delivery.diagnostic)}</pre></details>` : '');
}
export function deliveryHistory(run, recent, redraw) {
  const page = pageFor(run.id); page.redraw = redraw;
  const merged = new Map(page.rows.map(d => [d.id,d])); for (const d of recent) merged.set(d.id,d);
  const rows = [...merged.values()].sort((a,b) => (b.recordCursor || b.createdAt || 0) - (a.recordCursor || a.createdAt || 0)); page.shown = rows;
  if (!page.loaded && !page.loading) queueMicrotask(() => loadPage(run.id));
  return rows.map(d => `<details class="work-record" data-k="record:${esc(d.id)}" data-delivery-record="${esc(d.id)}" data-record-run="${esc(run.id)}" data-record-version="${esc(detailKey(d))}">`
    + `<summary>${esc({resource_plan:t('decisions.record.kind.resource_plan'),decision:t('decisions.record.kind.decision'),review:t('decisions.record.kind.review'),
      nudge:t('decisions.record.kind.nudge')}[d.kind] || t('decisions.record.kind.other'))}`
    + ` · ${time(d.createdAt)} &nbsp; ${badge(d.status)}</summary><p class="hint">${esc(d.id)} · v${d.version} · ${t('decisions.record.attempts', d.attemptCount ?? d.attempts?.length ?? 0)}</p>`
    + `${d.reason ? `<p>${esc(d.reason)}</p>` : ''}<div data-record-body>${contents(d,run.id)}</div>`
    + (d.status === 'uncertain' ? `${ui.state.sessions.some(s => s.id === d.sessionId
      && (s.connectionCapabilities?.replyRecovery ?? (s.interface === 'app' && s.transport === 'managed' && ['codex','claude'].includes(s.provider))))
      ? `<button data-recover="${esc(d.id)}">${t('decisions.record.recover')}</button>` : ''}<button data-reconcile="${esc(d.id)}">${t('decisions.record.reconcile')}</button>` : '') + '</details>').join('')
    + (page.error ? `<p class="warning-box">${t('decisions.record.listFailed')}</p>` : '')
    + (!page.loaded || page.next || page.error ? `<button type="button" data-history-more="${esc(run.id)}"${page.loading ? ' disabled' : ''}>`
      + `${page.loading ? t('decisions.record.listLoading') : page.error ? t('decisions.record.reload') : t('decisions.record.older')}</button>` : '')
    + (!rows.length && page.loaded ? `<p>${t('decisions.record.none')}</p>` : '');
}
async function loadPage(runId) {
  const page = pageFor(runId); if (page.loading || ui.selectedRun !== runId) return;
  const generation = ++page.generation; page.loading = true; page.error = false;
  try {
    const response = await api(`/runs/${encodeURIComponent(runId)}/deliveries?limit=10${page.next ? `&before=${page.next}` : ''}`);
    if (pageFor(runId) !== page || page.generation !== generation) return;
    page.rows = [...page.rows,...response.deliveries]; page.next = response.next; page.loaded = true;
  } catch { page.error = true; }
  finally { page.loading = false; if (ui.selectedRun === runId) page.redraw?.(); }
}
async function loadDetail(element) {
  const runId = element.dataset.recordRun, id = element.dataset.deliveryRecord, key = element.dataset.recordVersion;
  if (ui.selectedRun !== runId || !element.open || details.get(key)?.loading || details.get(key)?.delivery || details.get(key)?.error) return;
  const auth = authIdentity(ui), page = pageFor(runId), summary = page.shown.find(d => d.id === id), slot = { loading: true }; details.set(key,slot);
  element.querySelector('[data-record-body]').innerHTML = contents(summary,runId);
  try {
    const { delivery } = await api(`/deliveries/${encodeURIComponent(id)}`);
    if (details.get(key) !== slot || authIdentity(ui) !== auth || ui.selectedRun !== runId) return;
    if (delivery.id !== id || delivery.runId !== runId || summary.detailVersion && delivery.detailVersion !== summary.detailVersion) throw Error('changed');
    slot.delivery = delivery;
  } catch { slot.error = true; }
  finally {
    slot.loading = false;
    if (ui.selectedRun === runId && authIdentity(ui) === auth && pageFor(runId) === page) page.redraw?.();
    if (element.isConnected && element.open && ui.selectedRun === runId && authIdentity(ui) === auth && details.get(key) === slot)
      element.querySelector('[data-record-body]').innerHTML = contents(summary,runId);
  }
}
// 열린 상태는 다시 그릴 때 영역(lib/region.js, data-k)이 되돌린다. 다시 그린 뒤 열려 있는 기록의 내용을 읽는다.
export function loadOpenDeliveryRecords(root) {
  for (const element of root.querySelectorAll('[data-delivery-record][open]')) void loadDetail(element);
}
document.addEventListener('toggle', event => {
  if (!event.target.matches?.('[data-delivery-record]')) return;
  if (event.target.open) void loadDetail(event.target);
  else if (details.get(event.target.dataset.recordVersion)?.error) details.delete(event.target.dataset.recordVersion);
},true);
document.addEventListener('click', event => { const button = event.target.closest('[data-history-more]'); if (button) void loadPage(button.dataset.historyMore); });
let dialogSequence=0;
async function openRecord(id) {
  let dialog=document.getElementById('delivery-record-dialog');
  if(!dialog){
    dialog=document.createElement('dialog');dialog.id='delivery-record-dialog';
    dialog.innerHTML=`<div class="dialog-head"><h2>${t('decisions.record.dialogTitle')}</h2><button type="button" data-record-close aria-label="${t('decisions.record.close')}">✕</button></div><div data-record-dialog-body></div>`;
    dialog.querySelector('[data-record-close]').addEventListener('click',()=>dialog.close());
    dialog.addEventListener('close',()=>{++dialogSequence;});document.body.append(dialog);
  }
  const sequence=++dialogSequence,projectId=ui.selectedProject,auth=authIdentity(ui),body=dialog.querySelector('[data-record-dialog-body]');
  body.textContent=t('decisions.record.loading');if(!dialog.open)dialog.showModal();
  try{
    const{delivery}=await api(`/deliveries/${encodeURIComponent(id)}`);
    if(sequence!==dialogSequence||!dialog.open||authIdentity(ui)!==auth||ui.selectedProject!==projectId)return;
    if(delivery.id!==id)throw Error('changed');
    body.innerHTML=modelEvidence(delivery)+`<h3>${t('decisions.record.sent')}</h3><pre>${esc(delivery.sentBody||delivery.body||'')}</pre><h3>${t('decisions.record.received')}</h3>`
      +`<pre>${esc(delivery.result||t('decisions.record.waiting'))}</pre>`
      +(delivery.diagnostic?`<details><summary>${t('decisions.record.diagnostic')}</summary><pre>${esc(delivery.diagnostic)}</pre></details>`:'');
  }catch{if(sequence===dialogSequence&&dialog.open)body.textContent=t('decisions.record.dialogFailed');}
}
document.addEventListener('click',event=>{const button=event.target.closest('[data-record-detail]');if(button)void openRecord(button.dataset.recordDetail);});
