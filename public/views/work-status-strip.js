// Stable current-work strip: derive only from the selected context and current snapshot.
import { planPosition, planText } from './render-progress.js';
import { goalNo } from '../lib/goal-no.js';
import { clipWords } from '../shared/clip-words.js';
import { goalStatus, intakeStatus, roleChangeStatus } from './render-status.js';
import { pendingDecision } from '../shared/decision-pending.js';

const line = (value, limit = 100) => clipWords(String(value ?? '').replace(/[\r\n\x00-\x1f\x7f]+/g, ' ').replace(/\s+/g,' ').trim(), limit);
const activeDelivery = new Set(['queued','claimed','running']);
import { ENDED as ended, notStarted, preparingRevision } from '../shared/run-status.js';
import { t } from '../i18n/index.js';
const attention = new Set(['blocked','awaiting_user','paused','limit_reached']);
const ENDED_STOP = new Set(['skipped', 'stopped_hard']);      // 사람 말 이름이 있는 상태(상태 코드를 보이지 않는다)
function currentDecision(items, run, project, deliveries = []) {
  return items.find(item => {
    if (item.info || item.here === false || !item.options?.length) return false;
    if (run) {
      if (item.runId !== run.id || (item.version != null && item.version !== run.version)) return false;
      if (item.deliveryId && !deliveries.some(d=>d.id===item.deliveryId && d.runId===run.id && d.version===run.version)) return false;
      const version = /:v(\d+)(?::|$)/.exec(item.id || '');
      return !version || Number(version[1]) === run.version;
    }
    return item.projectId === project?.id && !item.runId;
  });
}
// 전달이 어느 일인지의 id: 문구는 id로 고른다(진행 중·대기 중 문구가 따로 있다).
function roleId(d, run) {
  return d.kind === 'review' ? 'review' : d.kind === 'decision' ? 'decision'
    : d.kind === 'resource_plan' ? 'plan' : run.reviewerId && d.sessionId === run.reviewerId ? 'reviewing' : 'running';
}
// 지금 요청의 상태 이름 한 벌: 위쪽 안내와 「지금 이 작업」 배지가 같은 말을 쓴다.
export const requestLabel = (delivery, run) => t(`goals.strip.${delivery.status==='queued' ? 'queued' : 'role'}.${roleId(delivery,run)}`);
export function workStatusStrip(input = {}) {
  const result = stripOf(input);
  // 일부 결정 출처만 실패: 결정 목록 전체를 실패로 보지 않고 계산한 줄에 한 마디만 더한다.
  return result && input.decisionsPartial && !input.decisionsFailed && result.tone === 'normal' ? { ...result, tone: 'warning', text: `${result.text} · ${t('goals.strip.partial')}` } : result;
}
function stripOf({ state, view, selectedProject, selectedRun, intakeProject, activityProject, remoteOnly = false, decisions = [],
  decisionsFailed = false, apiIssue = false, sseIssue = false, receivedAt = null, now = Date.now(), programStopped = false,
  stopConfirmed = true, programExiting = false } = {}) {
  if (programStopped) return { tone:'warning', label:stopConfirmed?t('goals.strip.programStopped'):t('goals.strip.disconnected'), text: stopConfirmed ? t('goals.strip.restartServer') : t('goals.strip.checkServer') };
  if (programExiting || state?.lifecycle === 'draining') return { tone:'warning', label:t('goals.strip.draining'), text:t('goals.strip.draining.text') };
  if (apiIssue || sseIssue || (receivedAt !== null && now - receivedAt > 30000)) return { tone:'warning', label:t('goals.strip.connection'), text:t('goals.strip.connection.text') };
  if (remoteOnly && view === 'goals') return { tone:'normal', label:t('goals.strip.remote'), text:t('goals.strip.remote.text') };
  if (!state || !['goals','intake','activity'].includes(view)) return decisionsFailed ? {tone:'warning',label:t('goals.strip.listFailed'),text:t('goals.strip.listFailed.text')} : null;
  const projectId = view === 'intake' ? intakeProject : view === 'activity' ? activityProject : selectedProject;
  const selected = view === 'goals' && selectedRun ? (state.runs || []).find(r => r.id === selectedRun) : null;
  if (selectedRun && view === 'goals' && !selected) return { tone:'warning', label:t('goals.strip.missing'), text:t('goals.strip.missing.text') };
  const project = (state.projects || []).find(p => p.id === (selected?.projectId || projectId));
  const runs = (state.runs || []).filter(r => projectId === 'unassigned' ? !r.projectId : r.projectId === projectId);
  if (!selected && !project && projectId !== 'unassigned') return decisionsFailed ? {tone:'warning',label:t('goals.strip.listFailed'),text:t('goals.strip.listFailed.text')} : null;
  const deliveries = state.deliveries || [], sessions = state.sessions || [];
  const rank = r => notStarted(r) ? 2 : attention.has(r.status) && !pendingDecision(r,deliveries) ? 0 : ended.has(r.status) ? 3 : 1;      // 시작 전 목표는 도는 목표 뒤, 끝난 목표 앞
  const run = selected || [...runs].sort((a,b)=>rank(a)-rank(b) || (b.createdAt || 0)-(a.createdAt || 0))[0];
  const inIntake = view === 'intake';
  const projectName = line(project?.name || (projectId === 'unassigned' ? t('goals.strip.unassigned') : t('goals.strip.project')),40);
  if (run && (!inIntake || project?.intake?.status === 'confirmed')) {
    const mine = deliveries.filter(d=>d.runId===run.id && d.version===run.version);
    const pending = pendingDecision(run,mine);
    const status = goalStatus(run,{deliveries:mine,sessions});
    const title = goalNo(run) + line(run.goal || t('goals.strip.goalWord'),65);
    const action = decisionsFailed ? null : currentDecision(decisions,run,project,mine);
    const position = planText(planPosition(project, state.runs || []));
    const suffix = `${position ? `${position} · ` : ''}${t('goals.strip.suffix', title, projectName)}`;
    const failNote = decisionsFailed ? t('goals.strip.listFailed.note') : '';
    if (run.quietDeciding) return {tone:decisionsFailed?'warning':'normal',label:t('status.quietDeciding'),text:failNote+suffix};
    if (preparingRevision(run,mine)) return {tone:decisionsFailed?'warning':'normal',label:t('status.revising'),text:failNote+suffix};
    if (pending) return {tone:decisionsFailed?'warning':'normal',label:pending.status==='queued'?t('goals.strip.judgingQueued'):t('goals.strip.judging'),text:failNote+suffix};
    const warning = ['blocked','awaiting_user','limit_reached'].includes(run.status) || (run.status==='paused' && run.startedAt != null)
      || status?.tone==='stop';
    if (warning) {
      const label = run.status==='awaiting_user' ? t('goals.strip.yourDecision') : run.status==='limit_reached' ? t('goals.strip.limit')
        : run.status==='paused' ? t('goals.strip.paused') : ENDED_STOP.has(run.status) ? t(`goals.strip.ended.${run.status}`) : t('goals.strip.stopped');
      const resume = view==='goals' && project && run.projectId===projectId && run.status==='paused' && run.startedAt != null && Number.isSafeInteger(run.version)
        && Number.isFinite(receivedAt) && !decisionsFailed && !action && !['failed','running'].includes(run.connectionCheck)
        ? {runId:run.id,projectId,version:run.version} : null;
      return {tone:'warning',label,text:`${line(status?.reason || run.reason || t('goals.strip.needsCheck'))} ${failNote}${action ? t('goals.strip.do.inbox') : resume ? t('goals.strip.do.resume') : t('goals.strip.do.goal')} · ${suffix}`,decision:action || null,resume};
    }
    if (run.status==='completed') return {tone:decisionsFailed?'warning':'normal',label:t('goals.strip.completed'),text:failNote+t('goals.strip.completed.text', suffix)};
    if (run.status==='cancelled') return {tone:decisionsFailed?'warning':'normal',label:t('goals.strip.cancelled'),text:failNote+suffix};
    const latest = [...mine].filter(d=>activeDelivery.has(d.status)).sort((a,b)=>(b.createdAt||0)-(a.createdAt||0))[0];
    const label = run.status==='evaluating' ? t('goals.strip.evaluating') : run.connectionCheck === 'running' ? t('goals.strip.testing')
      : latest ? requestLabel(latest,run) : line(status?.label || t('goals.strip.checking'));
    const waitReason = latest?.status==='queued' ? line(status?.reason) : '';
    return {tone:decisionsFailed?'warning':'normal',label,text:`${waitReason ? waitReason+' · ' : ''}${failNote}${suffix}`};
  }

  if (!project) return null;
  if (project.completion?.status==='verified') return {tone:'normal',label:t('goals.strip.projectDone'),text:t('goals.strip.projectDone.text', projectName)};
  const status=roleChangeStatus(project) || intakeStatus(project,{runs:state.runs || []});
  const item=decisionsFailed ? null : currentDecision(decisions,null,project);
  if (status) {
    const warning=status.tone==='stop' || (status.tone==='wait' && Boolean(status.next));
    return {tone:warning||decisionsFailed?'warning':'normal',label:line(status.label),text:`${line(status.reason || status.next)} ${decisionsFailed?t('goals.strip.listFailed.note'):''}· ${projectName}`,decision:warning?item||null:null};
  }
  return {tone:decisionsFailed?'warning':'normal',label:t('goals.strip.project'),text:`${decisionsFailed?t('goals.strip.listFailed.note'):''}${t('goals.strip.projectCheck', projectName)}`};
}
