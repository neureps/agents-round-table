import {runTimeReached} from './quiet-v2.js';
// 재시작 복구와 회신 복구를 다루는 메서드.
// 이 객체의 메서드는 Engine.prototype에 그대로 붙는다(this는 Engine). engine.js에서 옮기기만 했고 로직은 바꾸지 않았다.
import { check, directory } from '../core/util.js';
import { active, executionEnded } from './states.js';
import { transition } from './run-state.js';
import { isAppInterface, isCodexDesktop } from '../agents/providers/index.js';
import { m, setMsg } from '../../public/i18n/index.js';
import { canAutoResume } from './run-lifecycle.js';

const said = msg => ({ reason: String(msg), reasonMsg: msg });

export const recovery = {
  wakeContextRecovery() {
    this.store.transaction(() => {
      for (const delivery of this.store.where('deliveries', 'status', 'uncertain')) {
        const session = this.session(delivery.sessionId);
        if (isCodexDesktop(session)) {
          delivery.nextReplyCheckAt = 0;
          this.store.put('deliveries', delivery);
        }
      }
      for (const run of this.store.all('runs')) if (run.restartRecovery) {
        run.restartRecovery.nextCheckAt = 0;
        this.store.put('runs', run);
      }
      this.store.event('runtime.context_updated', { action: 'passive recovery checks only; no redelivery' }, this.now());
    });
  },
  async recoverHardware(key) {
    const delivery = this.store.get('deliveries', key), initial = this.run(delivery.runId), session = this.session(delivery.sessionId);
    check(
      ['uncertain', 'cancelled'].includes(delivery.status) && !delivery.modelDispatchIntentAt && delivery.resourceGate?.scope === 'managed-job',
      m('srverrors.recover.notUnconfirmed'),
      409
    );
    const record = await this.resources.inspectExecution(delivery);
    check(['completed', 'failed'].includes(record.state) && record.verification?.executionId === delivery.id, m('srverrors.recover.waitEnd'), 409);
    if (record.state === 'failed' || executionEnded(initial.status) || delivery.status === 'cancelled') {
      this.store.transaction(() => {
        const current = this.store.get('deliveries', key);
        check(['uncertain', 'cancelled'].includes(current.status) && !current.modelDispatchIntentAt, m('srverrors.recover.deliveryChanged'), 409);
        this.finish(key, { status: 'not_sent', ...said(m('srverrors.recover.endedNotSent')) });
      });
      return;
    }
    if (isAppInterface(session)) {
      const observed = await this.inspectApp(session);
      check(observed.nativeId === session.nativeId && observed.state === 'idle', m('srverrors.recover.appNotReady'), 409);
    }
    this.store.transaction(() => {
      const current = this.store.get('deliveries', key), run = this.run(initial.id), binding = this.session(session.id);
      check(
        ['uncertain', 'cancelled'].includes(current.status)
          && !current.modelDispatchIntentAt
          && run.version === delivery.version
          && binding.nativeId === delivery.resourceGate.nativeId
          && binding.instance === session.instance,
        m('srverrors.recover.bindingChanged'),
        409
      );
      if (executionEnded(run.status) || current.status === 'cancelled') {
        this.finish(key, { status: 'not_sent', ...said(m('srverrors.recover.userStopped')) });
        return;
      }
      current.hardwareExecution = delivery.hardwareExecution;
      current.hardwareResultReady = true;
      current.sentBody = delivery.sentBody;
      current.memoryBaseBody = delivery.memoryBaseBody ?? delivery.sentBody;
      current.instance = binding.instance;
      current.status = 'waiting_for_binding';
      current.resumeManagedExecution = true;
      binding.state = 'idle';
      if (!this.draining && this.resources.ready() && (active.has(run.status) || (run.status === 'blocked' && run.reason === delivery.reason))) {
        current.status = 'queued';
        transition(run, current.kind === 'review' ? 'waiting_review' : 'waiting_result');
        setMsg(run, 'reason', m('srverrors.recover.deliverResult'));
      }
      this.store.put('sessions', binding);
      this.store.put('deliveries', current);
      this.store.put('runs', run);
      this.store.event('resource.execution_recovered', { runId: run.id, deliveryId: key, action: 'verified existing result; no hardware replay' }, this.now());
    });
  },
  async restoreInterrupted(initial) {
    const sessions = this.runSessionIds(initial).map(key => this.session(key));
    const observations = await Promise.all(sessions.map(async session => {
      check(await directory(session.cwd) === initial.cwd, m('srverrors.recover.folderChanged'));
      const observed = await this.inspectApp(session);
      check(observed.nativeId === session.nativeId && ['idle', 'working'].includes(observed.state), m('srverrors.recover.agentUnknown'));
      return { session, observed };
    }));
    this.store.transaction(() => {
      const run = this.run(initial.id);
      if (this.draining || this.closed || run.status !== 'paused' || !canAutoResume(this.store.get('projects', run.projectId), run) || run.restartRecovery?.id !== initial.restartRecovery.id) return;
      this.closePause(run);      // 프로그램이 멈춰 있던 시간은 상한에서 뺀다
      if (run.startedAt !== null && runTimeReached(this,run)) {
        transition(run, 'limit_reached');
        setMsg(run, 'reason', m('srverrors.recover.timeLimit'));
        this.limitPause(run, this.now());
        run.restartRecovery = null;
        this.store.put('runs', run);
        this.store.event('run.limit', { runId: run.id }, this.now());
        return;
      }
      const pending = this.store.where('deliveries', 'status', 'uncertain').filter(d => d.runId === run.id && d.version === run.version);
      for (const { session, observed } of observations) {
        const binding = this.session(session.id);
        check(binding.instance === session.instance && binding.nativeId === session.nativeId, m('srverrors.recover.sessionChanged'));
        const ownsPending = pending.some(d => d.sessionId === session.id);
        check(observed.state === 'idle' || ownsPending, m('srverrors.recover.otherWork'));
        binding.state = ownsPending ? 'unknown' : 'idle';
        this.store.put('sessions', binding);
      }
      const previousStatus = run.restartRecovery.status;
      run.restartRecovery = null;
      if (pending.length) {
        run.recoveryDeliveryId = pending[0].id;
        transition(run, pending[0].kind === 'review' ? 'waiting_review' : pending[0].kind === 'decision' ? 'awaiting_user' : 'waiting_result');
        setMsg(run, 'reason', m('srverrors.recover.checking'));
        // The ordinary passive reply collector now owns recovery. No dispatch.
        for (const d of pending) {
          d.nextReplyCheckAt = 0;
          this.store.put('deliveries', d);
        }
        this.store.put('runs', run);
      } else if (previousStatus === 'monitoring') {
        transition(run, 'monitoring');
        setMsg(run, 'reason', m('srverrors.recover.monitorRestored'));
        this.store.put('runs', run);
      } else {
        this.store.put('runs', run);
        this.change(run.id, 'resume');
      }
      this.store.event('run.restart_recovered', { runId: run.id, pendingReplies: pending.length }, this.now());
    });
  },
  async recoverReply(key) {
    check(!this.draining && !this.closed, m('srverrors.app.waitingShutdown'), 409);
    const delivery = this.store.get('deliveries', key);
    const recoverable = d => d?.status === 'uncertain' || (d?.status === 'succeeded' && !d.result);
    check(recoverable(delivery), m('srverrors.recover.onlyUncertain'), 409);
    const run = this.run(delivery.runId), session = this.session(delivery.sessionId);
    check(!executionEnded(run.status) && run.version === delivery.version, m('srverrors.recover.oldVersion'), 409);
    check(!this.running.has(session.id) && !this.recovering.has(session.id), m('srverrors.recover.busy'), 409);
    this.recovering.add(session.id);
    try {
      let outcome;
      try {
        outcome = await this.adapters.recoverReply(session, delivery);
      } catch (error) {
        this.noteAppFault(session.id, error);
        throw error;
      }
      check(
        outcome.status === 'succeeded' && outcome.nativeId === session.nativeId && outcome.remoteTurnId && outcome.result,
        m('srverrors.recover.noReply'),
        409
      );
      return this.store.transaction(() => {
        check(!this.draining && !this.closed, m('srverrors.app.waitingShutdown'), 409);
        const current = this.store.get('deliveries', key), currentRun = this.run(run.id), binding = this.session(session.id);
        check(
          recoverable(current)
            && currentRun.status === run.status
            && currentRun.version === delivery.version
            && !executionEnded(currentRun.status)
            && binding.nativeId === session.nativeId
            && binding.instance === session.instance,
          m('srverrors.recover.stateChanged'),
          409
        );
        current.instance = binding.instance;
        current.evaluated = false;
        current.recovery = { at: this.now(), source: `${session.provider}-app`, nativeId: outcome.nativeId, turnId: outcome.remoteTurnId };
        this.store.put('deliveries', current);
        this.openPause(currentRun);
        transition(currentRun, 'paused');
        setMsg(currentRun, 'reason', m('srverrors.recover.replyRecovered'));
        currentRun.pendingEvaluation = key;
        this.store.put('runs', currentRun);
        this.finish(key, outcome);
        this.store.event('delivery.recovered', { deliveryId: key, runId: run.id, turnId: outcome.remoteTurnId }, this.now());
        return this.store.get('deliveries', key);
      });
    } finally {
      this.recovering.delete(session.id);
    }
  },
};
