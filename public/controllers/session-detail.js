// Owns detail navigation, delete checks and confirmation for one configured view.
import { t } from '../i18n/index.js';
import { route } from '../views/render-agent-list.js';
export function createSessionDetail({ document, window, $, ui, api, toast, refresh, esc, sessionCard, updateSessionCard, providerLabels }) {
  let selected = null, returnTo = null, returnScroll = 0, epoch = 0, checkSequence = 0, preview = null, opening = null, deleting = null, ownedDialog = false, disposed = false;
  const listeners = [];
  const listen = (target, name, fn) => { target?.addEventListener(name, fn); listeners.push([target,name,fn]); };
  const showDetectCard = on => { const card = $('#detect-card'); if (card) card.hidden = !on; };      // 상세를 보는 동안에는 감지 카드를 접어 둔다
  const current = (key, seq) => !disposed && selected === key && epoch === seq;
  function closeDialog() {
    if(!ownedDialog)return; ownedDialog=false; preview=null;
    const dialog=$('#session-delete-dialog'); if(dialog.open)dialog.close();
  }
  function close() {
    closeDialog();
    selected = null; preview = null; ++epoch; ++checkSequence;
    $('#agent-detail').hidden = true; $('#session-list').hidden = false; showDetectCard(true);
    const focus = returnTo?.isConnected ? returnTo : $('#session-list [data-session-detail]') || $('#new-session');
    focus?.focus({ preventScroll:true }); window.scrollTo(0, returnScroll);
  }
  async function checkRemoval(key) {
    const seq = epoch, check = ++checkSequence;
    try {
      const found = await api(`/sessions/${encodeURIComponent(key)}/delete-check`);
      if (!current(key,seq) || check !== checkSequence) return;
      const reason = $('#session-delete-reasons'), first = found.blockers[0], project = found.blockers.find(b => b.projectId);
      const link = id => `<button type="button" class="quiet" data-project="${esc(id)}">${t('agents.delete.openProject')}</button>`;
      const owner = project && ui.state.projects?.find(p => p.id === project.projectId);
      const why = !found.canDelete && owner ? `<p class="hint" data-delete-why>${t('agents.delete.inProject', esc(owner.name))}</p>` : '';
      const html = why + (first ? `<p>${esc(first.reason)} ${project ? link(project.projectId) : ''}</p>`
        + (found.blockers.length > 1 ? `<details><summary>${t('agents.delete.moreReasons', found.blockers.length - 1)}</summary>`
          + found.blockers.slice(1).map(b => `<p>${esc(b.reason)} ${b.projectId ? link(b.projectId) : ''}</p>`).join('') + '</details>' : '') : '');
      if (reason.dataset.html !== html) {
        const open = reason.querySelector('details')?.open; reason.innerHTML = html; reason.dataset.html = html;
        if (open && reason.querySelector('details')) reason.querySelector('details').open = true;
      }
      $('#session-delete-open').disabled = !found.canDelete || Boolean(opening?.epoch===epoch || deleting?.epoch===epoch);
      const session = ui.state.sessions.find(s => s.id === key);
      if (session) $('#session-delete-open').textContent = route.kind(session) === 'app' ? t('agents.delete.appButton') : t('agents.delete.agentButton');
    } catch {
      if (!current(key,seq) || check !== checkSequence) return;
      $('#session-delete-open').disabled = true; const reason = $('#session-delete-reasons');
      delete reason.dataset.html; reason.textContent = t('agents.delete.checkFailed');
    }
  }
  function render() {
    if (disposed) return;
    const session = ui.state.sessions.find(s => s.id === selected);
    $('#session-list').hidden = Boolean(session); $('#agent-detail').hidden = !session; showDetectCard(!session);
    if (!session) { if (selected) close(); return; }
    updateSessionCard($('#session-detail-card'), sessionCard(session)); void checkRemoval(session.id);
  }
  listen(document,'click',event=>{
    const button = event.target.closest('[data-session-detail]'); if (!button || disposed) return;
    returnTo = button; returnScroll = window.scrollY; selected = button.dataset.sessionDetail; preview = null; ++epoch; ++checkSequence;
    $('#session-delete-open').disabled = true; render(); $('#agent-detail').scrollIntoView({ block:'start' });
    $('#agent-detail-back').focus({ preventScroll:true });
  });
  listen($('#agent-detail-back'),'click',close);
  listen($('#session-delete-dialog'),'close',()=>{if($('#session-delete-dialog').open)return;ownedDialog=false;preview=null;});
  listen($('#session-delete-open'),'click',async()=>{
    const key=selected,seq=epoch; if (!key || opening?.epoch===epoch || deleting?.epoch===epoch) return;
    const request={epoch:seq};opening=request;$('#session-delete-open').disabled=true;
    try {
      const found=await api(`/sessions/${encodeURIComponent(key)}/delete-check`);
      if (!current(key,seq)) return;
      preview=found; $('#session-delete-target').textContent=`${found.name} · ${providerLabels[found.provider] || found.provider}`;
      $('#session-delete-message').textContent=found.canDelete ? found.scope : found.blockers.map(b=>b.reason).join(' ');
      $('#session-delete-confirm').disabled=!found.canDelete; $('#session-delete-dialog').showModal(); ownedDialog=true;
    } catch(error) { if(current(key,seq)) toast(error.message,true); }
    finally { if(opening===request)opening=null; if(current(key,seq))void checkRemoval(key); }
  });
  listen($('#session-delete-confirm'),'click',async()=>{
    const item=preview,key=selected,seq=epoch; if(!item || !key || item.sessionId!==key || deleting?.epoch===epoch) return;
    const request={epoch:seq};deleting=request;preview=null; $('#session-delete-confirm').disabled=true;
    try {
      await api(`/sessions/${encodeURIComponent(item.sessionId)}/delete`,{instance:item.instance,name:item.name,confirm:true});
      if(!current(key,seq)) return;
      closeDialog(); selected=null; await refresh();
      if(disposed || selected!==null) return;
      close(); toast(t('agents.delete.done'));
    } catch(error) { if(current(key,seq)) { $('#session-delete-message').textContent=error.message; preview=item; $('#session-delete-confirm').disabled=false; } }
    finally { if(deleting===request)deleting=null; if(current(key,seq))void checkRemoval(key); }
  });
  return { render, dispose(){ closeDialog(); disposed=true; ++epoch; ++checkSequence; preview=null; for(const [target,name,fn] of listeners) target?.removeEventListener(name,fn); } };
}
