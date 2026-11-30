// 목표별 설정: 실행 허가 묻기, 총괄 위임, 리마인드.
import { m, setMsg } from '../../../public/i18n/index.js';
import { check, integer } from '../../core/util.js';
import { executionEnded } from '../states.js';
import { claudeApprovalFlow, isAppInterface, isCodexAppServer, isManagedTransport } from '../../agents/providers/index.js';

export const goalSettings = {
  // 실행 허가 요청을 결정함으로 올릴지(목표별 선택, 기본은 자동 거절). Roundtable이 직접 관리하는 Codex 앱 서버 에이전트만 지원한다.
  approvalsSupported(session) {
    const codexApp = isCodexAppServer(session);
    // Claude CLI: 파일을 고치는 관리 세션이고 승인 서버 주소가 있을 때(WO-12). 읽기 전용 세션은 묻지 않는다.
    const claudeCli = claudeApprovalFlow(session) && isManagedTransport(session) && session.mode === 'workspace-write'
      && Boolean(this.approvalEndpoint);
    return codexApp || claudeCli;
  },
  askApprovals(key, enabled) {
    check(typeof enabled === 'boolean', m('srvgoals.settings.approvalsBool'));
    return this.store.transaction(() => {
      const run = this.run(key);
      check(!executionEnded(run.status), m('srvgoals.common.goalEnded'), 409);
      check(!enabled || this.approvalsSupported(this.session(this.workSession(run))),
        m('srvgoals.create.approvalSupport'), 409);
      run.askApprovals = enabled;
      this.store.put('runs', run);
      this.store.event('run.approvals', { runId: key, enabled }, this.now());
      if (!enabled) this.approvals.declineRun(key, 'disabled');      // 끄면 대기 중인 요청은 바로 거절한다
      return run;
    });
  },
  delegation(key, enabled) {
    check(typeof enabled === 'boolean', m('srvgoals.settings.delegateBool'));
    return this.store.transaction(() => {
      const run = this.run(key);
      check(!executionEnded(run.status), m('srvgoals.common.goalEnded'), 409);
      run.delegateDecisions = enabled;
      // Revocation is immediate; an idle grant requests a fresh, explicitly delegated decision.
      if (
        enabled
          && run.status === 'awaiting_user'
          && !this.store.where('deliveries', 'runId', key).some(d => ['queued', 'claimed', 'running', 'uncertain'].includes(d.status))
      ) {
        run.decisionRequested = null;
        this.requestDecision(run);
      }
      this.store.put('runs', run);
      this.store.event('run.delegation', { runId: key, enabled }, this.now());
      return run;
    });
  },
  configureNudge(key, input = {}) {
    const run = this.run(key);
    check(run, m('srvgoals.settings.noGoal'), 404);
    check(!executionEnded(run.status), m('srvgoals.common.goalEnded'), 409);
    check(input && typeof input === 'object' && !Array.isArray(input), m('srvgoals.settings.nudge'));
    const now = this.now();
    run.nudge ??= { enabled: false, mode: 'idle', intervalMs: 15 * 60000, expiresAt: now + 120 * 60000, maxSends: 3, sends: 0, nextDue: now + 15 * 60000, lastDecision: String(m('srvgoals.settings.nudgeOff')), lastDecisionMsg: m('srvgoals.settings.nudgeOff') };
    if (input.enabled !== undefined) {
      check(typeof input.enabled === 'boolean', m('srvgoals.settings.nudgeBool'));
      run.nudge.enabled = input.enabled;
    }
    if (input.mode !== undefined) {
      check(['idle', 'periodic'].includes(input.mode), m('srvgoals.create.nudgeMode'));
      run.nudge.mode = input.mode;
    }
    if (input.intervalMinutes !== undefined) {
      run.nudge.intervalMs = integer(input.intervalMinutes, 15, 1, 1440) * 60000;
    }
    if (input.maxSends !== undefined) {
      run.nudge.maxSends = integer(input.maxSends, 3, 1, 30);
    }
    run.nudge.nextDue = now + (run.nudge.intervalMs || 15 * 60000);
    if (!run.nudge.enabled) {
      setMsg(run.nudge, 'lastDecision', m('srvgoals.settings.nudgeOff'));
    }
    this.store.put('runs', run);
    this.store.event('run.nudge_configured', { runId: run.id, nudge: { ...run.nudge } }, now);
    return run.nudge;
  },
};
