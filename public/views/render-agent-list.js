import { t } from '../i18n/index.js';
// 연결 경로의 코드 값. 화면 문구(sessions.js의 sessionRoute)와 판정(session-detail.js)이 같이 쓴다.
export const route = Object.freeze({ kind: s => s.connection==='app-server'?'server':s.interface==='app'&&s.transport==='managed'?'app':s.transport==='managed'?'managed':'mailbox' });
export const modelCallLabel = test => Number.isInteger(test?.modelCalls) && test.modelCalls >= 0
  ? t('agents.calls.count', test.modelCalls) : t('agents.calls.unknown');
export const displaySessions = state => [...(state?.sessions || []), ...(state?.archivedSessions || [])];
export function sessionProjects(sessionId, state) {
  const ids = new Set((state.runs || []).filter(r => !['completed', 'cancelled'].includes(r.status)
    && [r.sessionId, r.workerId, r.reviewerId, r.coordinatorId].includes(sessionId)).map(r => r.projectId));
  for (const p of state.projects || []) {
    const roles = p.roles || {}, keys = [p.intake?.lead?.sessionId, roles.leadSessionId, roles.agentSessionId, roles.workerSessionId, roles.reviewerSessionId];
    const finished = p.completion?.status === 'verified' && p.autopilot?.done && !(p.intake?.goalChoices || []).some(c => ['proposed', 'starting'].includes(c.status));
    if (!finished && keys.includes(sessionId)) ids.add(p.id);
    if (['finishing', 'saving', 'rebinding', 'resuming', 'failed'].includes(p.roleChange?.status)
      && p.roleChange.request?.worker?.sessionId === sessionId) ids.add(p.id);
  }
  return [...ids].map(id => ({ id, name: state.projects?.find(p => p.id === id)?.name || t('agents.goal.unfiled') }));
}
