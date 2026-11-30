import { QUIET_ITEM_LABEL, quietStageText } from '../shared/quiet-labels.js';
import { ui } from '../ui.js';
import { workStatusStrip } from './work-status-strip.js';
import { quietTarget } from './quiet-topbar.js';
import { t } from '../i18n/index.js';

export function currentWorkStatus() {
  const result=workStatusStrip({state:ui.state,view:ui.currentView,selectedProject:ui.selectedProject,selectedRun:ui.selectedRun,
    intakeProject:ui.intakeProject,activityProject:ui.activity?.projectId,remoteOnly:ui.remoteOnly,decisions:ui.decisions?.items || [],
    decisionsFailed:ui.decisionsFailed===true,decisionsPartial:Boolean(ui.decisions?.errors?.length)&&!ui.decisionsFailed,apiIssue:ui.apiIssue,sseIssue:ui.sseIssue,
    receivedAt:ui.stateAt,programStopped:ui.programStopped,stopConfirmed:ui.stopConfirmed,programExiting:ui.programExiting});
  // 방해금지 v2: 일 현황은 일반 모드와 같은 근거로 보여 준다(방해금지는 알림만 끈다). 다만 전환 중에는 상태 줄이 그 사실을 알린다.
  // 이 화면의 방해금지 대상 프로젝트(quietTarget)일 때만, 더 높은 우선순위의 경고(연결·종료·결정 목록 확인 필요)나 읽기 전용 안내가 없을 때만 덧씌우고, 결정·재개 버튼은 그대로 둔다.
  const target=quietTarget(ui.state,{view:ui.currentView,selectedProject:ui.selectedProject,selectedRun:ui.selectedRun,intakeProject:ui.intakeProject,
    activityProject:ui.activity?.projectId,remoteOnly:ui.remoteOnly,authenticated:true});
  if(result && result.tone==='normal' && !ui.decisionsFailed && !ui.decisions?.errors?.length && !ui.remoteOnly && target?.quietMode?.enabled && target.quietTransition)
    return {...result,label:t('goals.sync.switching'),text:t('goals.sync.switching.text')};
  // 대신 결정을 처리하는 동안: 「방해금지 · 총괄이 계획 승인을 검토 중」(단계 포함). 사용자가 비활성 버튼만 보고 고장으로 오해하지 않게 한다.
  const loop=target?.quietMode?.enabled===true && !target.quietTransition ? target.quietLoop : null;
  if(result && result.tone==='normal' && loop && !ui.decisionsFailed && !ui.decisions?.errors?.length && !ui.remoteOnly)
    return {...result,label:t('goals.sync.quiet'),text:t('goals.sync.reviewing',QUIET_ITEM_LABEL[loop.kind] || t('goals.sync.decision'),quietStageText(loop.stage,loop.round))};
  return result;
}
export function syncWorkStatus() {
  const panel=document.querySelector('#lifecycle-notice');
  if (!panel) return;
  const result=currentWorkStatus();
  panel.hidden=!result;
  if (!result) return;
  panel.dataset.tone=result.tone;
  const text=panel.querySelector('[data-work-status-text]'), label=panel.querySelector('[data-work-status-label]'), button=panel.querySelector('[data-work-status-decision]');
  if(label && label.textContent!==result.label)label.textContent=result.label || '';
  if(text && text.textContent!==result.text)text.textContent=result.text;
  if(button) {
    const item=result.decision, resume=result.resume;button.hidden=!(item || resume);
    delete button.dataset.manualDecision;delete button.dataset.homeDecision;delete button.dataset.openIntake;
    delete button.dataset.resumeScreen;delete button.dataset.resumeProject;delete button.dataset.resumeVersion;
    const buttonText=resume?t('goals.sync.toResume'):t('goals.sync.toInbox');
    if(button.textContent!==buttonText)button.textContent=buttonText;
    if(item?.kind==='confirm' && item.page==='run')button.dataset.manualDecision=item.id;
    else if(item?.pageOnly && item.page!=='run' && item.projectId)button.dataset.openIntake=item.projectId;
    else if(item)button.dataset.homeDecision=item.id;
    else if(resume){button.dataset.resumeScreen=resume.runId;button.dataset.resumeProject=resume.projectId;button.dataset.resumeVersion=String(resume.version);}
  }
}
