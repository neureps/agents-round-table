import { createSecureContext } from 'node:tls';
import { X509Certificate } from 'node:crypto';
import { startResourceServer } from './resource-network.js';
import { lanAddress } from '../core/tls.js';
import { check, hash, secret, uuid } from '../core/util.js';
import { dataPaths } from '../core/paths.js';
import { readPrivateFile, writePrivateFile } from '../core/private-files.js';
import { defaultPort } from '../core/ports.js';
import { m, setMsg } from '../../public/i18n/index.js';

const SETTINGS_LIMIT = 1048576;      // 설정·자격·인증서 파일의 크기 상한(1MiB)
const AGENT_LIMIT = 32, ISSUE_PER_MINUTE = 5, REGISTRY = 'agent-credentials-v1';
// 같은 에이전트(nodeId+sessionId)에 수동 자격과 자동 발급(issued) 자격이 함께 있으면 안 된다(두 방식은 함께 쓰지 않는다).
function checkNoMixedCredentials(credentials) {
  const kinds = new Map();
  for (const c of credentials) {
    const key = `${c.actor?.nodeId}\0${c.actor?.sessionId}`, kind = c.issued === true ? 'issued' : 'manual';
    check(!kinds.has(key) || kinds.get(key) === kind, m('srvdevices.host.mixedCredentials', String(c.actor?.sessionId).slice(0, 8)), 409);
    kinds.set(key, kind);
  }
}
const live = snapshot => snapshot.reservations.some(r => ['queued', 'reserved', 'running', 'uncertain'].includes(r.status));

