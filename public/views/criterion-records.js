import { authIdentity } from '../shared/auth-identity.js';
import { api } from '../shared/api.js';
import { esc, time, sources } from '../shared/format.js';
import { ui } from '../ui.js';
import { t } from '../i18n/index.js';
const records = new Map(); let authentication;
const keyOf = element => JSON.stringify([element.dataset.criterionRun, element.dataset.criterionVersion,
  element.dataset.criterionRecord, element.dataset.criterionRevision]);
export const criterionRecord = (run,c) => `<details data-k="criterion:${esc(c.id)}" data-criterion-record="${esc(c.id)}" data-criterion-run="${esc(run.id)}"`
  + ` data-criterion-version="${run.version}" data-criterion-revision="${esc(c.detailVersion)}">`
  + `<summary>${t('decisions.criterion.summary', c.evidenceCount ?? c.evidence.length)}</summary><div data-criterion-body>${t('decisions.criterion.expand')}</div></details>`;
function render(slot) {
  if (slot.loading) return t('decisions.criterion.loading');
  if (slot.error) return t('decisions.criterion.failed');
  const criterion = slot.criterion;
  return `<pre>${esc(JSON.stringify(Object.fromEntries(Object.entries(criterion).filter(([key]) => key !== 'evidence')),null,2))}</pre>`
    + criterion.evidence.map(e => `<pre>${esc(sources[e.source] || e.source)} · ${time(e.at)} · v${e.version}\n${esc(e.detail)}</pre>`).join('');
}
function paint(key, slot, auth, view) {
  if (authIdentity(ui) !== auth || ui.currentView !== view || records.get(key) !== slot) return;
  for (const element of document.querySelectorAll('[data-criterion-record][open]')) {
    if (ui.selectedRun === element.dataset.criterionRun && keyOf(element) === key)
      element.querySelector('[data-criterion-body]').innerHTML = render(slot);
  }
}
async function read(element) {
  if (authentication !== authIdentity(ui)) { records.clear(); authentication = authIdentity(ui); }
  const runId = element.dataset.criterionRun, criterionId = element.dataset.criterionRecord;
  const version = Number(element.dataset.criterionVersion), revision = element.dataset.criterionRevision;
  const auth = authIdentity(ui), view = ui.currentView, key = keyOf(element);
  if (ui.selectedRun !== runId || !element.open) return;
  if (records.has(key)) { paint(key, records.get(key), auth, view); return; }
  const slot = { loading: true }; records.set(key,slot); paint(key,slot,auth,view);
  try {
    const response = await api(`/runs/${encodeURIComponent(runId)}/criteria/${encodeURIComponent(criterionId)}`);
    if (authIdentity(ui) !== auth || ui.currentView !== view || ui.selectedRun !== runId || records.get(key) !== slot) {
      if (records.get(key) === slot) records.delete(key); return;
    }
    if (response.runId !== runId || response.version !== version || response.detailVersion !== revision) throw Error('changed');
    slot.criterion = response.criterion;
  } catch { slot.error = true; }
  finally { slot.loading = false; paint(key,slot,auth,view); }
}
export function loadOpenCriterionRecords(root) {      // 열린 상태는 영역(data-k)이 되돌리고, 여기서는 열린 기록의 내용을 읽는다
  for (const element of root.querySelectorAll('[data-criterion-record][open]')) void read(element);
}
document.addEventListener('toggle',event=>{
  const element = event.target; if (!element.matches?.('[data-criterion-record]')) return;
  if (element.open) void read(element);
  else if (records.get(keyOf(element))?.error) records.delete(keyOf(element));
},true);
