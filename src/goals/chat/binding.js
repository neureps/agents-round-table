// 프로젝트 대화의 대상 결정과 「보내는 순간 대상이 그대로인지」 확인(조건마다 이름을 붙였다).
import { reviveIfRestarted } from '../delivery/pipeline.js';
import { check, hash } from '../../core/util.js';
import { active, executionEnded } from '../states.js';
import { notStarted } from '../../../public/shared/run-status.js';
import { isPreparing } from '../project-activity.js';
import { isManagedCli } from '../../agents/providers/index.js';
import { m } from '../../../public/i18n/index.js';

export function chatSessionBinding(session) {
  return hash(JSON.stringify([session.mode || null, session.provider, session.transport, session.interface || null, session.connection || null, session.model || null, session.effort || null, session.authMode || null, session.cwd || null]));
}

// 총괄 대화는 프로젝트에 묶인다(결함 132: 끝나지 않은 목표가 둘 이상이면 대화가 거절됐다). 목표가 필요한 곳(문맥의 현재 목표, 지시를 적용할 목표)만
// 시작한 열린 목표에서 고른다: 도는 목표 → 사용자 결정을 기다리는 목표 → 그 밖(일시정지·막힘). 같은 순위에서는 가장 최근에 시작한 것. 시작 전 목표는 고르지 않는다.
const newest = runs => [...runs].sort((a, b) => (b.startedAt ?? 0) - (a.startedAt ?? 0) || (b.createdAt ?? 0) - (a.createdAt ?? 0))[0] ?? null;
export function chatRunOf(runs) {
  const open = runs.filter(run => !executionEnded(run.status) && !notStarted(run));
  return newest(open.filter(run => (active.has(run.status) || run.status === 'pausing') && run.status !== 'awaiting_user'))
    ?? newest(open.filter(run => run.status === 'awaiting_user')) ?? newest(open);
}