// Explicit private TLS hosting for the selected authority. This endpoint has
// agent reservation permissions only; no model, command or remote execution API.
export class ResourceHost {
  constructor({ authority, dataDir, start = startResourceServer, now = Date.now }) {
    this.now = now;
    this.issued = new Map();
    this.contact = new Map();
    this.startedAt = null;
    this.authority = authority;
    this.filename = dataPaths(dataDir).resourceServer;
    this.credentialsFile = dataPaths(dataDir).resourceCredentials;
    this.start = start;
    this.config = { enabled: false };
    this.phase = 'disabled';
    this.runtime = null;
    this.pending = Promise.resolve();
    this.decisionRelay = null;
  }
  // 그 기기의 기기 자격·에이전트 자격으로 마지막 인증 요청이 온 시각(메모리, 비밀 아님). 없으면 null.
  lastContact(nodeId) { return this.contact.get(nodeId) ?? null; }
  selected() {
    const c = this.authority.config();
    return c.enabled && c.hostNodeId === this.authority.nodeId;
  }
  status() {
    return {
      phase: this.phase,
      enabled: this.config.enabled,
      active: Boolean(this.runtime),
      ...(this.runtime ? { host: this.config.host, port: this.runtime.port, fingerprint: this.fingerprint, credentialCount: this.credentialCount } : {}),
      error: this.error || null,
      ...(this.error && this.errorMsg ? { errorMsg: this.errorMsg } : {})
    };
  }
  serialize(fn) {
    const next = this.pending.then(fn);
    this.pending = next.catch(() => {});
    return next;
  }
  async prepare(input) {
    check(
      input
        && typeof input.enabled === 'boolean'
        && Object.keys(input).every(k => ['enabled','host','port','certPath','keyPath','credentialsPath'].includes(k)),
      m('srvdevices.host.checkSettings')
    );
    if (!input.enabled) return { config: { enabled: false } };
    const config = {
      enabled: true,
      host: input.host || '127.0.0.1',
      port: input.port ?? defaultPort('resource'),
      certPath: input.certPath,
      keyPath: input.keyPath,
      credentialsPath: input.credentialsPath
    };
    check((/^\d{1,3}(\.\d{1,3}){3}$/.test(config.host) && lanAddress(config.host)) || config.host === '0.0.0.0', m('srvdevices.host.numericPrivate'));
    check(Number.isInteger(config.port) && (config.port === 0 || (config.port >= 1024 && config.port <= 65535)), m('srvdevices.host.portRange'));
    const [{ buffer: cert },{ buffer: key },{ text: raw }] = await Promise.all([
      readPrivateFile(config.certPath,{maxBytes:SETTINGS_LIMIT,privateOnly:false}),
      readPrivateFile(config.keyPath,{maxBytes:SETTINGS_LIMIT}),
      readPrivateFile(config.credentialsPath,{maxBytes:SETTINGS_LIMIT})
    ]);
    createSecureContext({ cert, key, minVersion: 'TLSv1.2' });
    const certificate = new X509Certificate(cert);
    check(Date.parse(certificate.validFrom) <= Date.now() && Date.parse(certificate.validTo) > Date.now(), m('srvdevices.host.certValidity'));
    const grants = JSON.parse(raw);
    check(
      grants.hubId === this.authority.nodeId && Array.isArray(grants.credentials) && grants.credentials.length > 0 && grants.credentials.length <= 1000,
      m('srvdevices.host.needCredentialList')
    );
    const seen = new Set();
    checkNoMixedCredentials(grants.credentials);
    for (const c of grants.credentials) {
      check(
        c
          && Object.keys(c).every(k => ['tokenHash','actor','issued'].includes(k))
          && (c.issued === undefined || (c.issued === true && uuid(c.actor?.sessionId)))
          && /^[a-f0-9]{64}$/.test(c.tokenHash)
          && !seen.has(c.tokenHash),
        m('srvdevices.host.distinctTokens')
      );
      this.authority.localScheduler.agent(c.actor);
      seen.add(c.tokenHash);
      check(Object.keys(c.actor).every(k => ['kind','nodeId','sessionId'].includes(k)), m('srvdevices.host.principalFields'));
    }
    return { config, cert, key, credentials: grants.credentials, scopeHash: hash(JSON.stringify(grants)), fingerprint: hash(certificate.raw) };
  }
  save(config) { return writePrivateFile(this.filename, config); }
  async stop() {
    const runtime = this.runtime;
    this.runtime = null;
    if (runtime) await runtime.close();
  }
  async activate(prepared, { persist = true } = {}) {
    this.config = prepared.config;
    this.error = null;
    if (!prepared.config.enabled) {
      this.phase = 'disabled';
      return;
    }
    if (!this.selected()) {
      this.phase = 'other-hub';
      return;
    }
    const runtime = await this.start({
      scheduler: this.authority.localScheduler,
      hubId: this.authority.nodeId,
      host: prepared.config.host,
      port: prepared.config.port,
      cert: prepared.cert,
      key: prepared.key,
      credentials: prepared.credentials,
      decisionRelay: this.decisionRelay,
      shared: this.authority.sharedHardware,
      issuer: (device, nativeId) => this.issueAgentCredential(device, nativeId),
      onRequest: actor => this.contact.set(actor.nodeId, this.now())
    });
    this.startedAt = this.now();
    this.cert = prepared.cert;
    this.key = prepared.key;
    this.runtime = runtime;
    this.config = { ...prepared.config, port: runtime.port };
    this.fingerprint = prepared.fingerprint;
    this.credentialCount = prepared.credentials.length;
    this.scopeHash = prepared.scopeHash;
    this.phase = 'ready';
    if (persist) await this.save(this.config);
  }
  // 서버를 다시 켜지 않고 설정에 저장된 인증서·키 경로만 바꾼다(새 인증서를 임시 이름으로 켠 뒤 정식 이름으로 확정할 때).
  adoptPaths({ certPath, keyPath }) {
    return this.serialize(async () => {
      check(this.config.enabled, m('srvdevices.host.off'), 409);
      this.config = { ...this.config, certPath, keyPath };
      await this.save(this.config);
    });
  }
  restore() {
    return this.serialize(async () => {
      try {
        const config = JSON.parse((await readPrivateFile(this.filename,{maxBytes:SETTINGS_LIMIT})).text);
        await this.activate(await this.prepare(config));
      }
      catch (error) {
        await this.stop();
        if (error.code === 'ENOENT') {
          this.phase = 'disabled';
          this.config = {enabled:false};
        } else {
          this.phase = 'error';
          setMsg(this, 'error', m('srvdevices.host.localFailed'));
        }
      }
      return this.status();
    });
  }
  configure(input) {
    return this.serialize(async () => {
      const prepared = await this.prepare(input);
      if (prepared.config.enabled) check(this.selected(), m('srvdevices.host.onlySelected'), 409);
      const occupied = live(this.authority.localScheduler.snapshot());
      if (occupied)
        check(
          this.runtime
            && prepared.config.enabled
            && prepared.config.host === this.config.host
            && prepared.config.port === this.runtime.port
            && prepared.scopeHash === this.scopeHash,
          m('srvdevices.host.keepScope'),
          409
        );
      const previous = this.config;
      await this.stop();
      try {
        await this.activate(prepared);
        if (!prepared.config.enabled) await this.save(this.config);
      }
      catch (error) {
        await this.stop();
        try {
          await this.activate(await this.prepare(previous));
        } catch {
          this.phase = 'error';
        }
        setMsg(this, 'error', m('srvdevices.host.applyFailed'));
        throw error;
      }
      return this.status();
    });
  }
  // 합류 승인(기기 자격)과 에이전트 자격 발급(issued)이 같은 경로로 자격 파일과 실행 중 서버에 자격을 하나 더한다. 서버는 다시 시작하지 않는다.
  addCredential(entry) {
    return this.serialize(async () => {
      check(this.runtime && this.selected(), m('srvdevices.host.needServerForCredential'), 409);
      const issued = entry?.issued === true;
      check(
        /^[a-f0-9]{64}$/.test(entry?.tokenHash) && (issued ? uuid(entry.actor?.sessionId) : entry.actor?.sessionId === `device:${entry.actor?.nodeId}`),
        issued ? m('srvdevices.host.nativeIdUuid') : m('srvdevices.host.deviceCredentialOnly')
      );
      const grants = JSON.parse((await readPrivateFile(this.config.credentialsPath,{maxBytes:SETTINGS_LIMIT})).text);
      check(grants.hubId === this.authority.nodeId && Array.isArray(grants.credentials) && grants.credentials.length < 1000, m('srvdevices.host.checkCredentialList'));
      const same = c => c.actor?.nodeId === entry.actor.nodeId && c.actor?.sessionId === entry.actor.sessionId;
      check(!grants.credentials.some(c => c.tokenHash === entry.tokenHash), m('srvdevices.host.tokenExists'), 409);
      let replaced = [];
      if (issued) {
        check(grants.credentials.some(c => c.actor?.sessionId === `device:${entry.actor.nodeId}` && !c.issued), m('srvdevices.host.needDeviceCredential'), 403);
        // 수동으로 발급한 자격이 있는 에이전트에게는 자동 발급을 하지 않는다(두 방식은 함께 쓰지 않는다).
        check(!grants.credentials.some(c => !c.issued && same(c)), m('srvdevices.host.manualExists'), 409);
        replaced = grants.credentials.filter(c => c.issued && same(c));
        check(
          grants.credentials.filter(c => c.issued && c.actor.nodeId === entry.actor.nodeId).length - replaced.length < AGENT_LIMIT,
          m('srvdevices.host.agentLimit', AGENT_LIMIT),
          429
        );
        grants.credentials = grants.credentials.filter(c => !replaced.includes(c));       // 같은 nativeId를 다시 요청하면 이전 토큰은 바로 폐기된다
      } else check(!grants.credentials.some(same), m('srvdevices.host.deviceCredentialExists'), 409);
      const others = grants.credentials.filter(c => !(issued && c.issued && same(c)));
      checkNoMixedCredentials([...others, { actor: entry.actor, ...(issued ? { issued: true } : {}) }]);
      grants.credentials.push({
        tokenHash: entry.tokenHash,
        actor: { kind: 'agent', nodeId: entry.actor.nodeId, sessionId: entry.actor.sessionId },
        ...(issued ? { issued: true } : {})
      });
      await this.writeCredentials(grants);
      for (const old of replaced) this.runtime.removeCredential(old.tokenHash);
      this.runtime.addCredential(grants.credentials.at(-1));
      this.credentialCount = grants.credentials.length;
      this.scopeHash = hash(JSON.stringify(grants));
    });
  }
  // 기기 자격으로 인증된 참여 기기가 자기 기기의 에이전트용 예약 자격을 요청한다. 대상 기기는 인증이 정하고 토큰은 이 응답에서 한 번만 나간다.
  async issueAgentCredential(device, nativeId) {
    check(uuid(nativeId), m('srvdevices.host.nativeIdNoDevice'));
    const denied = this.registry(null, true).revoked?.[device.nodeId] || [];
    check(!denied.includes(nativeId), m('srvdevices.host.revokedAgent'), 409);
    const now = this.now(), recent = (this.issued.get(device.nodeId) || []).filter(t => now - t < 60000);
    check(recent.length < ISSUE_PER_MINUTE, m('srvdevices.host.tooFrequent'), 429);
    this.issued.set(device.nodeId, [...recent, now]);
    const token = secret();
    await this.addCredential({ tokenHash: hash(token), actor: { kind: 'agent', nodeId: device.nodeId, sessionId: nativeId }, issued: true });
    this.registry(r => { (r.nodes[device.nodeId] ||= {})[nativeId] = now; });
    this.authority.store.event('device.agent_credential.issued', { node: device.nodeId.slice(0, 8), agent: nativeId.slice(0, 8) }, now);      // 토큰과 해시는 남기지 않는다
    return { token };
  }
  // 기기별 발급 목록(nodes)과 호스트가 폐기한 nativeId 거부 목록(revoked). 거부 목록은 그 기기를 내보낼 때만 지워진다.
  registry(change, whole = false) {
    const store = this.authority.store, record = store.get('meta', REGISTRY) || { id: REGISTRY, nodes: {} };
    if (change) {
      change(record);
      store.put('meta', record);
    }
    return whole ? record : record.nodes;
  }
  // 화면에 보이는 목록: 기기별 발급된 에이전트 자격(nativeId 앞 8자리와 발급 시각).
  agentCredentials(nodeId) { return Object.entries(this.registry()[nodeId] || {}).map(([nativeId, issuedAt]) => ({ agent: nativeId.slice(0, 8), issuedAt })); }
  // 앞 8자리 이상으로 그 기기의 에이전트 자격 하나를 찾는다(없거나 여럿이면 404).
  nativeIdOf(nodeId, prefix) {
    const matches = Object.keys(this.registry()[nodeId] || {}).filter(n => typeof prefix === 'string' && prefix.length >= 8 && n.startsWith(prefix));
    check(matches.length === 1, m('srvdevices.host.noAgentCredential'), 404);
    return matches[0];
  }
  removeAgentCredential(nodeId, prefix) {
    return this.serialize(async () => {
      check(this.runtime, m('srvdevices.host.serverOff'), 409);
      const nativeId = this.nativeIdOf(nodeId, prefix);
      const grants = JSON.parse((await readPrivateFile(this.config.credentialsPath,{maxBytes:SETTINGS_LIMIT})).text);
      const dropped = grants.credentials.filter(c => c.issued && c.actor.nodeId === nodeId && c.actor.sessionId === nativeId);
      grants.credentials = grants.credentials.filter(c => !dropped.includes(c));
      await this.writeCredentials(grants);
      for (const c of dropped) this.runtime.removeCredential(c.tokenHash);
      this.credentialCount = grants.credentials.length;
      this.scopeHash = hash(JSON.stringify(grants));
      this.registry(r => {
        delete r.nodes[nodeId]?.[nativeId];
        (r.revoked ||= {})[nodeId] = [...new Set([...(r.revoked[nodeId] || []), nativeId])];
      });
      this.authority.store.event('device.agent_credential.revoked', { node: nodeId.slice(0, 8), agent: nativeId.slice(0, 8) }, this.now());
    });
  }
  // 기기를 내보내면 그 기기의 에이전트 자격도 자격 파일과 서버에서 함께 지워진다. 서버가 꺼져 있어도 자격 파일에서 직접 지운다(파일이 없으면 지울 수 없으므로 거부한다).
  removeNodeCredentials(nodeId) {
    return this.serialize(async () => {
      const file = this.config.credentialsPath || this.credentialsFile;
      let grants;
      try {
        grants = JSON.parse((await readPrivateFile(file,{maxBytes:SETTINGS_LIMIT})).text);
      }
      catch (error) {
        check(error.code !== 'ENOENT', m('srvdevices.host.fileMissing'), 409);
        throw error;
      }
      check(Array.isArray(grants.credentials), m('srvdevices.host.checkCredentialList'));
      const kept = grants.credentials.filter(c => c.actor?.nodeId !== nodeId);
      check(kept.length > 0, m('srvdevices.host.lastCredential'), 409);
      grants.credentials = kept;
      await writePrivateFile(file, grants);
      if (this.runtime) {
        this.runtime.removeNode(nodeId);
        this.credentialCount = kept.length;
        this.scopeHash = hash(JSON.stringify(grants));
      }
      const had = Object.keys(this.registry()[nodeId] || {});
      // 기기를 내보내면 폐기한 에이전트의 거부 목록도 비운다(다시 합류해야 다시 발급된다)
      this.registry(r => { delete r.revoked?.[nodeId]; });
      if (had.length) {
        this.registry(r => { delete r.nodes[nodeId]; });
        this.authority.store.event('device.agent_credential.revoked', { node: nodeId.slice(0, 8), count: had.length }, this.now());
      }
    });
  }
  writeCredentials(grants) { return writePrivateFile(this.config.credentialsPath, grants); }
  configureAuthority(input, options = {}) {
    return this.serialize(async () => {
      const current = this.authority.config(), changing = input.enabled !== current.enabled || (input.enabled && input.hostNodeId !== current.hostNodeId);
      if (changing) check(!live(this.authority.localScheduler.snapshot()), m('srvdevices.host.settleFirst'), 409);
      const hadRuntime = Boolean(this.runtime);
      if (changing && hadRuntime) await this.stop();
      try {
        const result = this.authority.configure(input, options);
        if (changing && this.config.enabled) await this.activate(await this.prepare(this.config));
        return result;
      } catch (error) {
        this.authority.configure(current);
        if (hadRuntime
        && this.selected()
        && !this.runtime) await this.activate(await this.prepare(this.config)).catch(() => {});
        throw error;
      }
    });
  }
  close() { return this.serialize(() => this.stop()); }
}
