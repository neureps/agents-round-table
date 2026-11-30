// 보류된 계획 다시 올리기와 멈춤 표시(방해금지).
// 총괄이 접근 부족을 이유로 계획을 보류(later)했는데 그 뒤 정책이 바뀌었거나(자율 정책 revision) 사용자 대화로 지시가 왔다면 그 이유는 사라졌을 수 있으므로 계획 항목을 다시 결정 루프에 올린다.
// 진행 중인 목표가 없고 보류된 계획만 남은 채 STALL_MS가 지나면 겉으로는 running이어도 멈춘 것이므로 quietStall로 표시한다(결정함·홈 카드가 보여 준다).
import { quietRunning } from '../quiet-v2.js';
import { executionEnded } from '../states.js';
import { GOAL_HARD_STATES } from '../quiet-v2.js';
import { IDLE } from '../../core/reason-codes.js';
import { m, setMsg } from '../../../public/i18n/index.js';
import { msgFields } from './labels.js';

export const STALL_MS = 10 * 60_000;
export const WAIT_REASON = '보류한 계획이 사용자 결정을 기다리는 중';      // 할 일이 없고 보류한 계획만 남아 있으면 방해금지는 이 이유로 쉰다(쉬는 동안은 tick이 비교·점검을 하지 않는다)
// 쉼 이유(idleReason) → { kind, text }. kind: rest(맡긴 일을 모두 끝냄) · idle(총괄이 지금 할 다음 일이 없다고 답함) · waiting(보류한 계획이 사용자 결정을 기다림) · stall(진짜 문제로 쉼). text는 사용자에게 보이는 문장(내부 이름 없음).
function idleClass(idleReason) {
  const reason = String(idleReason ?? ''), as = (kind, name) => ({ kind, msg: m(`srvquiet.rest.${name}`) });
  if (reason === IDLE.nothingLeft) return as('rest', 'nothingLeft');
  if (reason === WAIT_REASON) return as('waiting', 'wait');
  if (reason.startsWith(IDLE.nextGoalEmpty)) return as('idle', 'noNext');
  const faults = [[IDLE.noProgress, 'noProgress'], [IDLE.sameFailure, 'sameFailure'], [IDLE.recoveryLimit, 'recoveryLimit'],
    [IDLE.remainingCheckFailed, 'checkFailed'], [IDLE.remainingCheckDisputed, 'disputed']];
  const known = faults.find(([key]) => reason === key);
  if (known) return as('stall', known[1]);
  if (/앱 연결|연결 세션/.test(reason)) return as('stall', 'appSession');
  return as('stall', 'unknown');
}
export function classifyIdle(idleReason) {
  const { kind, msg } = idleClass(idleReason);
  return { kind, text: String(msg) };
}
export const quietDeferred = {
  // 방해금지가 idle(쉼)인 프로젝트: 이유가 있으면 STALL_MS 뒤 멈춤으로 표시한다(결정함·홈 카드). 다시 running이 되면 지운다.
  // 쉬는 표시(quietStall)가 바뀌어야 하는지 공유 행으로 판단하고, 바꿀 때만 최신 복사를 고쳐 쓴다(구조 개선 6번: 한가한 tick이 큰 프로젝트 행을 해석하지 않게).
  quietStallChange(project) {
    const q = project.quietMode, now = this.now();
    if (q?.enabled !== true) return project.quietStall ? p => { delete p.quietStall; } : null;
    if (q.state !== 'idle' || !q.idleReason) return project.quietStall && quietRunning(project) === false ? p => { delete p.quietStall; } : null;
    const stall = project.quietStall, { kind, msg } = idleClass(q.idleReason), text = String(msg), calm = kind !== 'stall';
    // 결함 61: 쉼의 종류를 가른다. 할 일이 없거나(rest) 다음 일이 지금 없거나(idle) 보류 계획이 결정을 기다리는(waiting) 쉼은 경고가 아니라 안내라 바로 보인다.
    // 진짜 문제로 쉰 것(연속 무진척·같은 실패 반복·복구 한도 등)만 경고(stall)이고, 10분 뒤에 보인다. 표시 글은 내부 이름 없이 앱이 정한 문장이다(총괄의 회신 원문은 쓰지 않는다).
    if (!stall) return p => { p.quietStall = { since: now, reason: text, reasonMsg: msg, shown: calm, kind }; };
    if (stall.kind !== kind || stall.reason !== text) return p => { const s = p.quietStall;s.kind = kind;setMsg(s, 'reason', msg);if (calm) s.shown = true; };
    if (!stall.shown && now - stall.since >= STALL_MS) return p => { p.quietStall.shown = true; };
    return null;
  },
  // 호출한 쪽이 가진 행(복사본)을 그 자리에서 고친다. tick은 공유 행을 쓰므로 quietStallCheck를 부른다.
  quietStallTick(project) {
    const change = this.quietStallChange(project);
    if (!change) return;
    change(project);this.store.put('projects', project);
  },
  quietStallCheck(peeked) {
    const change = this.quietStallChange(peeked);
    if (!change) return;
    const fresh = this.store.get('projects', peeked.id);
    if (!fresh) return;
    change(fresh);this.store.put('projects', fresh);
  },
  quietDeferredTick(project) {
    if (!quietRunning(project)) return;
    if (project.intake?.planDeferred && this.intakeCloseEmptyDeferral?.(project.id)) project = this.store.get('projects', project.id);      // 후보가 없는 보류 표시는 닫는다
    const intake = project.intake, deferred = intake?.planDeferred, now = this.now();
    const runs = this.store.all('runs').filter(r => r.projectId === project.id);
    const active = runs.some(r => !executionEnded(r.status) && !GOAL_HARD_STATES.includes(r.status) && r.status !== 'skipped');
    const busy = this.quietLoopJobs?.has(project.id) || Boolean(project.quietLoop?.itemId);
    let changed = false;
    if (deferred) {
      const revision = project.autonomyPolicy?.revision ?? 0;
      const chatAfter = this.store.hasDelivery({ projectId: project.id, kind: 'user_chat', after: deferred.at || 0 });      // 전달 전체를 읽지 않는다(매 tick 수백 ms를 쓰던 곳)
      const sinceRevision = revision > (deferred.policyRevision ?? revision), seen = deferred.reraised || {};
      if ((sinceRevision && seen.revision !== revision) || (chatAfter && !seen.chat)) {
        const handled = project.quietLoopHandled?.keys;
        if (handled) for (const key of Object.keys(handled)) if (key.includes(':plan')) delete handled[key];
        intake.planDeferred = { ...deferred, reraised: { revision: sinceRevision ? revision : seen.revision, chat: seen.chat || chatAfter } };
        this.store.event('project.quiet_plan_reraised', { projectId: project.id, policyRevision: revision, chat: chatAfter }, now);
        changed = true;
      }
    }
    const stalled = Boolean(deferred) && !active && !busy;
    if (stalled) {
      if (!project.quietStall) { project.quietStall = { since: now, ...msgFields('reason', m('srvquiet.rest.heldOnly')), shown: false, kind: 'waiting' };changed = true; }
      else if (project.quietStall.kind !== 'waiting') { project.quietStall.kind = 'waiting';changed = true; }      // 배포 전에 만들어진 표시도 같은 분류로 고친다
      else if (!project.quietStall.shown && now - project.quietStall.since >= STALL_MS) { project.quietStall.shown = true;changed = true; }
      // 멈춘 표시가 10분 넘게 이어지고 대신 결정 루프가 집을 항목도 없으면 쉰다: 계속 running으로 두면 10초마다 같은 점검만 되풀이한다.
      if (project.quietStall?.shown && project.quietStall.kind === 'waiting') {
        let items = null;try { items = this.collectDecisionsShared().items; } catch { /* 목록을 못 만들면 쉬지 않고 다음 tick에 다시 본다 */ }
        if (items && !this.quietLoopCandidates(project, items).length) {
          if (changed) this.store.put('projects', project);
          this.quietIdle(project.id, WAIT_REASON);
          return;
        }
      }
    } else if (project.quietStall) { delete project.quietStall;changed = true; }
    if (changed) this.store.put('projects', project);
  }
};
