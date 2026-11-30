// Stored legacy goals use sessionId for coordination; pair goals bind it explicitly.
export const decisionSession = run => run.coordinatorId || run.sessionId;
export const runSessionIds = run => [...new Set([run.sessionId, run.workerId, run.reviewerId, run.coordinatorId].filter(Boolean))];
