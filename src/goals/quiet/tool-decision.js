// 방해금지의 도구 요청 처리 한 곳: 판정 문맥(judgeBase)과 「판정 → 적용 → 기록」(quietApprove).
// Claude의 승인 도구(goals/agent-approvals.js)와 Codex 승격 요청(goals/quiet-approval-queue.js), 실행 뒤 감지(goals/quiet-policy.js)가 같은 것을 쓴다.
import os from 'node:os';
import { realpathSync } from 'node:fs';
import { gitUntracked } from '../../core/git-tracking.js';

// 판정기에 넘기는 기본 문맥. resolve:false이면 경로를 풀지 않는다(글자만 보는 사전 확인용).
export const judgeBase = (run, { resolve = true } = {}) => ({
  home: os.homedir(), tmpVar: os.tmpdir(), checkpoint: Boolean(run?.quietCheckpoint?.ref), untracked: gitUntracked, ...(resolve ? { realpath: p => realpathSync(p) } : {})
});

// 도구 요청 하나를 판정하고(quietToolDecision) 적용·기록(quietEnforceDecision, approval.quiet_decided 이벤트)한 뒤 판정을 돌려준다.
// 사용자에게 묻지 않는다. escalation: Codex의 샌드박스 밖 실행 승격 요청(안전·테스트 목록만으로 수락하지 않는다).
export async function quietApprove(engine, run, { tool, input, deliveryId = null, escalation = false }) {
  const decision = await engine.quietToolDecision(run, { tool, input, escalation });
  const current = engine.store.get('runs', run.id);
  engine.quietEnforceDecision(current || run, decision, { tool, input, deliveryId });
  engine.store.event('approval.quiet_decided', { runId: run.id, deliveryId, step: decision.step, allow: decision.allow, tool: String(tool).slice(0, 80) }, engine.now());
  return decision;
}
