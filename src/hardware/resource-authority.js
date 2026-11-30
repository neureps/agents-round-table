import path from 'node:path';
import { TaskResourceController } from './task-resources.js';
import { resourceRequest } from './resource-network.js';
import { check, hash, uuid, Fault } from '../core/util.js';
import { dataPaths } from '../core/paths.js';
import { readPrivateFileSync, writePrivateFileSync } from '../core/private-files.js';
import { isManagedTransport } from '../agents/providers/index.js';
import { m } from '../../public/i18n/index.js';

const KEY = 'remote-resource-authority-v1';
const empty = () => ({ resources: [], reservations: [] });
// Local provisioning only. Tokens never enter SQLite, events or status responses.
function privateJson(filename) { return JSON.parse(readPrivateFileSync(filename).text); }
const REVOKED = m('srvdevices.authority.revoked');
const UNREACHABLE_MS = 180000, REGISTER_INTERVAL_MS = 30000, AGENT_RETRY_MS = 30000, ended = new Set(['completed', 'cancelled', 'limit_reached']);

// Engine calls pump outside transactions, claim inside its durable dispatch
// claim, then authorize outside transactions BEFORE execute/adapter dispatch.
// A false authorize result MUST hold the delivery as uncertain, never retry it.
export class ResourceAuthority extends TaskResourceController {
  constructor({ manifestPath, request = resourceRequest, cacheMaxAgeMs = 5000, ...options }) {
    super(options);
    this.localScheduler = this.scheduler;
    this.manifestPath = manifestPath;
    this.request = request;
    this.cacheMaxAgeMs = cacheMaxAgeMs;
    this.freshAt = null;
    this.pumping = null;
    this.authorizing = new Set();
    this.scheduler = {
      snapshot: () => this.remote() ? this.state().snapshot : this.localScheduler.snapshot(),
      tick: () => this.remote() ? this.state().snapshot : this.localScheduler.tick(),
      reserve: (actor, reservation) => this.remote() ? this.reserveIntent(actor, reservation) : this.localScheduler.reserve(actor, reservation),
      finish: (actor, reservationId, completion) => this.remote()
        ? this.enqueue(actor, { action: 'finish', reservationId, completion })
        : this.localScheduler.finish(actor, reservationId, completion),
      cancel: (actor, reservationId) => this.remote()
        ? this.enqueue(actor, { action: 'cancel', reservationId })
        : this.localScheduler.cancel(actor, reservationId),
      honorEvent: (actor, reservationId, event, data) => this.remote()
        ? this.honorIntent(actor, reservationId, event, data)
        : this.localScheduler.honorEvent(actor, reservationId, event, data),
      start: (...args) => this.localScheduler.start(...args),
      register: (...args) => this.localScheduler.register(...args),
      recover: () => this.localScheduler.recover(),
      clockOffset: () => this.remote() ? this.state().clockOffset || 0 : 0,
    };
    // 공유 하드웨어 목록은 참여 기기에서도 주관 기기 스냅샷을 따른다
    this.sharedHardware.reader = this.scheduler;
  }
  remote() {
    const c = this.config();
    return c.enabled && c.hostNodeId !== this.nodeId;
  }
  state() { return this.store.get('meta', KEY) || { id: KEY, hubId: this.config().hostNodeId, snapshot: empty(), outbox: [], starts: {} }; }
  change(fn) {
    return this.store.transaction(() => {
      const s = this.state();
      const result = fn(s);
      this.store.put('meta', s);
      return result;
    });
  }
  connection(nativeId) {
    const manifest = privateJson(this.manifestPath);
    check(manifest.version === 1 && manifest.hubId === this.config().hostNodeId && manifest.agents && typeof manifest.agents === 'object', m('srvdevices.authority.needManifest'), 403);
    check(!manifest.agents[nativeId]?.revokedAt, REVOKED, 409);
    const file = manifest.agents[nativeId]?.credentialFile;
    check(typeof file === 'string' && file !== this.manifestPath, m('srvdevices.authority.separateCredential'), 403);
    const c = privateJson(file);
    check(
      c.kind === 'resource-agent'
        && c.hubId === manifest.hubId
        && c.nodeId === this.nodeId
        && c.nativeId === nativeId
        && typeof c.token === 'string'
        && c.token.length >= 32,
      m('srvdevices.authority.credentialMismatch'),
      403
    );
    return { url: manifest.url, fingerprint: manifest.fingerprint, token: c.token };
  }
  async authenticated(nativeId) {
    const connection = this.connection(nativeId);
    let identity;
    try {
      identity = await this.request(connection, { action: 'identity' });
    }
    catch (error) {
      if (error.status === 401 && this.isIssued(nativeId)) this.markRevoked(nativeId);
      else if (error.status === 401 && nativeId.startsWith('device:') && this.sameToken(nativeId, connection.token)) {
        // 지금 쓰는 기기 자격이 거절되면 주관 기기가 이 기기를 내보낸 것이다
        this.removedByHost = this.now();
      }
      throw error;
    }
    this.removedByHost = null;
    check(
      identity.hubId === this.config().hostNodeId
        && identity.actor?.kind === 'agent'
        && identity.actor.nodeId === this.nodeId
        && identity.actor.sessionId === nativeId,
      m('srvdevices.authority.identityMismatch'),
      403
    );
    return connection;
  }
  // 요청에 쓴 토큰이 지금 자격 파일의 토큰과 같은지. 재합류 직후 옛 토큰의 늦은 401이 도착해도 새 합류를 내보내진 것으로 보지 않는다.
  sameToken(nativeId, token) {
    try {
      return this.connection(nativeId).token === token;
    } catch {
      return false;
    }
  }
  // 주관 기기에 닿지 못한 채로 3분 넘게 지났으면 그 시작 시각(실패 한 번이나 시작 직후는 아니다), 아니면 null.
  unreachableSince() {
    return this.failingSince && this.now() - this.failingSince >= UNREACHABLE_MS ? this.failingSince : null;
  }
  // 합류 정보를 지울 때: 주관 기기 연결을 끄고, 쌓아 둔 의도·상태 사본을 비워 등록·pump가 더 이어지지 않게 한다.
  disconnect() {
    this.store.transaction(() => {
      this.store.put('meta', { id: 'task-resource-config', enabled: false, hostNodeId: null });
      this.clearHubState();
    });
    this.resetConnectionState();
  }
  // 주관 기기에서 받아 둔 상태 사본·보내지 못한 의도·시작 기록을 모두 비운다.
  clearHubState() {
    this.store.put('meta', { id: KEY, hubId: null, snapshot: empty(), outbox: [], starts: {} });
  }
  // 새 합류를 시작하거나 연결을 끊을 때: 이전 연결의 실패 기록·등록 기록을 지우고, 아직 끝나지 않은 pump의 결과는 버리게 한다.
  resetConnectionState() {
    this.pumpGeneration = (this.pumpGeneration || 0) + 1;
    Object.assign(this, { freshAt: null, registered: null, failingSince: null, removedByHost: null, credentialTried: new Map() });
  }
  ready() {
    if (this.closing) return false;
    return this.remote()
      ? this.freshAt !== null
      && this.now() - this.freshAt >= 0
      && this.now() - this.freshAt <= this.cacheMaxAgeMs
      && this.state().hubId === this.config().hostNodeId
      : super.ready();
  }
  // 자동 발급된 자격이 401로 거절되면 주관 기기가 폐기한 것이다. 표시해 두고 그 에이전트의 미처리 통보는 닫는다(자동으로 다시 받지 않는다).
  isIssued(nativeId) {
    try {
      return privateJson(this.manifestPath).agents?.[nativeId]?.issued === true;
    } catch {
      return false;
    }
  }
  markRevoked(nativeId) {
    const manifest = privateJson(this.manifestPath), entry = manifest.agents?.[nativeId];
    if (!entry || entry.revokedAt) return;
    writePrivateFileSync(this.manifestPath, { ...manifest, agents: { ...manifest.agents, [nativeId]: { ...entry, revokedAt: this.now() } } });
    this.change(s => {
      for (const o of s.outbox) if (o.nativeId === nativeId && o.status !== 'done') {
        o.status = 'done';
        o.failed = 'revoked';
      }
    });
    this.store.event('device.agent_credential.revoked_by_host', { agent: nativeId.slice(0, 8) }, this.now());
  }
  assertNotRevoked(nativeId) { if (this.isRevoked(nativeId)) throw new Fault(REVOKED, 409); }
  isRevoked(nativeId) {
    try {
      return Boolean(privateJson(this.manifestPath).agents?.[nativeId]?.revokedAt);
    } catch {
      return false;
    }
  }
  actor(session) {
    const actor = super.actor(session);
    if (this.remote()) this.connection(actor.sessionId);
    return actor;
  }
  async initialize() {
    await super.initialize();
    this.change(s => {
      for (const start of Object.values(s.starts)) if (['intent', 'sending', 'authorized'].includes(start.status)) start.status = 'uncertain';
    });
    this.freshAt = null;
  }
  // 호스트나 사용 여부를 바꾸려면 이 기기 에이전트의 열린 예약과 미확인 실행이 없어야 한다(다른 기기의 예약은 막지 않는다).
  // force는 주관 기기에 3분 넘게 닿지 못할 때만 이 검사를 건너뛴다.
  configure(input, { force = false } = {}) {
    const s = this.state();
    const open = ['queued', 'reserved', 'running', 'uncertain'];
    const lost = force && this.unreachableSince() !== null;
    if ((input.hostNodeId !== this.config().hostNodeId || !input.enabled) && !lost) {
      check(
        !s.outbox.some(o => o.status !== 'done')
          && !Object.values(s.starts).some(o => o.status !== 'settled')
          && !s.snapshot.reservations.some(r => r.nodeId === this.nodeId && open.includes(r.status)),
        m('srvdevices.authority.cleanFirst'),
        409
      );
    }
    this.skipOpenCheck = lost;
    let result;
    try {
      result = super.configure(input);
    } finally {
      this.skipOpenCheck = false;
    }
    if (s.hubId !== this.config().hostNodeId) {
      this.store.put('meta', { id: KEY, hubId: this.config().hostNodeId, snapshot: empty(), outbox: [], starts: {} });
      this.freshAt = null;
    }
    return result;
  }
  status() {
    const result = super.status();
    if (this.remote()) result.phase = this.ready() ? 'remote-ready' : 'remote-unavailable';
    return result;
  }
  enqueue(actor, input) {
    check(actor.nodeId === this.nodeId && actor.kind === 'agent', m('srvdevices.authority.actorMismatch'), 403);
    this.connection(actor.sessionId);
    const id = `intent:${hash(JSON.stringify([this.config().hostNodeId, actor.sessionId, input]))}`;
    return this.change(s => {
      let o = s.outbox.find(o => o.id === id);
      if (!o) {
        o = { id, nativeId: actor.sessionId, input, status: 'pending' };
        s.outbox.push(o);
      }
      return o;
    });
  }
  // 참여 기기의 약속 기반 통보. 같은 예약·같은 통보가 아직 처리되지 않았다면 새로 쌓지 않고, 확인 실패는 주관 기기의 기한에 맡긴다.
  honorIntent(actor, reservationId, event, data) {
    if (event === 'unconfirmed') return { id: reservationId, skipped: true };
    check(actor.nodeId === this.nodeId && actor.kind === 'agent', m('srvdevices.authority.actorMismatch'), 403);
    const pending = this.state().outbox.find(
      o => o.status !== 'done'
        && o.nativeId === actor.sessionId
        && o.input.action === 'honor'
        && o.input.reservationId === reservationId
        && o.input.event === event
        && o.input.data?.askId === data?.askId
    );
    if (pending) return pending;
    const earlier = this.state().outbox.filter(
      o => o.nativeId === actor.sessionId && o.input.action === 'honor' && o.input.reservationId === reservationId && o.input.event === event
    ).length;
    return this.enqueue(actor, { action: 'honor', reservationId, event, data, ...(earlier ? { again: earlier } : {}) });     // 이미 처리된 같은 통보를 다시 보내야 할 때만 새 항목
  }
  reserveIntent(actor, reservation) {
    check(
      Number.isSafeInteger(reservation.durationMs)
        && reservation.durationMs > 0
        && reservation.durationMs <= 7 * 86400000
        && Number.isSafeInteger(reservation.startAt)
        && reservation.startAt >= 0,
      m('srvdevices.authority.timeRange')
    );
    const o = this.enqueue(actor, { action: 'reserve', reservation });
    // An intent handle, never a grant or a locally fabricated hub cache entry.
    return { id: o.resultId || o.id, status: 'pending' };
  }
  stage(run, session, kind) {
    if (!this.remote()) return super.stage(run, session, kind);
    this.assertNotRevoked(session.nativeId);      // 주관 기기가 폐기한 에이전트는 목표를 막고 이유를 보여 준다
    check(this.ready(), m('srvdevices.authority.hostUnknown'), 409);
    if (run.resourcePlan?.usedBy) {
      const plan = run.resourcePlan;
      if (
        this.state().outbox.some(o => o.status !== 'done'
          && ['finish', 'cancel'].includes(o.input.action)
          && plan.reservationIds.includes(o.input.reservationId))
      )
        return 'waiting';
    }
    if (run.resourcePlan && !run.resourcePlan.usedBy) {
      const plan = run.resourcePlan, outbox = this.state().outbox;
      plan.reservationIds = plan.reservationIds.map(id => id.startsWith('intent:') ? outbox.find(o => o.id === id)?.resultId || id : id);
      this.store.put('runs', run);
      if (plan.reservationIds.some(id => id.startsWith('intent:'))) return 'waiting';
    }
    return super.stage(run, session, kind);
  }
  claim(run, delivery, session) {
    // Continuing under a promise-based reservation the agent already started needs no new start at the hub.
    if (!this.remote() || (run.resourcePlan?.scope === 'honor' && run.resourcePlan.usedBy)) return super.claim(run, delivery, session);
    check(this.stage(run, session, delivery.kind) === 'ready', m('srvdevices.authority.waitingGrant'), 409);
    const actor = this.actor(session), plan = run.resourcePlan;
    this.change(s => {
      check(!s.starts[delivery.id], m('srvdevices.authority.intentReuse'), 409);
      for (const id of plan.reservationIds) this.owned(s.snapshot.reservations.find(r => r.id === id), actor.sessionId);
      s.starts[delivery.id] = { executionId: delivery.id, nativeId: actor.sessionId, reservationIds: [...plan.reservationIds], status: 'intent' };
      plan.usedBy = delivery.id;
      delivery.resourceGate = {
        scope: plan.scope,
        reservationIds: [...plan.reservationIds],
        nodeId: this.nodeId,
        nativeId: actor.sessionId,
        executionId: delivery.id,
        ...(plan.execution ? { execution: plan.execution } : {})
      };
      this.store.put('runs', run);
      this.store.put('deliveries', delivery);
    });
  }
  owned(r, nativeId) { check(r?.nodeId === this.nodeId && r.sessionId === nativeId, m('srvdevices.authority.returnedOwner'), 403); }
  async authorize(delivery, session) {
    if (this.closing) return false;
    const task = this.authorizeOnce(delivery, session);
    this.authorizing.add(task);
    try {
      return await task;
    } finally {
      this.authorizing.delete(task);
    }
  }
  async authorizeOnce(delivery, session) {
    if (!this.remote() || delivery.resourceGate?.continuing) return true;
    check(!this.store.depth, m('srvdevices.authority.authorizeOutside'));
    const actor = this.actor(session), gate = delivery.resourceGate;
    const intent = this.change(s => {
      const i = s.starts[delivery.id];
      if (!i || i.status !== 'intent') return null;
      check(
        gate?.executionId === delivery.id
          && gate.nativeId === actor.sessionId
          && i.nativeId === actor.sessionId
          && JSON.stringify(gate.reservationIds) === JSON.stringify(i.reservationIds),
        m('srvdevices.authority.intentMismatch'),
        403
      );
      i.status = 'sending';
      return i;
    });
    if (!intent) return false;
    try {
      check(this.ready(), m('srvdevices.authority.hostOffline'), 409);
      const connection = await this.authenticated(actor.sessionId);
      for (const reservationId of intent.reservationIds) {
        check(!this.closing, m('srvdevices.authority.noStartClosing'));
        const result = await this.request(connection, { action: 'start', reservationId, executionId: delivery.id });
        this.owned(result.reservation, actor.sessionId);
        check(
          result.shouldStart === true
            && result.reservation.id === reservationId
            && result.reservation.executionId === delivery.id
            && result.reservation.status === 'running',
          m('srvdevices.authority.approvalUnclear'),
          409
        );
        this.change(s => {
          const index = s.snapshot.reservations.findIndex(r => r.id === reservationId);
          check(index >= 0, m('srvdevices.authority.noCache'));
          s.snapshot.reservations[index] = result.reservation;
        });
      }
      this.change(s => { s.starts[delivery.id].status = 'authorized'; });
      return true;
    } catch {
      this.change(s => { s.starts[delivery.id].status = 'uncertain'; });
      this.freshAt = null;
      return false;
    }
  }
  assertActive(delivery, session, options) {
    if (delivery.resourceGate?.scope === 'honor') return super.assertActive(delivery, session, options);
    if (this.remote()) {
      const start = this.state().starts[delivery.id], persisted = this.store.get('deliveries', delivery.id);
      const collecting = options?.requireJobCompletion === true
        && delivery.status === 'succeeded'
        && persisted?.status === 'succeeded'
        && Number.isSafeInteger(persisted.modelDispatchIntentAt)
        && persisted.modelDispatchIntentAt > 0
        && persisted.modelDispatchIntentAt === delivery.modelDispatchIntentAt
        && persisted.resourceGate?.executionId === delivery.id
        && persisted.resourceGate?.nativeId === session.nativeId;
      check(this.ready() && (start?.status === 'authorized' || (start?.status === 'uncertain' && collecting)), m('srvdevices.authority.needEvidence'), 409);
    }
    return super.assertActive(delivery, session, options);
  }
  cancel(run) {
    if (this.remote())
      this.change(s => {
        for (const o of s.outbox) if (o.input.action === 'reserve' && o.input.reservation.taskId === run.id && o.status !== 'done') o.cancelRequested = true;
      });
    return super.cancel(run);
  }
  async pump() {
    if (!this.remote() || this.closing) return;
    check(!this.store.depth, m('srvdevices.authority.pumpOutside'));
    if (this.pumping) return this.pumping;
    this.pumping = this.pumpOnce().finally(() => { this.pumping = null; });
    return this.pumping;
  }
  async close() {
    this.closing = true;
    if (this.pumping) await this.pumping;
    await Promise.allSettled([...this.authorizing]);
    if (this.remote()) await this.pumpOnce(true);
    this.freshAt = null;
  }
  // 참여 기기: 종료되지 않은 목표(일시정지 포함)에 묶인 에이전트가 예약 자격이 없으면 기기 자격으로 요청해 받는다. 거절(409)은 30초부터 최대 10분까지 백오프한다.
  // 실패하면 기존의 '주관 기기 자격 필요' 409가 그대로 남고, 같은 에이전트는 30초 뒤에 다시 시도한다. 주관 기기가 폐기한 자격은 다시 받지 않는다(manifest에 항목이 남아 있다).
  async ensureAgentCredentials(connection, manifest) {
    const generation = this.pumpGeneration || 0;
    this.credentialTried ||= new Map();
    const now = this.now(), live = new Set(this.store.all('runs').filter(r => !ended.has(r.status)).flatMap(r => [
      r.sessionId,
      r.workerId,
      r.reviewerId
    ]).filter(Boolean));
    for (const session of this.store.all('sessions')) {
      const nativeId = session.nativeId;
      if (this.closing || !isManagedTransport(session) || !uuid(nativeId) || !live.has(session.id)) continue;
      if (privateJson(this.manifestPath).agents?.[nativeId]) continue;
      const tried = this.credentialTried.get(nativeId);
      if (tried && now < tried.nextAt) continue;
      this.credentialTried.set(nativeId, { nextAt: now + AGENT_RETRY_MS, failures: tried?.failures || 0, reason: tried?.reason });
      try {
        const issued = await this.request(connection, { action: 'agent-credential', nativeId });
        if (generation !== (this.pumpGeneration || 0)) return;      // 지우는 도중 늦게 온 응답으로 고아 자격 파일을 남기지 않는다
        check(typeof issued?.token === 'string' && issued.token.length >= 32, m('srvdevices.authority.checkCredentialReply'), 403);
        const file = dataPaths(path.dirname(this.manifestPath)).resourceAgent(nativeId);
        writePrivateFileSync(file, { kind: 'resource-agent', hubId: manifest.hubId, nodeId: this.nodeId, nativeId, token: issued.token });
        // 요청을 기다리는 사이 다른 쪽(폐기 표시·합류)이 manifest를 바꿨을 수 있어, 쓰기 직전에 최신본을 다시 읽어 그 위에 더한다.
        const latest = privateJson(this.manifestPath);
        manifest = { ...latest, agents: { ...latest.agents, [nativeId]: { credentialFile: file, issued: true, issuedAt: now } } };
        writePrivateFileSync(this.manifestPath, manifest);
        this.store.event('device.agent_credential.received', { agent: nativeId.slice(0, 8) }, now);
        this.credentialTried.delete(nativeId);
      } catch (error) {
        // 거절(409: 수동 자격 공존·폐기 등)은 30초부터 최대 10분까지 간격을 두 배로 늘리고, 같은 이유의 실패 이벤트는 처음 한 번만 남긴다.
        const reason = String(error.message).slice(0, 200), failures = (tried?.failures || 0) + 1;
        const wait = error.status === 409 ? Math.min(AGENT_RETRY_MS * 2 ** (failures - 1), 600000) : AGENT_RETRY_MS;
        this.credentialTried.set(nativeId, { nextAt: now + wait, failures, reason });
        if (tried?.reason !== reason) this.store.event('device.agent_credential.failed', { agent: nativeId.slice(0, 8), reason }, now);
      }
    }
  }
  async pumpOnce(releaseOnly = false) {
    const generation = this.pumpGeneration || 0;      // 연결을 끊은 뒤(disconnect) 늦게 끝나는 결과는 버린다
    try {
      const manifest = privateJson(this.manifestPath);
      check(manifest.hubId === this.config().hostNodeId, m('srvdevices.authority.hostMismatch'));
      // A joined device registers and reports through its device credential; otherwise the first managed agent's credential is used as before.
      const deviceKey = `device:${this.nodeId}`, device = Boolean(manifest.agents?.[deviceKey]);
      const natives = device
        ? [deviceKey]
        : [...new Set(this.store.all('sessions').filter(s => isManagedTransport(s) && s.nativeId && manifest.agents?.[s.nativeId]).map(s => s.nativeId))];
      check(natives.length > 0, m('srvdevices.authority.noAgentCredential'));
      const sharedIds = Array.isArray(manifest.shared) ? new Set(manifest.shared) : null;
      if (!releaseOnly && !this.closing) {
        const connection = await this.authenticated(natives[0]);
        if (device) await this.ensureAgentCredentials(connection, manifest);
        // 하드웨어 등록은 목록이 바뀌었거나 마지막 등록 뒤 30초가 지났을 때만 보낸다(snapshot은 pump마다 그대로 받는다).
        // only hardware the owner chose to share
        const shared = (this.inventoryResult?.resources || []).filter(resource => !sharedIds || sharedIds.has(resource.localId));
        const digest = hash(JSON.stringify([natives[0], shared.map(r => [r.localId, r.kind, r.name, r.details])]));
        if (!this.registered || this.registered.digest !== digest || this.now() - this.registered.at >= REGISTER_INTERVAL_MS) {
          for (const resource of shared) {
            if (this.closing) break;
            const registered = await this.request(connection, { action: 'register', resource });
            check(
              registered.nodeId === this.nodeId && registered.localId === resource.localId && registered.kind === resource.kind,
              m('srvdevices.authority.registerMismatch'),
              403
            );
          }
          if (!this.closing) this.registered = { digest, at: this.now() };
        }
      }
      for (const o of this.state().outbox.filter(o => o.status !== 'done')) {
        if ((releaseOnly || this.closing) && !['finish', 'cancel'].includes(o.input.action)) continue;
        const connection = await this.authenticated(o.nativeId);
        if (this.closing && !['finish', 'cancel'].includes(o.input.action)) continue;
        let result;
        try {
          result = await this.request(connection, o.input);
        }
        catch (error) {
          // 주관 기기가 약속 기반 통보를 거절(403·404·409)하면 그 항목만 실패로 닫는다. 그렇지 않으면 뒤의 항목이 영원히 막힌다.
          if (o.input.action !== 'honor' || ![403, 404, 409].includes(error.status)) throw error;
          this.change(s => {
            const entry = s.outbox.find(e => e.id === o.id);
            entry.status = 'done';
            entry.failed = String(error.message).slice(0, 200);
          });
          this.store.event(
            'timetable.notify_failed',
            { reservationId: o.input.reservationId, event: o.input.event, reason: String(error.message).slice(0, 200) },
            this.now()
          );
          continue;
        }
        this.owned(result, o.nativeId);
        if (o.input.action === 'reserve') {
          const expected = o.input.reservation;
          check(
            result.requestId === expected.requestId && ['resourceId','taskId','purpose','startAt','durationMs'].every(k => result[k] === expected[k]),
            m('srvdevices.authority.reserveMismatch')
          );
          } else check(result.id === o.input.reservationId
            && (
              o.input.action === 'honor'
                ? true
                : o.input.action === 'cancel'
                ? result.status === 'cancelled'
                : result.executionId === o.input.completion.executionId
                && result.status === o.input.completion.outcome
            ),
        m('srvdevices.authority.returnMismatch'));
        this.change(s => {
          const entry = s.outbox.find(e => e.id === o.id);
          entry.status = 'done';
          entry.resultId = result.id;
        });
        if (this.state().outbox.find(e => e.id === o.id).cancelRequested)
          this.enqueue({ kind: 'agent', nodeId: this.nodeId, sessionId: o.nativeId }, { action: 'cancel', reservationId: result.id });
      }
      if (releaseOnly || this.closing) return;
      const connection = await this.authenticated(natives[0]);
      const snapshot = await this.request(connection, { action: 'snapshot' });
      if (generation !== (this.pumpGeneration || 0)) return;      // 연결을 끊은 뒤 늦게 온 옛 호스트의 상태는 저장하지 않는다
      check(Array.isArray(snapshot.resources) && Array.isArray(snapshot.reservations), m('srvdevices.authority.snapshotFormat'));
      // 주관 기기 시각 − 받을 때의 이 기기 시각
      const offset = Number.isFinite(snapshot.now) ? snapshot.now - this.now() : 0;
      const settled = (i, id) => snapshot.reservations.some(r => r.id === id && r.executionId === i.executionId && ['completed','failed'].includes(r.status));
      this.change(s => {
        s.snapshot = snapshot;
        s.clockOffset = offset;
        for (const i of Object.values(s.starts)) if (i.reservationIds.every(id => settled(i, id))) i.status = 'settled';
      });
      if (generation !== (this.pumpGeneration || 0)) return;
      this.freshAt = this.now();
      this.failingSince = null;
      if (device && sharedIds?.size) await this.observeUsage(connection, sharedIds);
    } catch {
      if (generation !== (this.pumpGeneration || 0)) return;
      // 연결이 끊겼다 돌아오면 바로 다시 등록한다
      this.freshAt = null;
      this.registered = null;
      this.failingSince ??= this.now();                  // 마지막 성공 뒤 처음 실패한 시각(성공하면 지운다)
    }
  }
  // Usage report for the timetable's unscheduled-use warning (GPU memory and utilisation only), at most every 30 seconds.
  async observeUsage(connection, sharedIds) {
    if (this.observing || this.now() - (this.lastObserveAt || 0) < 30000) return;
    this.observing = true;
    try {
      const fresh = await this.inventory(), usage = (
        fresh.observations?.gpus || []
      ).filter(g => sharedIds.has(g.localId)).map(g => ({ localId: g.localId, usedMemoryBytes: g.usedMemoryBytes, utilizationPercent: g.utilizationPercent }));
      this.lastObserveAt = this.now();
      if (usage.length) await this.request(connection, { action: 'observe', usage });
    } catch {} finally {
      this.observing = false;
    }
  }
}