export const chatBinding = {
  // 대상 세션 결정 (coordinator 기본, worker 허용, reviewer 금지)
  // revive: 사용자가 보내는 길은 true — 재시작 표식만 있는 대상 세션을 되살려(session.reconnected, 새 instance) 그 세션으로 검사하고 전달 행을 만든다(결함 63). 화면 표시 같은 읽기 길은 false(쓰지 않는다).
  resolveProjectChatTarget(projectId, targetRole = 'coordinator', { revive = false } = {}) {
    const project = this.store.get('projects', projectId);
    check(project, m('srvcards.chat.noProject'), 404);
    if (targetRole === 'reviewer') {
      check(false, m('srvcards.chat.reviewerOnly'), 400);
    }
    check(['coordinator', 'worker'].includes(targetRole), m('srvcards.chat.badTarget'), 400);

    const runs = this.store.all('runs').filter(r => r.projectId === projectId);
    const activeRun = chatRunOf(runs);
    // 목표가 있으면 그 목표의 연결만 사용한다. 프로젝트에 저장된 이전 팀은 대체하지 않는다. 시작 전 목표만 있으면 에이전트만 그 목표에서 찾는다.
    const planned = activeRun ?? newest(runs.filter(r => !executionEnded(r.status)));
    const chatId = targetRole === 'coordinator' ? this.chatSessionIdFor(project) : null;      // 총괄과의 대화는 대화 전용 세션으로 한다(C4)
    const saved = targetRole === 'coordinator' ? (project.intake?.lead?.sessionId || project.roles?.leadSessionId || null)
      : (project.roles?.workerSessionId || project.roles?.agentSessionId || null);
    // 총괄과의 대화는 열린 목표가 없어도 이어진다: 저장된 총괄이 없으면 가장 최근 목표의 총괄에게 보낸다.
    const last = targetRole === 'coordinator' && !planned && !saved ? newest(runs.filter(r => this.store.get('sessions', this.decisionSession(r)))) : null;
    const sessionId = chatId ? chatId : planned ? (targetRole === 'coordinator' ? this.decisionSession(planned) : this.workSession(planned))
      : saved || (last ? this.decisionSession(last) : null);

    check(sessionId, m('srvcards.chat.noAgent'), 404);
    let session = this.store.get('sessions', sessionId);
    check(session, m('srvcards.chat.noAgent'), 404);
    if (revive) session = reviveIfRestarted(this, session);
    return { project, activeRun, sessionId, session, targetRole };
  },

  // 보내는 순간 대상이 그대로인가: 조건마다 이름을 붙였고, 앞 조건이 거짓이면 뒤 조건은 보지 않는다(순서가 곧 동작이다).
  // 대화 대상 역할의 구성 지문: 그 역할의 세션 id와 공급자·모델·추론 강도만 본다. 다른 역할의 세션 교체(reviewerSessionId·replaced 기록·생성 시각 등)는 이 대화의 대상을 바꾸지 않는다.
  chatRoleFingerprint(project, targetRole) {
    const spec = x => (x ? { provider: x.provider ?? null, model: x.model ?? null, effort: x.effort ?? null } : null), roles = project.roles || null;
    const mine = targetRole === 'worker' ? { id: roles?.workerSessionId ?? roles?.agentSessionId ?? null, spec: spec(roles?.worker) }
      : { id: project.intake?.lead?.sessionId ?? roles?.leadSessionId ?? null, spec: spec(roles?.lead), intake: spec(project.intake?.lead) };
    return hash(JSON.stringify(['v2', targetRole, mine]));
  },
  // 대상이 같은 것인데 재연결로 등록 세대(instance)만 새로 만들어진 경우, 전달의 묶음을 지금 세대로 맞춘다(설정·세션 id·앱 스레드가 같을 때만).
  chatRefreshInstance(delivery) {
    const binding = delivery?.binding;
    if (!binding) return false;
    const session = this.store.get('sessions', delivery.sessionId);
    if (!session || session.id !== binding.sessionId || session.instance === binding.instance || chatSessionBinding(session) !== binding.sessionFingerprint
      || (binding.nativeId && session.nativeId !== binding.nativeId)) return false;
    delivery.instance = session.instance;binding.instance = session.instance;this.store.put('deliveries', delivery);
    return true;
  },
  // 보내는 순간 대상이 그대로인가: 거짓인 첫 조건의 이름(없으면 null). 조건마다 이름을 붙였고, 앞 조건이 거짓이면 뒤 조건은 보지 않는다(순서가 곧 동작이다).
  chatBindingFailure(delivery) {
    const binding = delivery?.binding;
    if (!binding || binding.projectId !== delivery.projectId || binding.sessionId !== delivery.sessionId
      || binding.instance !== delivery.instance || binding.targetRole !== delivery.targetRole) return '전달에 적힌 묶음이 전달 자신과 맞는가';
    try {
      const { project, activeRun, sessionId, session } = this.resolveProjectChatTarget(delivery.projectId, delivery.targetRole);
      const conditions = [
        ['프로젝트가 멈추지 않았다(총괄과의 대화는 멈춘 프로젝트에서도 한다)', () => delivery.targetRole === 'coordinator' || (!project.paused && !project.autopilot?.stopped)],
        ['역할을 바꾸거나 접수 총괄을 다시 묶는 중이 아니다', () => !this.roleChangeBusy(project.id) && !this.intakeRebinding.has(project.id)],
        ['중지 세대가 같다', () => (project.stopGeneration || 0) === binding.stopGeneration],
        ['같은 세션·등록 세대다', () => sessionId === binding.sessionId && session.instance === binding.instance],
        ['앱 스레드(nativeId)가 같다', () => !binding.nativeId || session.nativeId === binding.nativeId],
        ['세션 설정(모드·공급자·모델·추론 강도 등)이 같다', () => chatSessionBinding(session) === binding.sessionFingerprint],
        ['역할 구성이 같다', () => binding.roleFingerprint === this.chatRoleFingerprint(project, delivery.targetRole)
          || binding.roleFingerprint === hash(JSON.stringify([project.roles || null, project.intake?.lead || null]))],      // 뒤의 것은 예전 형식으로 적힌 묶음
        ['관리 CLI 세션이다(앱 연결이 아니다)', () => isManagedCli(session)],
        ['열린 목표(없으면 없음)와 버전이 같다', () => delivery.targetRole === 'coordinator' || ((activeRun?.id ?? null) === binding.runId && (activeRun?.version ?? null) === binding.runVersion)]      // 총괄과의 대화는 프로젝트에 묶인다: 목표가 바뀌어도 보낸다(지시는 적용할 때 다시 확인한다)
      ];
      return conditions.find(([, holds]) => !holds())?.[0] ?? null;
    } catch { return '대상 에이전트를 찾을 수 없다'; }
  },
  chatBindingCurrent(delivery) { this.chatRefreshInstance(delivery);return this.chatBindingFailure(delivery) === null; },
  chatSessionPreparing(sessionId) {
    return this.store.all('projects').some(project => project.intake?.lead?.sessionId === sessionId
      && isPreparing(this, project.id));
  },
};
