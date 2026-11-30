import { referencesReleased } from '../goals/states.js';
import { reservationUsage } from '../hardware/reservation-query.js';
import { isPreparing } from '../goals/project-activity.js';
import { m, setMsg } from '../../public/i18n/index.js';
// Registration usage shared by removal and explicit intake assignment. No mutation or provider calls.
const LIVE = new Set(['queued', 'waiting_for_binding', 'claimed', 'running', 'uncertain']);
const ROLE_BUSY = new Set(['finishing', 'saving', 'rebinding', 'resuming', 'failed']);
export const projectFinished = project => project.completion?.status === 'verified' && project.autopilot?.done === true
  && !(project.intake?.goalChoices || []).some(c => ['proposed', 'starting'].includes(c.status));
export function sessionUsageBlockers(engine, session, { projectId = null, includeOwner = false, excludeProject = false } = {}) {
  const key = session.id, blockers = [];
  const add = (reason, projectId = null) => blockers.push(setMsg({ reason: null, projectId }, 'reason', reason));
  if (engine.intakeLeadClaims?.has(key) && engine.intakeLeadClaims.get(key) !== projectId) add(m('srvagents.agent.intakeBusy'));
  if (engine.draining) add(m('srvagents.agent.draining'));
  if (['working', 'unknown', 'approval_required', 'terminal'].includes(session.state)) add(m('srvagents.usage.finishFirst'));
  if (engine.running.has(key) || engine.replyChecks.has(key) || engine.recovering.has(key) || engine.editingSessions.has(key)) add(m('srvagents.usage.agentBusy'));
  if (['running', 'uncertain'].includes(session.connectionTest?.status)) add(m('srvagents.usage.openTest'));
  if (engine.store.where('deliveries', 'sessionId', key).some(d => LIVE.has(d.status))) add(m('srvagents.usage.openDelivery'));
  const reservation = reservationUsage(engine.resources, { sessionIds: [key, session.nativeId].filter(Boolean) });
  if (reservation.state === 'held') add(m('srvagents.usage.heldBooking'));
  if (reservation.state === 'unknown') add(m('srvagents.usage.unknownBooking'));
  for (const run of engine.store.all('runs')) {
    if ((!excludeProject || !projectId || run.projectId !== projectId) && !referencesReleased(run.status) && engine.runSessionIds(run).includes(key))
      add(m('srvagents.usage.openGoal'), run.projectId);
  }
  for (const project of engine.store.all('projects')) {
    if (excludeProject && project.id === projectId) continue;
    const intake = project.intake, roles = project.roles || {}, change = project.roleChange;
    const bindings = [intake?.lead?.sessionId, roles.leadSessionId, roles.agentSessionId, roles.workerSessionId, roles.reviewerSessionId];
    const finished = projectFinished(project);
    if (bindings.includes(key) && !finished) add(m('srvagents.usage.projectRoles'), project.id);
    if (ROLE_BUSY.has(change?.status) && (change.request?.worker?.sessionId === key || bindings.includes(key)))
      add(m('srvagents.usage.roleChange'), project.id);
    if (intake?.lead?.sessionId === key && isPreparing(engine, project.id)) add(m('srvagents.usage.preparing'), project.id);
  }
  if (includeOwner && session.createdFor && session.createdFor !== projectId) {
    const owner = engine.store.get('projects', session.createdFor);
    if (owner && !projectFinished(owner)) add(m('srvagents.usage.otherOwner'), owner.id);
  }
  return blockers;
}
