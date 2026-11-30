import { authIdentity } from '../shared/auth-identity.js';
// 활동 페이지: 해시 #project/<id>/activity 로 열린다. 공개 주소에서도 쓴다(서버가 회신 전문을 로컬에만 준다).
import { api } from '../shared/api.js';
import { $ } from '../shared/format.js';
import { ui } from '../ui.js';
import { view } from '../lib/bus.js';
import { mergeActivity, renderActivityPage, sinceOf } from './render-activity.js';
import { paint as paintRegion } from '../lib/region.js';

const HASH = /^#project\/([A-Za-z0-9-]{1,80})\/activity$/;
export const activityHash = id => `#project/${id}/activity`;
ui.activity ??= { projectId: null, items: [], known: new Set(), fresh: new Set(), failed: false };
export function renderActivityView() {
  const root = $('#activity-page');
  if (!root || ui.currentView !== 'activity' || !ui.state) return;
  const auth=authIdentity(ui);
  if(ui.activity.identity !== auth){ui.activity={projectId:ui.activity.projectId,identity:auth,items:[],known:new Set(),fresh:new Set(),failed:false};root.innerHTML='';}
  const state = ui.state, project = (state.projects || []).find(p => p.id === ui.activity.projectId);
  const html = renderActivityPage(project, { runs: state.runs, sessions: state.sessions, deliveries: state.deliveries || [], items: ui.activity.items,
    fresh: ui.activity.fresh, failed: ui.activity.failed });
  paintRegion(root, html);
}
// 목록을 새로 읽는다(화면이 열려 있을 때 refresh()가 10초마다 부른다). 새로 생긴 항목은 한 번 강조한다.
export async function loadActivity() {
  if (ui.currentView !== 'activity' || !ui.activity.projectId || document.hidden) return;      // 숨은 탭은 읽지 않는다(다시 보일 때 읽는다)
  const activity=ui.activity, id=activity.projectId, auth=authIdentity(ui);
  try {
    const since = sinceOf(activity.items);      // 이미 가진 것 뒤의 새 항목만 묻는다
    const done = await api(`/projects/${encodeURIComponent(id)}/activity?summary=1${since ? `&since=${since}` : ''}`);
    if(ui.activity !== activity || activity.projectId !== id || authIdentity(ui) !== auth || ui.currentView !== 'activity') return;
    const first = ui.activity.known.size === 0;
    ui.activity.fresh = new Set(first ? [] : done.items.map(item => item.id).filter(id => !ui.activity.known.has(id)));
    ui.activity.items = mergeActivity(ui.activity.items, done.items);
    ui.activity.known = new Set(ui.activity.items.map(item => item.id));
    ui.activity.failed = false;
  } catch {
    if(ui.activity !== activity || authIdentity(ui) !== auth || ui.currentView !== 'activity') return;
    ui.activity.failed = true;
  }
  renderActivityView();
}
export function openActivityFromHash() {
  const match = HASH.exec(location.hash);
  if (match) {
    if (ui.activity.projectId !== match[1]) ui.activity = { projectId: match[1], identity: authIdentity(ui), items: [], known: new Set(), fresh: new Set(), failed: false };
    ui.selectedProject = match[1];
    ui.selectedRun = null;
    view('activity');
    loadActivity();
      return true;
  }
  if (ui.currentView === 'activity') view('goals');
  return false;
}
document.addEventListener('visibilitychange', () => { if (!document.hidden) loadActivity(); });      // 다시 보이면 바로 읽는다
document.addEventListener('click', event => {
  const open = event.target.closest('[data-open-activity]');
  if (open) {
    location.hash = activityHash(open.dataset.openActivity || ui.selectedProject);
    return;
  }
  const back = event.target.closest('#activity-page [data-open-project]');
  if (back) {
    ui.selectedProject = back.dataset.openProject;
    history.replaceState(null, '', location.pathname + location.search);
    view('goals');
  }
});
