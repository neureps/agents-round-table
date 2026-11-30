// 방해금지 v2 시험용 도우미. quietReady: 켜기 전제(정책·폴더·서로 다른 세 세션)를 갖춘 프로젝트로 만든다. forceQuiet: 전제 없이 상태만 직접 쓴다.
export function forceQuiet(store, projectId, { state = 'running', generation = 1, policyRevision = 1, enabled = true } = {}) {
  const project = store.get('projects', projectId);
  project.quietMode = { enabled, policyRevision, startedAt: 1, endedAt: enabled ? null : 2, state, idleReason: null, generation };
  store.put('projects', project);
  return project;
}
export async function quietReady(engine, store, projectId, { folder, worker = null, autopilot = true } = {}) {
  const lead = await engine.createSession({ provider: 'codex', cwd: folder, mode: 'read-only', role: 'coordinator' });
  const reviewer = await engine.createSession({ provider: 'codex', cwd: folder, mode: 'read-only', role: 'reviewer' });
  const actor = worker || await engine.createSession({ provider: 'codex', cwd: folder, mode: 'workspace-write', role: 'actor' });
  const project = store.get('projects', projectId);
  project.intake = { ...(project.intake || {}), status: 'confirmed', revision: 1, folder, spec: project.intake?.spec || {}, firstGoals: project.intake?.firstGoals || [],
    goalChoices: project.intake?.goalChoices || [], lead: { provider: 'codex', sessionId: lead.id } };
  const pick = s => ({ provider: s.provider, model: s.model ?? null, effort: s.effort ?? null });
  project.roles = { preset: 'lead', lead: pick(lead), worker: pick(actor), reviewer: pick(reviewer), leadSessionId: lead.id, workerSessionId: actor.id, reviewerSessionId: reviewer.id };
  project.autonomyPolicy = { revision: 1, updatedAt: 1, folder, leadMayDecide: [], mustAsk: [], tools: { writeInFolder: true, safeCommands: [], testCommands: [] },
    network: { grantIds: [] }, reviewRounds: 2, sameFailureLimit: 3 };
  if (autopilot) project.autopilot = { steps: 0, failures: 0, log: [], stopped: null, mode: 'step', generation: 1, budget: { rounds: 5, goals: 3, minutes: 360 }, budgetBase: { goals: 0, rounds: 0, at: engine.now() } };
  store.put('projects', project);
  return { lead, reviewer, worker: actor, project: store.get('projects', projectId) };
}

// 방해금지 작업을 돌리는 시험용 구동기: 작업 맵을 직접 보지 않고 engine.quietTickOnce / quietSettle만 쓴다.
//   guard: 가드 tick을 한가해질 때까지(최대 40번), settle: 대신 결정 루프 tick을 한가해질 때까지(최대 60번).
export function quietDrivers(engine) {
  return {
    guard: async () => { for (let i = 0; i < 40; i++) { engine.quietTickOnce({ loop: false });if (!(await engine.quietSettle())) return; } },
    settle: async () => { for (let i = 0; i < 60; i++) { engine.quietTickOnce({ guard: false });if (!(await engine.quietSettle())) return; } }
  };
}
