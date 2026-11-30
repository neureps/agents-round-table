// Download and continue with the same Markdown. Continuation starts a fresh intake, never a restored approval.
import { api, toast } from '../shared/api.js';
import { ui } from '../ui.js';
import { refresh, view } from '../lib/bus.js';
import { t } from '../i18n/index.js';
import { currentLocale } from '../i18n/index.js';
const pending = new Map(), busy = new Set();
const endpoint = id => `/projects/${encodeURIComponent(id)}/backlog`;
export async function downloadBacklog(projectId) {
  const packet = await api(endpoint(projectId)), url = URL.createObjectURL(new Blob([packet.markdown], { type: 'text/markdown;charset=utf-8' }));
  const a = document.createElement('a'); a.href = url; a.download = packet.name; a.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
  toast(t('chat.backlog.downloaded'));
}
export async function continueBacklog(projectId) {
  let packet = pending.get(projectId);
  if (!packet) {
    packet = { ...await api(endpoint(projectId)), requestId: crypto.randomUUID(), uploadId: crypto.randomUUID() };
    pending.set(projectId, packet);
  }
  const project = await api('/projects/intake/start', { ...(currentLocale() === 'en' ? { currentLocale: 'en' } : {}), requestId: packet.requestId,
    requirement: t('chat.backlog.requirement'),
    uploads: [{ id: packet.uploadId, name: packet.name }] });
  await api(`/projects/${encodeURIComponent(project.id)}/intake/attachments`, { uploadId: packet.uploadId, name: packet.name, text: packet.markdown });
  pending.delete(projectId);
  ui.selectedProject = project.id; ui.selectedRun = null;
  await refresh(); view('goals'); location.hash = `#project/${project.id}/intake`;
  toast(t('chat.backlog.attached'));
}
document.addEventListener('click', async event => {
  const button = event.target.closest('[data-backlog-export],[data-backlog-import]');
  if (!button) return;
  const projectId = button.dataset.backlogExport || button.dataset.backlogImport;
  if (busy.has(projectId)) return;
  busy.add(projectId); button.disabled = true;
  try {
    if (button.dataset.backlogExport) await downloadBacklog(projectId);
    else await continueBacklog(projectId);
  } catch (error) { toast(error.message, true); }
  finally { busy.delete(projectId); button.disabled = false; }
});
