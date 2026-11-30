// 2) 연결 실패: 30초·2분·5분 대기 재시도 → 같은 역할로 재연결 → 새 세션 + 인계. 같은 세션은 1시간에 3회까지만. 재시작 뒤 단순 끊김은 곧바로 재연결한다.
import { inEnglish, storedText } from '../../../core/reply-language.js';
import { executionEnded } from '../../states.js';
import { cleanLine } from '../../../core/text.js';
import { BACKOFF_MS, HEAL_STEPS, AFTER_RECONNECT_MS, HOUR, EPISODES_PER_HOUR, RESTART_EPISODES_PER_HOUR, HEAL_RETESTS, APPROVAL_STALE_MS } from '../constants.js';
import { recordMsg, seatPart, errorPart } from '../labels.js';
import { m } from '../../../../public/i18n/index.js';
import { isAppInterface } from '../../../agents/providers/index.js';
import { IDLE } from '../../../core/reason-codes.js';
import { seatName } from '../../../core/reply-language.js';

export const quietRecoveryHeal = {
  // 복구 대상 세션: 프로젝트 역할 세션과, 열려 있는 목표가 실제로 쓰는 실행·리뷰 세션(목표가 역할과 다른 세션을 쓰는 경우도 같은 복구를 받는다).
  quietSeats(project) {
    const r = project.roles || {};
    const seats = [['lead', r.leadSessionId || project.intake?.lead?.sessionId], ['worker', r.workerSessionId || r.agentSessionId], ['reviewer', r.preset === 'pair' ? null : r.reviewerSessionId]];
    for (const run of this.store.all('runs')) {
      if (run.projectId !== project.id || executionEnded(run.status)) continue;
      seats.push(['worker', this.workSession(run)], ['reviewer', run.reviewerId]);
    }
    const seen = new Set();
    return seats.filter(([, sid]) => sid && !seen.has(sid) && seen.add(sid));
  },
  quietSessionBroken(session, runs) {
    return Boolean(session) && (session.state === 'disconnected'
      || (session.state === 'unknown' && !this.running.has(session.id) && !this.store.where('deliveries', 'sessionId', session.id).some(d => d.status === 'uncertain'))
      || runs.some(r => r.status === 'blocked' && r.connectionCheck === 'failed' && r.connectionFailedId && session.connectionTest?.id === r.connectionFailedId));
  },
  // 방해금지 중 approval_required로 2분 넘게 남은 세션은 사람이 기다리는 것이 아니라 거절 뒤 남은 상태다: 진행 중인 전달이 없으면 idle로 되돌린다(있으면 불확실 해소 경로가 맡는다).
  quietApprovalStaleTick(project) {
    for (const key of [...this.quietApprovalSeen.keys()]) if (!key.startsWith(`${project.id}:${project.quietMode.generation}:`)) { if (key.startsWith(`${project.id}:`)) this.quietApprovalSeen.delete(key); }
    const now = this.now(), open = ['queued', 'waiting_for_binding', 'claimed', 'running', 'uncertain'];
    for (const [seat, sessionId] of this.quietSeats(project)) {
      const session = this.store.get('sessions', sessionId);
      const key = `${project.id}:${project.quietMode.generation}:${sessionId}`;
      if (session?.state !== 'approval_required') { this.quietApprovalSeen.delete(key);continue; }
      if (this.running.has(sessionId) || this.store.where('deliveries', 'sessionId', sessionId).some(d => open.includes(d.status))) { this.quietApprovalSeen.delete(key);continue; }
      const seenKey = `${project.id}:${project.quietMode.generation}:${sessionId}`, since = this.quietApprovalSeen.get(seenKey) ?? now;
      this.quietApprovalSeen.set(seenKey, since);
      if (now - since < APPROVAL_STALE_MS) continue;
      this.quietApprovalSeen.delete(seenKey);
      session.state = 'idle';this.store.put('sessions', session);
      this.quietRecord(project, { kind: 'recovery', followUp: 'none', goalTitle: seatPart(seat), summary: recordMsg.approvalCleared(seat) });
    }
  },
  quietHealTick(project) {
    const runs = this.store.all('runs').filter(r => r.projectId === project.id && !executionEnded(r.status));
    for (const [seat, sessionId] of this.quietSeats(project)) {
      const session = this.store.get('sessions', sessionId), heal = project.quietHeal?.[sessionId];
      const broken = this.quietSessionBroken(session, runs);
      if (!broken) { if (heal?.stage !== undefined) this.updateHeal(project.id, sessionId, h => ({ episodes: h.episodes || [], restarts: h.restarts || [], replaced: h.replaced || [] }));continue; }      // 교체 이력은 지우지 않는다(D6: 1시간 한도가 다시 시작되지 않게)
      if (this.running.has(sessionId)) continue;
      this.guardJob(`heal:${sessionId}`, () => this.quietHealStep(project.id, seat, sessionId, project.quietMode.generation));
    }
  },
  updateHeal(projectId, sessionId, change) {
    const p = this.store.get('projects', projectId);
    if (!p) return null;
    p.quietHeal ||= {};
    p.quietHeal[sessionId] = change(p.quietHeal[sessionId] || {}) || p.quietHeal[sessionId];
    this.store.put('projects', p);
    return p.quietHeal[sessionId];
  },
  // 한도: 이 세션의 복구 회차(새로 시작한 횟수)와 새 세션으로 바꾼 횟수가 각각 1시간에 3회를 넘으면 그 역할을 쓰는 목표를 건너뛰고 쉰다(stage와 무관하게 검사).
  quietHealLimit(projectId, seat, sessionId, why) {
    const project = this.store.get('projects', projectId);
    this.quietRecord(project, { kind: 'recovery', followUp: 'resume', summary: recordMsg.healLimit(seat, why), goalTitle: seatPart(seat) });
    for (const run of this.store.all('runs').filter(r => r.projectId === projectId && !executionEnded(r.status) && this.runSessionIds(r).includes(sessionId))) this.quietLoopMarkRun(run.id, 'skipped', m('srvquiet.heal.skipRun', seatPart(seat)));      // 위 한도 기록이 이 일을 이미 적었다: 목표마다 같은 기록을 또 남기지 않는다(D14)
    this.updateHeal(projectId, sessionId, h => ({ episodes: h.episodes || [], restarts: h.restarts || [], replaced: h.replaced || [], stage: undefined, nextAt: this.now() + HOUR }));
    return this.quietIdle(projectId, IDLE.recoveryLimit);
  },
  async quietHealStep(projectId, seat, sessionId, generation) {
    const live = () => this.quietLive(projectId, generation), now = this.now();
    let heal = this.store.get('projects', projectId).quietHeal?.[sessionId] || {};
    const recent = (heal.episodes || []).filter(at => now - at < HOUR), replaced = (heal.replaced || []).filter(at => now - at < HOUR);
    const restartTimes = (heal.restarts || []).filter(at => now - at < HOUR);
    if (heal.stage === undefined) {      // 새 복구 회차
      if (recent.length >= EPISODES_PER_HOUR) return this.quietHealLimit(projectId, seat, sessionId, m('srvquiet.heal.episodes'));
      if (restartTimes.length >= RESTART_EPISODES_PER_HOUR) return this.quietHealLimit(projectId, seat, sessionId, m('srvquiet.heal.restarts'));
      // 서버 재시작으로 멈춘 목표(restartRecovery)의 세션이 끊겨 있으면 연결 테스트 실패가 아니라 재시작 모양이다: 기다리지 않고 첫 단계에서 곧바로 재연결한다.
      const own = this.store.all('runs').filter(r => r.projectId === projectId && !executionEnded(r.status) && this.runSessionIds(r).includes(sessionId)), session0 = this.store.get('sessions', sessionId);
      const restarted = session0?.state === 'disconnected' && !session0.connectionIssue && !own.some(r => r.connectionCheck === 'failed');      // 단순 끊김(재시작·앱 종료 등)은 목표 상태와 무관하게 첫 단계에서 곧바로 재연결한다. 연결 문제 기록이나 연결 테스트 실패가 있으면 기존 순서.
      // 서버 재시작 모양의 재연결(배포·재시작 때마다 한 번)은 연결 실패가 아니므로 1시간 3회 한도(episodes)에 세지 않고 따로 센다(restarts, 한도는 훨씬 높다). 재시작이 몰려도 방해금지가 「복구 한도」로 쉬지 않는다.
      this.updateHeal(projectId, sessionId, () => ({ episodes: restarted ? recent : [...recent, now], restarts: restarted ? [...restartTimes, now] : restartTimes, replaced, stage: 0, nextAt: restarted ? now : now + BACKOFF_MS[0], startedAt: now, ...(restarted ? { fast: true } : {}) }));
      return;
    }
    if (now < (heal.nextAt || 0)) return;
    const step = heal.fast && heal.stage === 0 ? 'reconnect' : HEAL_STEPS[Math.min(heal.stage, HEAL_STEPS.length - 1)], project = this.store.get('projects', projectId);
    const runs = this.store.all('runs').filter(r => r.projectId === projectId && !executionEnded(r.status) && this.runSessionIds(r).includes(sessionId));
    const advance = () => this.updateHeal(projectId, sessionId, h => ({ ...h, stage: h.stage + 1, nextAt: this.now() + (BACKOFF_MS[h.stage + 1] ?? AFTER_RECONNECT_MS) }));
    const resumeAll = () => { for (const r of runs) if (['blocked', 'paused'].includes(this.store.get('runs', r.id)?.status)) this.quietResumeRun(projectId, r.id); };
    if (step === 'retest') {
      advance();
      this.quietRecord(project, { kind: 'retry', summary: recordMsg.retest(seat, heal.stage), goalTitle: seatPart(seat) });
      resumeAll();
    } else if (step === 'reconnect') {
      advance();
      let note = m('srvquiet.heal.reconnect');
      let failed = false;
      try { await this.reconnect(sessionId, { by: 'quiet' }); } catch (error) { failed = true;note = m('srvquiet.heal.reconnectFailed', note, errorPart(error, 100)); }
      if (!live()) return;
      this.quietRecord(this.store.get('projects', projectId), { kind: 'recovery', summary: note, goalTitle: seatPart(seat) });
      if (!(heal.fast && (failed || this.store.get('sessions', sessionId)?.state === 'disconnected'))) resumeAll();      // 재시작 모양에서는 재연결이 성공한 뒤에만 재개한다(백오프를 쌓지 않는다)
    } else {
      // 교체: 만들기 전에 시도 횟수와 다음 시각을 먼저 올린다(실패해도 무한 재시도하지 않는다). 1시간에 3회를 넘으면 한도.
      const seatKey = `seat:${seat}`, seatTimes = (this.store.get('projects', projectId).quietHeal?.[seatKey]?.replaced || []).filter(at => now - at < HOUR);
      if (replaced.length >= EPISODES_PER_HOUR || seatTimes.length >= EPISODES_PER_HOUR) return this.quietHealLimit(projectId, seat, sessionId, m('srvquiet.heal.replacements'));
      this.updateHeal(projectId, sessionId, h => ({ ...h, replaced: [...replaced, now], nextAt: now + AFTER_RECONNECT_MS }));
      this.updateHeal(projectId, seatKey, () => ({ replaced: [...seatTimes, now] }));      // 새 세션으로 바뀌어도 이 역할의 교체 횟수는 이어서 센다
      try { await this.quietReplaceSession(projectId, seat, sessionId, runs, live); }
      catch (error) { this.quietRecord(this.store.get('projects', projectId), { kind: 'recovery', summary: recordMsg.replaceFailed(seat, error.message), goalTitle: seatPart(seat) }); }
    }
  },
  // 새 세션: 같은 역할·모델·추론 강도·읽기 전용 여부로 만들고 프로젝트와 목표의 연결을 바꾼 뒤 인계 요약을 다음 첫 요청에 붙인다.
  async quietReplaceSession(projectId, seat, oldId, runs, live) {
    const old = this.store.get('sessions', oldId);
    if (!old) return;
    const fresh = await this.createSession({ provider: old.provider, model: old.model ?? undefined, effort: old.effort ?? undefined, cwd: old.cwd, mode: old.mode,
      role: old.role, name: `${old.name || seat} (${seatName(this.store.get('projects', projectId), 'recovered')})`, interface: isAppInterface(old) ? undefined : old.interface, language: old.language });
    if (!live()) {      // 만드는 사이 방해금지가 바뀌었다: 고아 세션을 남기지 않는다
      try { const extra = this.store.get('sessions', fresh.id);this.deleteSession(fresh.id, { confirm: true, instance: extra.instance, name: extra.name }, { by: 'quiet' }); } catch { /* 연결되지 않았으므로 남아도 무해하다 */ }
      return;
    }
    const project = this.store.get('projects', projectId), roles = project.roles || {};
    for (const key of ['leadSessionId', 'workerSessionId', 'agentSessionId', 'reviewerSessionId']) if (roles[key] === oldId) roles[key] = fresh.id;
    if (project.intake?.lead?.sessionId === oldId) project.intake.lead.sessionId = fresh.id;
    delete project.quietHeal?.[oldId];
    this.store.put('projects', project);
    for (const run of runs) {
      const cur = this.store.get('runs', run.id);
      for (const key of ['sessionId', 'workerId', 'reviewerId', 'coordinatorId']) if (cur[key] === oldId) cur[key] = fresh.id;
      const last = (cur.criteria || []).filter(c => c.status !== 'passed').map(c => c.label).join(', ');
      const english = `[Quiet Mode · handoff to a new agent]\nThe previous agent could not be recovered, so a new agent continues.\nGoal: ${cleanLine(cur.goal, 300)}\nLast result: ${cleanLine(cur.lastResult || '(none)', 800)}\nRemaining work: ${cleanLine((cur.criteria || []).filter(c => c.status !== 'passed').map(c => storedText(project, c, 'label')).join(', ') || '(none)', 400)}`;
      cur.handoff = { ...(cur.handoff || {}), brief: inEnglish(project) ? english : `[방해금지 · 새 에이전트 인계]\n이전 에이전트를 복구하지 못해 새 에이전트에서 이어 갑니다.\n목표: ${cleanLine(cur.goal, 300)}\n마지막 결과: ${cleanLine(cur.lastResult || '(없음)', 800)}\n남은 일: ${cleanLine(last || '(없음)', 400)}`,
        pendingFor: [...new Set([...(cur.handoff?.pendingFor || []), fresh.id])] };
      this.store.put('runs', cur);
    }
    this.quietRecord(this.store.get('projects', projectId), { kind: 'recovery', summary: recordMsg.replaced(seat), goalTitle: seatPart(seat) });
    for (const run of runs) if (['blocked', 'paused'].includes(this.store.get('runs', run.id)?.status)) this.quietResumeRun(projectId, run.id);
  },
};
