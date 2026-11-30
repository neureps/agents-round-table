// 목표 화면의 버튼 동작(F5): 새 목표, 목표 열기·목록으로, 프로젝트 일시정지·재개, 완료 기준 줄 편집, 실행 동작.
// app.js의 문서 클릭 처리기가 handle(el)을 부른다. 규칙 순서는 예전 if 사슬과 같다.
import { createClicks } from '../lib/actions.js';
import { refresh, view } from '../lib/bus.js';
import { api, toast } from '../shared/api.js';
import { $ } from '../shared/format.js';
import { ui } from '../ui.js';
import { currentJournal, openJournal, renderGoals } from './project.js';
import { addCriterion } from './run.js';
import { handoffTemplate } from './render-project.js';
import { t } from '../i18n/index.js';
import { confirmStop, goalName } from './stop-confirm.js';

export const goalClicks = createClicks('goals')
  .on('data-new-goal|new-goal', el => el.dataset.newGoal !== undefined || el.id === 'new-goal', () => {
    if (!ui.selectedProject || ui.selectedProject === 'unassigned') throw new Error(t('goals.actions.noProject'));
    view('create');
  })
  .on('data-run', el => Boolean(el.dataset.run), el => {
    ui.selectedRun = el.dataset.run;
    view('goals');
  })
  .on('back-goals', el => el.id === 'back-goals', () => {
    ui.selectedRun = null;
    renderGoals();
  })
  .on('pause-project|resume-project', el => el.id === 'pause-project' || el.id === 'resume-project', async el => {
    const pausing = el.id === 'pause-project';
    if (!ui.selectedProject || ui.selectedProject === 'unassigned') return;
    el.disabled = true;
    if (pausing) ui.pendingPauseMemo = ui.selectedProject;
    try {
      const result = await api(`/projects/${ui.selectedProject}/${pausing ? 'pause' : 'resume'}`, {});
      ui.lastProjectResume = pausing ? null : result.results;
      ui.lastProjectResumeFor = ui.selectedProject;
      await refresh();
      toast(pausing ? t('goals.actions.pauseStarted') : t('goals.actions.resumed', result.results.filter(x => x.outcome === 'resumed').length,
        result.results.filter(x => x.outcome === 'held').length));
    } catch (error) {
      if (pausing) ui.pendingPauseMemo = null;
      throw error;
    } finally {
      el.disabled = false;
    }
  })
  .on('data-remove-criterion', el => el.dataset.removeCriterion !== undefined, el => { el.closest('[data-criterion]').remove(); })
  .on('add-criterion', el => el.id === 'add-criterion', () => { addCriterion(); })
  .on('data-run-action', el => Boolean(el.dataset.runAction), async el => {
    const action = el.dataset.runAction, runId = el.dataset.runId;      // 단추를 그린 그 목표에만 보낸다(누른 순간의 선택이 달라졌어도)
    if (!runId) return;
    if (action === 'stop' && !confirmStop(el, runId)) return;
    const title = goalName(runId);
    await api(`/runs/${runId}/${action}`, {});
    ui.selectedRun = runId;
    await refresh();
    if (['pause', 'stop'].includes(action)) {
      openJournal(currentJournal());
      if (!$('#journal-notes').value) $('#journal-notes').value = handoffTemplate();
      toast(action === 'stop' ? t('goals.actions.stopped', title) : t('goals.actions.saved'));      // 이어서 인계 메모 창이 열려도 무엇이 됐는지 먼저 알린다
    }
  });
