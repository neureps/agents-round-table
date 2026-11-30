import { ui } from '../ui.js';
import { api, toast } from '../shared/api.js';
import { pendingDecision } from '../shared/decision-pending.js';
import { refresh } from '../lib/bus.js';
import { t } from '../i18n/index.js';

let initialized=false, pending=false;
export function syncGoalTimer() {
  const box=document.querySelector('[data-goal-timer]');
  if(!box)return;
  const run=(ui.state?.runs || []).find(r=>r.id===box.dataset.goalTimer), info=ui.state?.runInfo?.[box.dataset.goalTimer];
  const output=box.querySelector('[data-goal-time-left]'), button=box.querySelector('[data-add-goal-time]'),reason=box.querySelector('[data-goal-time-reason]');
  const write=(el,value)=>{if(el && el.textContent!==value)el.textContent=value;};
  if(!run || !info || !Number.isFinite(info.elapsedMs) || !Number.isFinite(run.limits?.durationMs)) {
    write(output,t('goals.timer.unknown'));write(reason,t('shell.time.reason.state'));if(button)button.disabled=true;return;
  }
  const stopped=run.startedAt==null || run.pausedAt || ['paused','limit_reached','completed','cancelled','awaiting_user','blocked','skipped','stopped_hard'].includes(run.status);      // 사용자 대기 중에는 시간이 흐르지 않는다
  const elapsed=info.elapsedMs + (!stopped && ui.stateAt ? Math.max(0,Date.now()-ui.stateAt) : 0);
  const left=Math.max(0,Math.ceil((run.limits.durationMs-elapsed)/60000));
  const id=run.status==='completed'?'completed':run.status==='cancelled'?'cancelled':run.startedAt==null?'waiting':run.status==='limit_reached'?'limit':run.status==='blocked'?'blocked':run.status==='skipped'?'skipped':run.status==='stopped_hard'?'stopped':run.status==='pausing'?'pausing':run.pausedAt || run.status==='paused'?'paused':pendingDecision(run,ui.state.deliveries)?'judging':run.status==='awaiting_user'?'decision':'running';
  const label=t(`goals.timer.state.${id}`);
  const stale=!Number.isFinite(ui.stateAt) || Date.now()-ui.stateAt>30000 || Boolean(ui.apiIssue || ui.sseIssue);
  const cap=Math.max(run.limits.durationMs,elapsed)+1800000>86400000;
  const unavailable=ui.remoteOnly || ui.programStopped || ui.programExiting || !['ready','waiting_result','evaluating','waiting_review','monitoring','awaiting_user','paused','blocked','limit_reached'].includes(run.status);
  write(output,stale?t('goals.timer.unknown'):['completed','cancelled'].includes(run.status)?label:t('goals.timer.left',left,label));
  const why=stale?t('goals.timer.reason.recheck'):cap?t('shell.time.reason.max'):pending?t('goals.timer.reason.adding'):ui.remoteOnly?t('goals.timer.reason.remote'):ui.programStopped||ui.programExiting?t('goals.timer.reason.programStopped'):unavailable?t('goals.timer.reason.state',label):'';
  if(button){button.disabled=Boolean(why);button.title=why;button.setAttribute('aria-disabled',String(Boolean(why)));}      // 버튼을 막는 이유가 있으면 항상 같은 줄에 이유가 보인다
  write(reason,why);
}
export function setupGoalTimer() {
  if(initialized)return;initialized=true;
  setInterval(syncGoalTimer,1000);
  document.addEventListener('click',async event=>{
    const button=event.target.closest?.('[data-add-goal-time]');if(!button || button.disabled || pending)return;
    const box=button.closest('[data-goal-timer]');if(!box)return;
    pending=true;syncGoalTimer();
    try {
      const result=await api(`/runs/${encodeURIComponent(box.dataset.goalTimer)}/add-time`,{
        expectedVersion:Number(box.dataset.version),expectedDuration:Number(box.dataset.duration)});
      const adjusted=result.adjustment ? Math.ceil(result.adjustment/60000) : 0;
      toast(t('goals.timer.added',adjusted,['paused','blocked','limit_reached'].includes(result.status)));
      await refresh();
    } catch(error) {
      toast(error.message || t('goals.timer.failed'),true);
      if(error.status===409)try {await refresh();} catch {}
    }
    finally {pending=false;syncGoalTimer();}
  });
}
