import { candidateAddresses } from '../core/addresses.js';
import { X509Certificate, createPrivateKey } from 'node:crypto';
import { statSync } from 'node:fs';
import { tailscaleStatus } from './tailscale.js';
import { findExecutable } from '../agents/detect.js';
import { RENEW_BEFORE_MS, inspectHostCertificate, prepareHostCertificate } from './host-certificate.js';
import { browseLan, fingerprint8, probePeers, tailscalePeers } from './discovery.js';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { id, secret, hash, check, text, uuid, Fault } from '../core/util.js';
import { dataPaths } from '../core/paths.js';
import { diagnosticMessage } from '../core/diagnostics.js';
import { readPrivateFile, readPrivateFileSync, writePrivateFile } from '../core/private-files.js';
import { lanAddress, pinnedRequest, privateTlsServer, probeFingerprint } from '../core/tls.js';
import { executionEnded, reserving } from '../goals/states.js';
import { createJoinKeys, checkPublicKey, confirmationCode, sealForRecipient, openEnvelope } from './join-crypto.js';
import { transition } from '../goals/run-state.js';
import { defaultPort } from '../core/ports.js';
import { m, setMsg, isMsg } from '../../public/i18n/index.js';
import { terminalLanguage } from '../core/system-language.js';

// 이름이 없는 주관 기기를 상대 기기에 알리는 이름: 이 서버의 터미널 언어를 따른다.
const defaultHostName = () => (terminalLanguage() === 'ko' ? '주관 기기' : 'Host device');

// 참여 기기 합류. 참가는 참여 기기에서 시작하고 승인은 주관 기기에서 한다.
// 주관 기기: "참가 받기"를 켠 동안(기본 10분)만 별도 TLS 리스너가 요청을 받는다. 예약 서버와 같은 인증서를 쓰지만 포트가 다르다.
// 이 모듈이 다루는 자격은 기기 단위(`device:<nodeId>`)뿐이며 등록·관측만 할 수 있다(resource-network.js가 강제한다).
const HOST_KEY = 'join-host-v1';
const KINDS = ['gpu', 'cpu', 'memory', 'storage'];
const WINDOW_MS = 10 * 60000, REQUEST_TTL_MS = 10 * 60000, MAX_PENDING = 20, MAX_BODY = 32768;
const publicView = r => ({
  id: r.id,
  status: r.status,
  nodeId: r.nodeId,
  name: r.name,
  publicKeyHash: r.publicKeyHash,
  hardware: r.hardware.map(h => ({ localId: h.localId, kind: h.kind, name: h.name, details: h.details })),
  createdAt: r.createdAt,
  expiresAt: r.expiresAt,
  decidedAt: r.decidedAt || null
});

// 오류 문장을 잘라 저장할 때: 잘리지 않으면 키(msg)를 그대로 쓰고, 아니면 지금처럼 자른 문자열이다.
const sliced = (error, max) => (error.msg && String(error.msg).length <= max ? error.msg : String(error.message).slice(0, max));

function cleanHardware(list) {
  check(Array.isArray(list) && list.length <= 32, m('srvdevices.join.hardwareList'));
  const seen = new Set();
  return list.map(item => {
    const localId = text(item?.localId, 'localId', 200);
    check(!seen.has(localId), m('srvdevices.join.hardwareTwice'));
    seen.add(localId);
    check(KINDS.includes(item.kind), m('srvdevices.join.hardwareKind'));
    const details = {};
    for (const field of ['model', 'vendor', 'backend', 'os', 'architecture'])
      if (item.details?.[field] !== undefined) details[field] = text(item.details[field], field, 200);
    for (const field of ['memoryBytes', 'cores', 'capacityBytes'])
      if (item.details?.[field] !== undefined) {
        check(Number.isSafeInteger(item.details[field]) && item.details[field] > 0, m('srvdevices.hardware.capacity'));
        details[field] = item.details[field];
      }
    return { localId, kind: item.kind, name: text(item.name, 'name', 200), details };
  });
}

const RECONNECT_NOTICE_AFTER = 5;
// 시도 간격: 처음 5번의 실패까지는 1분마다, 그 뒤로는 2분, 7번째 실패부터는 5분(상한). 성공하거나 정상으로 판정되면 1분으로 돌아간다.
export const reconnectDelay = failures => (failures >= 7 ? 300000 : failures >= RECONNECT_NOTICE_AFTER ? 120000 : 60000);

export class JoinHost {
  constructor({ store, authority, resourceHost, observer = null, now = Date.now, windowMs = WINDOW_MS, onDiagnostic = () => {}, advertiser = null,
    tailscale = () => tailscaleStatus({ find: findExecutable }) }) {
    this.confirms = new Map();      // 지문이 바뀌는 원클릭의 확인 값(주소당 하나, 2분)
    this.onDiagnostic = onDiagnostic;
    this.advertiser = advertiser;      // 참가 받기 창이 열린 동안만 LAN에 광고한다(WO-5 ②)
    this.readTailscale = tailscale;      // 이 기기의 Tailscale 주소를 알려 준다(`tailscale status`, 없으면 빈 값)
    this.tailscaleCache = null;
    this.store = store;
    this.authority = authority;
    this.resourceHost = resourceHost;
    this.observer = observer;
    this.now = now;
    this.windowMs = windowMs;
    this.listener = null;
    this.tlsServer = null;
    this.sockets = new Set();
    this.timer = null;
    this.until = null;
    this.url = null;
    this.lastCall = new Map();
  }
  state() { return this.store.get('meta', HOST_KEY) || { id: HOST_KEY, requests: [], devices: [], removed: [] }; }
  save(state) { this.store.put('meta', state); }
  scheduler() { return this.authority.localScheduler || this.authority.scheduler; }
  hostName() { return this.observer?.node?.name || defaultHostName(); }
  // 광고에 쓰는 이름: 사용자가 정한 기기 이름만. 기본값인 OS 호스트명은 LAN에 알리지 않고 일반 이름을 쓴다.
  advertisedName() {
    const name = this.observer?.node?.name, plain = value => String(value).trim().toLowerCase().replace(/\.local$/, '');
    return name && plain(name) !== plain(os.hostname()) ? name : null;
  }
  ready() {
    const r = this.resourceHost;
    return Boolean(r?.runtime && r.selected() && r.fingerprint && r.cert && r.key && lanAddress(r.config.host || ''));
  }
  // 예약 서버가 아직 없을 때 처음 한 번: 이 기기를 주관 기기로 선택하고 TLS 예약 서버를 켠다.
  // 서버는 자격이 1개 이상 있어야 켜지므로 토큰을 남기지 않는 주관 기기 자신의 기기 자격 하나로 시작한다(아무도 인증할 수 없다).
  async setupServer({ host, port = defaultPort('resource'), certPath, keyPath, observationPort = defaultPort('observation') }) {
    check(lanAddress(host || ''), m('srvdevices.join.bindPrivate'));
    const dataDir = path.dirname(this.resourceHost.filename);
    const credentialsPath = dataPaths(dataDir).resourceCredentials;
    const exists = await fs.stat(credentialsPath).then(() => true, () => false);
    if (!exists) {
      const inert = { tokenHash: hash(secret()), actor: { kind: 'agent', nodeId: this.authority.nodeId, sessionId: `device:${this.authority.nodeId}` } };
      await fs.writeFile(credentialsPath, JSON.stringify({ hubId: this.authority.nodeId, credentials: [inert] }), { mode: 0o600, flag: 'wx' });
    }
    await this.resourceHost.configureAuthority({ enabled: true, hostNodeId: this.authority.nodeId });
    const status = await this.resourceHost.configure({ enabled: true, host, port, certPath, keyPath, credentialsPath });
    // 참가 승인은 관측 연결까지 함께 준다. 같은 주소·인증서·키로 관측 listener도 켠다(설정은 저장되어 재시작 뒤 복원된다).
    // 이미 켜져 있어도 주소·인증서 파일·인증서 지문 중 하나라도 예약 서버와 다르면 같은 값으로 다시 설정한다(같으면 그대로 둔다).
    const norm = value => String(value || '').toLowerCase().replace(/[^a-f0-9]/g, '');
    const info = this.observer?.listenerInfo, config = this.observer?.listenerConfig;
    const same = Boolean(this.observer?.listener && info && info.host === host && config?.certPath === certPath && config?.keyPath === keyPath
      && norm(info.fingerprint) === norm(this.resourceHost.fingerprint));
    if (this.observer && !same) await this.observer.configureListener({ enabled: true, certPath, keyPath, host, port: observationPort });
    return status;
  }
  // 원클릭 주관 기기 설정(WO-5): 사설 주소를 고르고(기본은 Tailscale > LAN), 자기서명 인증서·키를 만들거나 다시 쓴 뒤 기존 setupServer로 켠다.
  // 이미 같은 주소·같은 인증서로 켜져 있으면 아무것도 바꾸지 않는다(다시 눌러도 안전하다).
  async setupHost({ address, confirm, port, observationPort } = {}, { interfaces, force = false } = {}) {
    const own = (await this.tailscale({ fresh: force })).own, candidates = candidateAddresses(interfaces, { own });
    check(candidates.length > 0, m('srvdevices.join.noPrivateAddress'), 409);
    // 결정함의 갱신 버튼(force)은 저장된 주소가 없으면(null) 기본 후보를 쓴다(서버가 꺼져 있어도 고칠 수 있어야 한다).
    // 저장된 주소가 있는데 지금 후보에 없으면(예: DHCP로 주소가 바뀜) 주소와 지문이 함께 바뀌므로 확인 없이 바꾸지 않는다.
    check(!(force && address != null && !candidates.some(c => c.address === address)),
      m('srvdevices.join.addressChanged'), 409);
    const chosen = address === undefined || (force && address == null) ? candidates[0].address : address;
    check(typeof chosen === 'string' && candidates.some(c => c.address === chosen), m('srvdevices.join.unknownAddress'));
    for (const value of [port, observationPort]) check(value === undefined || (Number.isInteger(value) && value >= 0 && value <= 65535), m('srvdevices.join.checkPort'));
    const dataDir = path.dirname(this.resourceHost.filename), now = this.now();
    const inspected = await inspectHostCertificate({ dataDir, address: chosen, now });
    // 인증서가 새로 만들어지면 지문이 바뀌어 이미 합류한 기기는 다시 연결해야 한다. 합류한 기기가 있으면 한 번 확인을 받는다(첫 요청은 409와 확인 값).
    const joined = this.state().devices.length;
    if (!inspected.ok && joined > 0 && !force) {
      const issued = this.confirms.get(chosen);
      if (!(issued && typeof confirm === 'string' && issued.token === confirm && issued.until > now)) {
        throw Object.assign(new Fault(m('srvdevices.join.reconnectAll', joined), 409),
          { data: { confirm: this.issueConfirm(chosen), devices: joined } });
      }
      this.confirms.delete(chosen);
    }
    const cert = await prepareHostCertificate({ dataDir, address: chosen, now, inspected });
    const before = this.serverSnapshot();
    let committed = false;
    try {
      const wasReady = this.ready() && this.resourceHost.config.host === chosen && this.resourceHost.fingerprint === cert.fingerprint;
      if (!wasReady) await this.setupServer({ host: chosen, certPath: cert.certPath, keyPath: cert.keyPath, ...(port === undefined ? {} : { port }),
        ...(observationPort === undefined ? {} : { observationPort }) });
      if (cert.regenerated) {
        // 두 서버가 모두 새 인증서로 켜진 뒤에만 정식 이름으로 확정하고, 두 설정의 경로를 정식 이름으로 바꿔 저장한다(서버는 다시 켜지 않는다).
        await cert.commit();
        committed = true;
        if (this.resourceHost.config?.enabled) await this.resourceHost.adoptPaths({ certPath: cert.finalCertPath, keyPath: cert.finalKeyPath });
        if (this.observer?.listenerConfig?.enabled) await this.observer.adoptListenerPaths({ certPath: cert.finalCertPath, keyPath: cert.finalKeyPath });
      }
    } catch (error) {
      await cert.discard().catch(() => {});
      let restored = true, cause = null;
      if (committed) {
        try {
          await cert.undo();      // 이미 정식 이름으로 확정했다면 그것도 확정 전 상태로 되돌린다
        } catch (failure) {
          restored = false;
          cause = failure;
        }
      }
      try {
        await this.restoreServers(before);
      } catch (failure) {
        restored = false;
        cause ??= failure;
      }
      if (!restored) {
        this.store.event('join.host.rollback_failed', {}, now);
        this.onDiagnostic({ event: 'join.host.rollback_failed', message: diagnosticMessage(cause?.message || cause).slice(0, 200) });
        throw Object.assign(new Fault(m('srvdevices.join.rollbackFailed', error.msg || error.message), error.status || 500), { cause: error });
      }
      throw error;
    }
    this.store.event('join.host.setup', { regenerated: cert.regenerated, previous: cert.previousFingerprint?.slice(0, 16) ?? null,
      fingerprint: cert.fingerprint.slice(0, 16) }, now);
    return { ...this.status(), address: chosen, fingerprint: cert.fingerprint, regenerated: cert.regenerated,
      fingerprintChanged: cert.regenerated && cert.previousFingerprint !== null };
  }
  // 서버를 건드리기 전의 예약 서버·관측 listener 설정(실패하면 이 값으로 되돌린다).
  serverSnapshot() {
    const config = this.resourceHost.config, listener = this.observer?.listenerConfig;
    return { resource: config?.enabled ? { ...config } : null, ready: this.ready(), listener: listener?.enabled ? { ...listener } : null };
  }
  // 이미 바뀐 쪽을 이전 설정(옛 정식 파일·옛 주소)으로 다시 켠다. 바뀌지 않은 쪽은 건드리지 않는다. 실패하면 예외를 발생시킨다(호출하는 쪽이 이벤트·진단으로 알린다).
  async restoreServers(before) {
    const now = this.resourceHost.config;
    if (before.resource) {
      if (!now?.enabled || now.host !== before.resource.host || now.certPath !== before.resource.certPath || now.keyPath !== before.resource.keyPath) {
        await this.resourceHost.configure({ enabled: true, host: before.resource.host, port: before.resource.port, certPath: before.resource.certPath,
          keyPath: before.resource.keyPath, credentialsPath: before.resource.credentialsPath });
      }
    } else if (now?.enabled) await this.resourceHost.configure({ enabled: false });
    if (!this.observer) return;
    const listener = this.observer.listenerConfig;
    if (before.listener) {
      const same = listener?.enabled && ['host', 'certPath', 'keyPath'].every(key => listener[key] === before.listener[key]);
      if (!same || !this.observer.listener) await this.observer.configureListener(before.listener);
    } else if (listener?.enabled || this.observer.listener) await this.observer.configureListener({ enabled: false });
  }
  issueConfirm(address) {
    const token = secret();
    for (const [key, value] of this.confirms) if (value.until <= this.now()) this.confirms.delete(key);
    this.confirms.set(address, { token, until: this.now() + 120000 });      // 주소당 하나: 새로 받으면 이전 값은 못 쓴다
    return token;
  }
  // 인증서 알림용: 인증서가 있으면 만료 시각과 지금 쓰는 주소, 합류한 기기 수. 만료까지 30일 미만이면 soon, 인증서와 키의 짝이 맞지 않으면 broken.
  // 짝 검사는 파일을 읽는 일이라 두 파일의 수정 시각이 같으면 이전 결과를 쓴다. 키 파일의 소유자·권한 문제는 알림으로 만들지 않는다(원클릭이 오류로 알린다).
  certificateStatus() {
    const files = dataPaths(path.dirname(this.resourceHost.filename));
    let stamp;
    try {
      const at = file => {
        const { mtimeNs, ctimeNs, size } = statSync(file, { bigint: true });      // 수정 시각만 되돌려 둔 내용 교체도 변경 시각(ctime)이 알려 준다
        return `${mtimeNs}.${ctimeNs}.${size}`;
      };
      const keyAt = (() => {
        try {
          return at(files.hostKey);
        } catch {
          return 'none';
        }
      })();
      stamp = `${at(files.hostCert)}:${keyAt}`;
    } catch {
      return null;
    }
    if (this.certificateCache?.stamp !== stamp) {
      let notAfter = null, paired = false;
      try {
        const cert = new X509Certificate(readPrivateFileSync(files.hostCert, { privateOnly: false }).text);
        notAfter = Date.parse(cert.validTo);
        paired = cert.checkPrivateKey(createPrivateKey(readPrivateFileSync(files.hostKey).text));
      } catch (error) {
        if (['EACCES', 'EPERM'].includes(error?.code) || (error?.status === 403 && /0600|소유자|권한/.test(String(error.message)))) return null;
      }
      this.certificateCache = { stamp, notAfter, paired };
    }
    const { notAfter, paired } = this.certificateCache;
    return { notAfter, soon: notAfter !== null && notAfter - this.now() < RENEW_BEFORE_MS, broken: !paired,
      address: this.resourceHost.config?.host ?? null, devices: this.state().devices.length };      // 서버가 꺼져 있어도 저장된 주소를 쓴다
  }
  // `tailscale status` 결과는 30초 동안 기억한다(주소 후보와 원클릭이 함께 쓴다). 실패한 결과(빈 값)도 기억하고, 강제 갱신 때만 새로 읽는다.
  async tailscale({ fresh = false } = {}) {
    const cached = this.tailscaleCache;
    if (!fresh && cached && this.now() - cached.at < 30000) return cached.value;
    const value = await this.readTailscale().catch(() => ({ own: [], peers: [] }));
    this.tailscaleCache = { at: this.now(), value };
    return value;
  }
  async candidates({ interfaces } = {}) {
    return { candidates: candidateAddresses(interfaces, { own: (await this.tailscale()).own }), current: this.ready() ? this.resourceHost.config.host : null };
  }
  status() {
    const state = this.expire(), r = this.resourceHost, now = this.now();
    const invited = this.invited && this.invited.until > now && this.listener ? { nodeId: this.invited.nodeId, name: this.invited.name } : null;
    return {
      prepared: this.ready(),
      open: Boolean(this.listener),
      until: this.until,
      joinUrl: this.url,
      hostNodeId: this.authority.nodeId,
      hostName: this.hostName(),
      observation: this.observer?.status().listener || null,
      fingerprint: r?.fingerprint || null,
      identity: r?.fingerprint ? fingerprint8(r.fingerprint) : null,      // 참여 기기 목록의 "식별 표시"와 맞춰 볼 수 있는 해시 앞 8자
      resourceUrl: this.ready() ? `https://${r.config.host}:${r.runtime.port}` : null,
      requests: state.requests.filter(
        q => q.status === 'pending' || now - (q.decidedAt || q.createdAt) < 3600000
      // invited: 요청자가 스스로 밝힌 nodeId가 같다는 표시일 뿐 신뢰 근거가 아니다(승인은 양쪽 코드 확인으로만 한다).
      ).map(q => ({ ...publicView(q), code: this.code(q), invited: Boolean(invited && q.nodeId === invited.nodeId) })),
      devices: state.devices.map(d => ({ ...d, agents: this.resourceHost?.agentCredentials(d.nodeId) || [], lastContact: this.lastContactOf(d) })),
      removed: state.removed || [],
      invited
    };
  }
  // 합류한 기기와 마지막으로 연락한 시각: 예약 서버가 마지막으로 받은 요청과 관측 연결의 마지막 수신 중 늦은 쪽. 없으면 null.
  lastContactOf(device) {
    const peer = this.observer?.status().peers.find(p => p.id === device.peerId);
    return Math.max(this.resourceHost?.lastContact(device.nodeId) ?? 0, peer?.receivedAt ?? 0) || null;
  }
  // 내보낸 기기를 다시 초대: 참가 받기를 켜고(이미 켜져 있으면 그대로) 그 기기의 요청에 "다시 초대한 기기" 표시를 붙인다. 승인은 코드 확인으로 그대로 사용자가 한다.
  async invite(nodeId) {
    const device = (this.state().removed || []).find(d => d.nodeId === nodeId);
    check(device, m('srvdevices.join.noRemoved'), 404);
    if (!this.listener) await this.open({});
    this.invited = { nodeId, name: device.name, until: this.until };
    this.store.event('device.reinvited', { nodeId, name: device.name }, this.now());
    return this.status();
  }
  forgetRemoved(nodeId) {
    const state = this.state();
    check((state.removed || []).some(d => d.nodeId === nodeId), m('srvdevices.join.noRemoved'), 404);
    state.removed = state.removed.filter(d => d.nodeId !== nodeId);
    this.save(state);
    return this.status();
  }
  code(request) {
    return this.resourceHost?.fingerprint
      ? confirmationCode({
        requestId: request.id,
        publicKeyHash: request.publicKeyHash,
        hostFingerprint: this.resourceHost.fingerprint,
        hostNodeId: this.authority.nodeId
      })
      : null;
  }
  expire() {
    const state = this.state(), now = this.now();
    let changed = false;
    for (const q of state.requests)
      if (q.status === 'pending' && q.expiresAt <= now) {
        q.status = 'expired';
        q.decidedAt = now;
        delete q.publicKey;
        changed = true;
        this.store.event('device.join.rejected', { requestId: q.id, nodeId: q.nodeId, reason: 'expired' }, now);
      }
    state.requests = state.requests.filter(q => now - (q.decidedAt || q.createdAt) < 24 * 3600000).slice(-100);
    if (changed) this.save(state);
    return state;
  }
  // port를 생략하면 마지막으로 연 포트를 쓰고, 그것도 없을 때만 기본 포트(운영 폴더 4321, 다른 폴더는 OS가 고름)를 쓴다.
  async open({ minutes = null, port = null } = {}) {
    check(!this.listener, m('srvdevices.join.alreadyOpen'), 409);
    check(this.ready(), m('srvdevices.join.prepareServer'), 409);
    const ms = minutes === null ? this.windowMs : Math.round(minutes * 60000);
    if (minutes !== null) check(Number.isFinite(ms) && ms >= 60000 && ms <= 3600000, m('srvdevices.join.minutes'));
    const r = this.resourceHost;
    const tlsServer = await privateTlsServer({
      cert: r.cert,
      key: r.key,
      host: r.config.host,
      port: port ?? this.state().lastPort ?? defaultPort('join'),
      maxBodyBytes: MAX_BODY,
      fallbackStatus: 400,
      fallbackMessage: '참가 요청을 처리하지 못했습니다.',
      handler: context => this.handle(context)
    });
    this.tlsServer = tlsServer;
    this.listener = tlsServer.server;
    this.sockets = tlsServer.sockets;
    this.until = this.now() + ms;
    this.url = `https://${r.config.host}:${tlsServer.port}`;
    const saved = this.state();
    saved.lastPort = tlsServer.port;
    this.save(saved);
    this.timer = setTimeout(() => { this.close().catch(() => {}); }, ms);
    this.timer.unref();
    const service = { name: this.advertisedName(), port: tlsServer.port, address: r.config.host, fingerprint: r.fingerprint };
    await this.advertiser?.start(service).catch(() => {});
    this.store.event('join.window.opened', { until: this.until }, this.now());
    return this.status();
  }
  // 소켓까지 실제로 닫는다. 켜져 있지 않을 때는 어떤 참가 요청도 받지 않는다.
  async close() {
    const tlsServer = this.tlsServer;
    if (!this.listener || !tlsServer) return this.status();
    this.listener = null;
    this.tlsServer = null;
    clearTimeout(this.timer);
    this.timer = null;
    this.until = null;
    this.url = null;
    await this.advertiser?.stop().catch(() => {});      // 창이 닫히면 goodbye(TTL 0)를 보낸다
    await tlsServer.close();
    this.store.event('join.window.closed', {}, this.now());
    return this.status();
  }
  // 참가 요청 하나를 처리한다. 사설 주소·브라우저 거절·본문 상한·오류 응답은 core/tls.js의 서버가 맡는다.
  async handle({ req, remote, readJson }) {
    check(this.listener, m('srvdevices.join.closed'), 403);
    const result = req.url.match(/^\/join\/result\/([^/]+)$/);
    if (req.method === 'POST' && req.url === '/join/request') {
      // Creating requests is rate-limited per address; polling a result needs an unguessable request ID and is not.
      const last = this.lastCall.get(remote) || 0;
      check(Date.now() - last >= 200, m('srvdevices.rate.limit'), 429);
      this.lastCall.set(remote, Date.now());
      return this.createRequest(await readJson());
    }
    if (req.method === 'GET' && result) return this.result(result[1]);
    throw new Fault(m('srvdevices.path.notFound'), 404);
  }
  createRequest(input) {
    check(input && typeof input === 'object' && !Array.isArray(input), m('srvdevices.join.needObject'));
    check(uuid(input.nodeId) && input.nodeId !== this.authority.nodeId, m('srvdevices.join.badNodeId'));
    const publicKeyHash = checkPublicKey(input.publicKey), name = text(input.name, m('srvdevices.label.deviceName'), 100), hardware = cleanHardware(input.hardware || []);
    const state = this.expire(), now = this.now();
    check(!state.devices.some(d => d.nodeId === input.nodeId), m('srvdevices.join.alreadyJoined'), 409);
    check(!state.requests.some(q => q.status === 'pending' && q.nodeId === input.nodeId), m('srvdevices.join.alreadyPending'), 409);
    check(state.requests.filter(q => q.status === 'pending').length < MAX_PENDING, m('srvdevices.join.tooMany'), 429);
    const request = {
      id: id(),
      nodeId: input.nodeId,
      name,
      publicKey: input.publicKey,
      publicKeyHash,
      hardware,
      status: 'pending',
      createdAt: now,
      expiresAt: now + REQUEST_TTL_MS
    };
    state.requests.push(request);
    this.save(state);
    this.store.event('device.join.requested', { requestId: request.id, nodeId: request.nodeId, name, hardware: hardware.map(h => h.name) }, now);
    return { requestId: request.id, hostNodeId: this.authority.nodeId, expiresAt: request.expiresAt };
  }
  // 승인 응답은 요청 ID당 한 번만 내려준다. 내려준 뒤에는 봉투를 지운다.
  result(requestId) {
    const state = this.expire(), request = state.requests.find(q => q.id === requestId);
    check(request, m('srvdevices.join.noRequest'), 404);
    if (request.status !== 'approved') return { status: request.status };
    if (request.delivered) return { status: 'delivered' };
    request.delivered = true;
    const envelope = request.envelope;
    delete request.envelope;
    delete request.publicKey;
    this.save(state);
    return { status: 'approved', envelope };
  }
  // 승인: 예약 서버 자격 추가, 공유 하드웨어 레코드 생성, 관측 키 발급, 암호화 응답 저장을 한 번에 한다.
  async approve(requestId) {
    const state0 = this.expire(), request0 = state0.requests.find(q => q.id === requestId);
    check(request0 && request0.status === 'pending', m('srvdevices.join.notPending'), 404);
    check(this.ready(), m('srvdevices.join.serverNotReady'), 409);
    const info = this.observer?.listenerInfo;
    check(info?.enabled && info.addresses?.length, m('srvdevices.join.observationOff'), 409);
    const token = secret(), nodeId = request0.nodeId, sessionId = `device:${nodeId}`;
    await this.resourceHost.addCredential({ tokenHash: hash(token), actor: { kind: 'agent', nodeId, sessionId } });
    let observation = null;
    try {
      const r = this.resourceHost;
      // 예약 서버와 같은 주소의 관측 listener만 안내한다(부분 일치나 첫 주소로 대체하지 않는다)
      const exact = `https://${r.config.host}:${info.port}`;
      check(info.addresses.includes(exact), m('srvdevices.join.listenerAddress'), 409);
      // 승인은 항상 관측 권한을 함께 준다
      const grant = this.observer.grant({ nodeId, name: request0.name, sharedProjects: [], ttlMs: REQUEST_TTL_MS });
      observation = { nodeId: grant.nodeId, key: grant.key, url: exact, fingerprint: info.fingerprint, expiresAt: grant.expiresAt, peerId: grant.peerId };
      const sharedLocalIds = request0.hardware.map(h => h.localId);
      const payload = {
        version: 1,
        joinRequestId: requestId,
        hostNodeId: this.authority.nodeId,
        hostName: this.hostName(),
        expiresAt: this.now() + REQUEST_TTL_MS,
        resource: {
          url: `https://${r.config.host}:${r.runtime.port}`,
          fingerprint: r.fingerprint,
          credential: { kind: 'resource-agent', hubId: this.authority.nodeId, nodeId, nativeId: sessionId, token },
          shared: sharedLocalIds
        },
        observation: { key: observation.key, url: observation.url, fingerprint: observation.fingerprint, nodeId: observation.nodeId }
      };
      const envelope = sealForRecipient(request0.publicKey, payload);
      this.store.transaction(() => {
        const state = this.state(), request = state.requests.find(q => q.id === requestId);
        check(request?.status === 'pending' && request.expiresAt > this.now(), m('srvdevices.join.requestChanged'), 409);
        this.scheduler().change(s => { for (const h of request.hardware) this.authority.sharedHardware.record(s, { nodeId, ...h }, request.name); });
        request.status = 'approved';
        request.decidedAt = this.now();
        request.envelope = envelope;
        state.removed = (state.removed || []).filter(d => d.nodeId !== nodeId);      // 다시 합류했으면 내보낸 기기 기억에서 뺀다
        state.devices = [
          ...state.devices.filter(d => d.nodeId !== nodeId),
          { nodeId, name: request.name, joinedAt: this.now(), shared: sharedLocalIds, peerId: observation.peerId, joinRequestId: request.id }
        ];
        this.save(state);
        this.store.event('device.joined', { nodeId, name: request.name, shared: sharedLocalIds.length }, this.now());
      });
    } catch (error) {
      await this.resourceHost.removeNodeCredentials(nodeId).catch(() => {});
      if (observation?.peerId) {
        try {
          this.observer.revoke(observation.peerId);
        } catch {}
      }
      throw error;
    }
    return this.status().requests.find(q => q.id === requestId);
  }
  reject(requestId) {
    const state = this.expire(), request = state.requests.find(q => q.id === requestId);
    check(request && request.status === 'pending', m('srvdevices.join.notPending'), 404);
    request.status = 'rejected';
    request.decidedAt = this.now();
    delete request.publicKey;
    this.save(state);
    this.store.event('device.join.rejected', { requestId, nodeId: request.nodeId, reason: 'rejected' }, this.now());
    return publicView(request);
  }
  // 그 기기의 에이전트 한 명의 예약 자격만 폐기한다(nativeId 앞 8자리). 폐기한 자격은 참여 기기가 스스로 다시 받지 않는다.
  async revokeAgent(nodeId, prefix) {
    check(this.state().devices.some(d => d.nodeId === nodeId), m('srvdevices.join.noDevice'), 404);
    // 자격을 지우면 그 에이전트는 예약을 끝내거나 취소할 수 없다. 진행·대기 중인 예약(약속 기반 포함)이 있으면 거부한다.
    const nativeId = this.resourceHost.nativeIdOf(nodeId, prefix);
    const open = ['queued', 'reserved', 'running', 'uncertain'];
    const reserving = this.scheduler().snapshot().reservations.some(r => r.nodeId === nodeId && r.sessionId === nativeId && open.includes(r.status));
    check(!reserving, m('srvdevices.join.agentHasBooking'), 409);
    await this.resourceHost.removeAgentCredential(nodeId, prefix);
    return this.status();
  }
  // 내보내기: 관측 키·예약 자격·공유 하드웨어를 모두 폐기한다. 진행·대기 중인 예약과 수동 예약이 있으면 거부한다.
  // force는 그 기기가 오프라인일 때만 허용하며(공유 하드웨어가 모두 online이 아니거나 관측이 끊김), 그 기기의 열린 예약과 수동 예약을 정리한 뒤 내보낸다.
  async remove(nodeId, { force = false } = {}) {
    const state = this.state(), device = state.devices.find(d => d.nodeId === nodeId);
    check(device, m('srvdevices.join.noDevice'), 404);
    const snapshot = this.scheduler().snapshot(), ids = new Set(snapshot.resources.filter(r => r.nodeId === nodeId).map(r => r.id)), now = this.now();
    const open = ['queued', 'reserved', 'running', 'uncertain'], mine = r => r.nodeId === nodeId || ids.has(r.resourceId);
    const holding = snapshot.reservations.filter(r => mine(r) && open.includes(r.status));
    const blocks = (snapshot.blocks || []).filter(b => ids.has(b.resourceId) && b.status === 'scheduled' && b.endAt > now);
    if (force) this.assertOffline(nodeId);
    else {
      check(!holding.length, '진행 중이거나 대기 중인 예약이 있어 내보낼 수 없습니다. 예약을 끝내거나 취소한 뒤 다시 시도하세요.', 409);
      check(!blocks.length, '이 기기 하드웨어에 남은 수동 예약이 있어 내보낼 수 없습니다. 먼저 취소하거나 반납하세요.', 409);
    }
    await this.resourceHost.removeNodeCredentials(nodeId);
    if (device.peerId) {
      try {
        this.observer?.revoke(device.peerId);
      } catch {}
    }
    this.store.transaction(() => {
      this.scheduler().change(s => {
        if (force) this.releaseOpenWork(s, nodeId, ids, now);
        this.authority.sharedHardware.retire(s, nodeId);
      });
      const next = this.state();
      next.devices = next.devices.filter(d => d.nodeId !== nodeId);
      // 내보낸 기기는 이름과 시각만 기억한다(다시 초대 버튼용, 최근 20대). 자격·키는 위에서 이미 폐기했다.
      next.removed = [{ nodeId, name: device.name, removedAt: now }, ...(next.removed || []).filter(d => d.nodeId !== nodeId)].slice(0, 20);
      this.save(next);
      this.store.event('device.removed', { nodeId, name: device.name, forced: force }, this.now());
    });
    this.scheduler().tick();      // 풀린 하드웨어는 다음 대기 예약에 바로 넘어간다
    return this.status();
  }
  // 오프라인 기기만 강제로 내보낼 수 있다: 공유 하드웨어가 모두 online이 아니고, 그 기기가 3분 넘게 주관 기기와 통신하지 않았으며,
  // 주관 기기가 3분 넘게 가동 중이어야 한다(방금 시작했으면 통신 기록이 없어 판단할 수 없다). 관측 상태는 보지 않는다.
  assertOffline(nodeId) {
    const waitMs = 3 * 60000, host = this.resourceHost, now = this.now();
    check(host.startedAt !== null, m('srvdevices.join.serverOffUnknown'), 409);
    check(now - host.startedAt >= waitMs, m('srvdevices.join.justStarted'), 409);
    const online = (this.authority.sharedHardware?.list() || []).filter(r => r.nodeId === nodeId && r.status === 'online');
    check(!online.length, m('srvdevices.join.online'), 409);
    const seen = host.lastContact(nodeId);
    check(seen === null || now - seen >= waitMs, m('srvdevices.join.recentContact'), 409);
  }
  // 강제 내보내기 정리. 내보내는 기기 자신의 하드웨어 위 예약은 모두 닫는다(대기·허가는 취소, 사용 중은 실패로 종료).
  // 그 기기 에이전트가 다른 하드웨어에 가진 예약은 대기·허가를 취소하고, 사용 중인 약속 기반 예약은 미확인(uncertain)으로 남겨 사용자의 반납 확인을 받는다.
  // 미확인 예약은 하드웨어를 계속 붙들고 있으므로 다음 예약이 자동으로 승격하지 않는다.
  releaseOpenWork(state, nodeId, ids, now) {
    const open = ['queued', 'reserved', 'running', 'uncertain'];
    for (const r of state.reservations.filter(x => open.includes(x.status) && (ids.has(x.resourceId) || x.nodeId === nodeId))) {
      const own = ids.has(r.resourceId), waiting = ['queued', 'reserved'].includes(r.status);
      const base = { reservationId: r.id, resourceId: r.resourceId, nodeId: r.nodeId, reason: 'device-removed' };
      // 예약 방식(mode)이 없는 예약은 실행기(managed-job·가상) 예약이다. 다른 하드웨어의 것은 실제 하드웨어를 붙들지 않으므로 사용 중이어도 취소한다.
      // 약속 기반(honor) 같은 방식이 있는 예약만 미확인으로 남긴다.
      if (waiting || (!own && !r.mode)) {
        r.status = 'cancelled';
        r.finishedAt = now;
        r.cancelReason = 'device-removed';
        this.store.event('resource.reservation_cancelled', base, now);
      } else if (own) {
        r.status = 'failed';
        r.finishedAt = now;
        r.cancelReason = 'device-removed';
        r.evidence = 'The device was removed by the host while this reservation was in use.';
        if (r.honor) r.honor = { ...r.honor, state: 'finished', releasedBy: 'device-removed', confirmedAt: now };
        this.store.event('resource.finished', { reservationId: r.id, executionId: r.executionId, outcome: 'failed' }, now);
      } else {
        r.status = 'uncertain';
        if (r.honor) r.honor = setMsg({ ...r.honor, state: 'unconfirmed' }, 'unconfirmedReason', m('srvdevices.join.removedHolder'));
        this.store.event('timetable.unconfirmed', { ...base, executionId: r.executionId }, now);
      }
    }
    for (const b of (state.blocks || []).filter(x => ids.has(x.resourceId) && x.status === 'scheduled')) {
      b.status = 'cancelled';
      b.cancelledAt = now;
      this.store.event('timetable.block.cancelled', { blockId: b.id, resourceId: b.resourceId, reason: 'device-removed' }, now);
    }
  }
}

// ---- 참여 기기 쪽 ------------------------------------------------------------------------
const CLIENT_KEY = 'join-client-v1';

// 참가 요청과 결과 확인. TLS 지문을 확인한 뒤에만 HTTP를 보낸다(core/tls.js).
const joinRequest = (target, method, pathname, body) => pinnedRequest(
  target,
  { method, path: pathname, body, maxBodyBytes: MAX_BODY, maxResponseBytes: 262144 }
);

export class JoinClient {
  constructor({ store, authority, observer = null, dataDir, now = Date.now, request = joinRequest }) {
    this.store = store;
    this.authority = authority;
    this.observer = observer;
    this.dataDir = dataDir;
    this.now = now;
    this.request = request;
    this.stateEpoch = 0;
    this.stateWrites = 0;
    const files = dataPaths(dataDir);
    this.file = files.joinClient;
    this.credentialFile = files.joinDevice;
    this.reconnect = { failures: 0, since: null, attempted: false, nextAt: 0 };      // 자동 재연결 상태(메모리만: 서버를 다시 시작하면 처음부터 센다)
    this.manifestFile = files.resourceManifest;
    this.observationFile = files.joinObservation;
  }
  async read() {
    try {
      return JSON.parse((await this.open(this.file)).toString());
    } catch (error) {
      if (error.code === 'ENOENT') return { phase: 'idle' };
      throw error;
    }
  }
  open(filename) { return readPrivateFile(filename, { maxBytes: 1048576 }).then(file => file.buffer); }
  async write(filename, value) {
    if (filename !== this.file) return writePrivateFile(filename, value);
    this.stateEpoch++;this.stateWrites++;
    try { return await writePrivateFile(filename, value); }
    finally { this.stateWrites--;this.stateEpoch++; }
  }
  detected() { return (this.authority.inventoryResult?.resources || []).map(r => ({ localId: r.localId, kind: r.kind, name: r.name, details: r.details })); }
  // 비밀(개인키)은 응답에 나오지 않는다. 화면에는 코드·지문·공개키 해시만 보인다.
  // 주관 기기가 폐기한 이 기기 에이전트의 예약 자격(nativeId 앞 8자리와 시각). 폐기된 자격은 내보낸 뒤 다시 합류해야 되살아난다.
  async revokedAgents() {
    try {
      const manifest = JSON.parse((await this.open(this.manifestFile)).toString());
      return Object.entries(manifest.agents || {}).filter(([, e]) => e.revokedAt).map(([nativeId, e]) => ({ agent: nativeId.slice(0, 8), at: e.revokedAt }));
    }
    catch {
      return [];
    }
  }
  // 시작 때의 정리 실패 이유는 그 실패가 일어난 단계에 머무는 동안만 보여 주고, 단계가 바뀌면 지운다.
  startupReason(phase) {
    if (this.startupFailure && this.startupFailure.phase !== phase) this.startupFailure = null;
    return this.startupFailure?.text || null;
  }
  // 참여 기기: 같은 LAN(mDNS)과 Tailscale 피어에서 참가 받는 중인 주관 기기를 찾는다. 모두 실패해도 빈 목록이다(그때만 주소 입력을 보인다).
  async discover({ interfaces, find = findExecutable, probe = probeFingerprint, browse = browseLan, peers = tailscalePeers, deadlineMs = 4000 } = {}) {
    const addresses = candidateAddresses(interfaces).map(c => c.address);
    const tailnet = [], lan = [];
    let over = false, timer;
    const sources = Promise.allSettled([
      browse({ addresses }).then(items => { lan.push(...items); }),
      peers({ find }).then(ips => probePeers(ips, { probe, found: tailnet, stop: () => over }))
    ]);
    // 전체 마감: 느린 피어가 있어도 이 시간이 지나면 그때까지 찾은 것만 돌려주고 남은 probe는 시작하지 않는다.
    await Promise.race([sources, new Promise(resolve => { timer = setTimeout(resolve, deadlineMs); })]);
    clearTimeout(timer);
    over = true;
    const merged = new Map();
    for (const item of [...lan, ...tailnet]) if (!merged.has(`${item.address}:${item.port}`)) merged.set(`${item.address}:${item.port}`, item);
    return { found: [...merged.values()].slice(0, 16) };
  }
  async status() {
    await this.detectRemoval();
    const s = await this.read();
    return {
      phase: s.phase,
      code: s.code || null,
      url: s.url || null,
      fingerprint: s.fingerprint || null,
      hostNodeId: s.hostNodeId || null,
      hostName: s.hostName || null,
      name: s.name || null,
      shared: s.shared || [],
      unreachableSince: this.authority.unreachableSince(),
      requestId: s.requestId || null,
      expiresAt: s.expiresAt || null,
      joinedAt: s.joinedAt || null,
      observation: s.observation || null,
      observationReason: s.observationReason || null,
      ...(s.observationReason && s.observationReasonMsg ? { observationReasonMsg: s.observationReasonMsg } : {}),
      observationPeer: this.observationPeer(s),
      revokedAgents: s.phase === 'joined' ? await this.revokedAgents() : [],
      reason: s.reason || this.startupReason(s.phase),
      ...(s.reason ? s.reasonMsg && { reasonMsg: s.reasonMsg } : this.startupFailure?.textMsg && { reasonMsg: this.startupFailure.textMsg }),
      pollError: s.phase === 'waiting' ? this.pollError || null : null,
      ...(s.phase === 'waiting' && this.pollError && this.pollErrorMsg ? { pollErrorMsg: this.pollErrorMsg } : {}),
      detected: this.detected()
    };
  }
  async start({ url, fingerprint, name, shared }) {
    const current = await this.read();
    check(!['joining', 'unjoining'].includes(current.phase), m('srvdevices.join.busy'), 409);
    check(!['waiting', 'joined'].includes(current.phase), current.phase === 'joined' ? m('srvdevices.join.joinedAlready') : m('srvdevices.join.previousPending'), 409);
    const origin = new URL(url).origin, pin = String(fingerprint || '').toLowerCase().replace(/[^a-f0-9]/g, '');
    check(/^[a-f0-9]{64}$/.test(pin), m('srvdevices.join.fingerprint'));
    const detected = this.detected(), chosen = new Set(Array.isArray(shared) ? shared : []);
    check([...chosen].every(localId => detected.some(d => d.localId === localId)), m('srvdevices.join.undetected'));
    const keys = createJoinKeys(), deviceName = text(name || this.observer?.node?.name, m('srvdevices.label.deviceName'), 100);
    const response = await this.request(
      { url: origin, fingerprint: pin },
      'POST',
      '/join/request',
      { nodeId: this.authority.nodeId, name: deviceName, publicKey: keys.publicKey, hardware: detected.filter(d => chosen.has(d.localId)) }
    );
    check(
      typeof response.requestId === 'string'
        && response.requestId.length <= 100
        && typeof response.hostNodeId === 'string'
        && response.hostNodeId.length <= 200,
      m('srvdevices.join.badResponse')
    );
    const code = confirmationCode({ requestId: response.requestId, publicKeyHash: keys.publicKeyHash, hostFingerprint: pin, hostNodeId: response.hostNodeId });
    await this.write(
      this.file,
      {
        phase: 'waiting',
        url: origin,
        fingerprint: pin,
        hostNodeId: response.hostNodeId,
        name: deviceName,
        shared: [...chosen],
        requestId: response.requestId,
        expiresAt: response.expiresAt,
        code,
        startedAt: this.now(),
        publicKey: keys.publicKey,
        privateKey: keys.privateKey
      }
    );
    return this.status();
  }
  // 승인 응답을 확인한다. 승인되면 한 번만 내려받아 복호하고 0600으로 저장한 뒤 개인키를 지운다.
  async poll() {
    const s = await this.read();
    if (s.phase === 'joining' && s.payload) return this.complete(s, s.payload);
    if (s.phase !== 'waiting') return this.status();
    const epoch = this.epoch || 0;
    let response;
    try {
      response = await this.request({ url: s.url, fingerprint: s.fingerprint }, 'GET', `/join/result/${encodeURIComponent(s.requestId)}`);
    }
    catch (error) {
      // 기다리는 사이 reset이 있었다면 늦게 실패한 옛 poll이 새 참가(새 개인키)나 지운 상태를 덮어쓰지 않는다.
      if (epoch !== (this.epoch || 0)) return this.status();
      this.pollError = error.message;
      this.pollErrorMsg = error.msg || null;
      if (this.now() > s.expiresAt) { await this.write(this.file, this.finished(s, 'expired', m('srvdevices.join.approvalTimeout'))); }
      return this.status();
    }
    // 이 검사와 아래 쓰기 사이의 몇 ms 사이에 reset이 끼어드는 경쟁은 남아 있다(reset은 사용자 동작이고 쓰기는 곧바로 이어진다).
    if (epoch !== (this.epoch || 0)) return this.status();      // 기다리는 사이 reset이 있었다면 늦게 온 응답으로 합류를 끝내지 않는다
    this.pollError = null;
    if (response.status === 'pending') return this.status();
    if (['rejected', 'expired', 'delivered'].includes(response.status)) {
      await this.write(
        this.file,
        this.finished(
          s,
          response.status === 'delivered' ? 'failed' : response.status,
          response.status === 'delivered' ? m('srvdevices.join.delivered') : response.status === 'rejected' ? m('srvdevices.join.rejected') : m('srvdevices.join.expired')
        )
      );
      return this.status();
    }
    check(response.status === 'approved', m('srvdevices.join.badResponse'));
    let payload;
    try {
      payload = openEnvelope(response.envelope, { publicKey: s.publicKey, privateKey: s.privateKey });
    }
    catch (error) {
      await this.write(this.file, this.finished(s, 'failed', error.msg || error.message));
      return this.status();
    }
    if (payload.joinRequestId !== undefined && payload.joinRequestId !== s.requestId) {
      await this.write(this.file, this.finished(s, 'failed', m('srvdevices.join.requestMismatch')));
      return this.status();
    }
    if (!Number.isFinite(payload.expiresAt) || this.now() > payload.expiresAt) {      // 늦게 받은 봉투의 일회 관측 키는 이미 만료됐다. 자격을 쓰지 않고 다시 참가하게 한다.
      await this.write(this.file, this.finished(s, 'expired', m('srvdevices.join.responseExpired')));
      return this.status();
    }
    check(
      payload.hostNodeId === s.hostNodeId
        && payload.resource?.credential?.nodeId === this.authority.nodeId
        && payload.resource.credential.nativeId === `device:${this.authority.nodeId}`
        && payload.resource.credential.hubId === s.hostNodeId,
      m('srvdevices.join.credentialMismatch')
    );
    const resource = payload.resource;
    check(
      /^[a-f0-9]{64}$/.test(resource.fingerprint)
        && typeof resource.credential.token === 'string'
        && resource.credential.token.length >= 32
        && Array.isArray(resource.shared),
      m('srvdevices.join.credentialFormat')
    );
    new URL(resource.url);
    // 승인 응답은 한 번만 내려받으므로 복호한 내용을 먼저 'joining' 상태로 저장한다(0600). 자격·manifest·관측 파일을 쓰다 멈춰도 다음 poll이 이어서 마무리한다.
    const { privateKey, publicKey, ...rest } = s;
    await this.write(this.file, { ...rest, phase: 'joining', payload });
    return this.complete(s, payload);
  }
  // 시작할 때 한 번: 합류를 마무리하다 멈춘 상태('joining')면 저장된 응답으로 이어서 끝낸다(네트워크를 쓰지 않는다).
  async resume() {
    const s = await this.read();
    if (s.phase === 'unjoining') {      // 합류 정보를 지우다 멈췄다면 마저 지운다(지우는 단계는 몇 번 해도 같다)
      await this.unjoin(s);
      await this.clearJoinFiles();
      return this.status();
    }
    return s.phase === 'joining' && s.payload ? this.complete(s, s.payload) : null;
  }
  async clearJoinFiles() {
    this.removalReported = null;
    this.stateEpoch++;this.stateWrites++;
    try { await fs.unlink(this.file).catch(() => {}); }
    finally { this.stateWrites--;this.stateEpoch++; }
    await fs.unlink(this.observationFile).catch(() => {});
  }
  // 'joining' 상태에서 자격·manifest·관측 파일을 쓰고 마지막에 'joined'로 확정한다. 같은 내용을 다시 써도 결과가 같다(재개 가능).
  async complete(s, payload) {
    // 저장된 joining 상태를 재개할 때도 자격을 쓰기 전에 요청 연결 정보를 확인한다.
    if (payload.joinRequestId !== undefined && payload.joinRequestId !== s.requestId) {
      await this.write(this.file, this.finished(s, 'failed', m('srvdevices.join.requestMismatch')));
      return this.status();
    }
    const resource = payload.resource;
    await this.write(this.credentialFile, resource.credential);
    // 다시 합류하면 이전 합류에서 자동 발급한 에이전트 자격(폐기 표시 포함)은 모두 버리고 새로 요청한다. 직접 발급한 자격 항목만 남긴다.
    let manifest = { version: 1, hubId: s.hostNodeId, agents: {} };
    try {
      const old = JSON.parse((await this.open(this.manifestFile)).toString());
      if (old.hubId === s.hostNodeId && old.agents && typeof old.agents === 'object') {
        for (const [nativeId, entry] of Object.entries(old.agents)) {
          if (entry.issued !== true && !entry.revokedAt) {
            manifest.agents[nativeId] = entry;
            continue;
          }
          const file = entry.credentialFile;
          if (typeof file === 'string' && file !== this.credentialFile) await fs.unlink(file).catch(() => {});
        }
      }
    } catch {}
    manifest = {
      ...manifest,
      version: 1,
      hubId: s.hostNodeId,
      url: resource.url,
      fingerprint: resource.fingerprint,
      shared: resource.shared,
      agents: { ...manifest.agents, [`device:${this.authority.nodeId}`]: { credentialFile: this.credentialFile } }
    };
    await this.write(this.manifestFile, manifest);
    this.authority.manifestPath = this.manifestFile;
    this.authority.resetConnectionState();
    this.authority.clearHubState();      // 비워 둔 사본에 늦게 쓰인 옛 호스트 상태가 남아 있어도 새 합류를 막지 않는다
    this.authority.configure({ enabled: true, hostNodeId: s.hostNodeId });
    // 관측 연결 정보(일회 키 포함)는 0600 파일에만 두고, 연결에 실패해도 "다시 연결"로 같은 값을 다시 쓸 수 있게 한다.
    let observation = 'none', observationReason = null;
    if (payload.observation && payload.observation.nodeId !== s.hostNodeId) {
      observation = 'failed';
      observationReason = m('srvdevices.join.foreignObservation');
    }
    else if (payload.observation && this.observer) {
      const saved = {
        nodeId: s.hostNodeId,
        name: payload.hostName || defaultHostName(),
        url: payload.observation.url,
        fingerprint: payload.observation.fingerprint,
        key: payload.observation.key
      };
      await this.write(this.observationFile, saved);
      try {
        this.observer.connect({ ...saved, shareAll: true });
        observation = 'connected';
      }
      catch (error) {
        observation = 'failed';
        observationReason = sliced(error, 200);
      }
    }
    await this.write(
      this.file,
      {
        phase: 'joined',
        url: s.url,
        fingerprint: s.fingerprint,
        hostNodeId: s.hostNodeId,
        ...(payload.joinRequestId === undefined ? {} : { joinRequestId: payload.joinRequestId }),
        hostName: payload.hostName || null,
        name: s.name,
        shared: resource.shared,
        joinedAt: this.now(),
        observation,
        observationReason: observationReason && String(observationReason),
        ...(isMsg(observationReason) ? { observationReasonMsg: observationReason } : {})
      }
    );
    this.store.event('device.join.completed', { hostNodeId: s.hostNodeId, shared: resource.shared.length }, this.now());
    return this.status();
  }
  // 합류·다시 연결의 기본 공유 범위는 shareAll: 교환 때마다 이 기기의 로컬 프로젝트 전부(연결 뒤에 생긴 것 포함). 고급 접기에서 특정 프로젝트만 고르면 shareAll이 꺼진다. 주관 기기는 자기 프로젝트를 참여 기기에 공유하지 않는다.
  // 시작할 때 한 번: 이전 버전이 합류 시점의 프로젝트 목록으로 고정한 주관 기기 연결을 전부 공유로 옮긴다.
  // 서버 시작 때 한 번: 멈춘 합류·정리를 마무리하고 이전 버전의 연결을 옮긴다. 하나가 실패해도 서버 시작을 막지 않고 이유를 남긴다.
  async startupRecover() {
    this.startupFailure = null;      // 다시 실행해 성공하면 이전 실패 표시는 사라진다
    for (const step of ['resume', 'migratePaired', 'migrateShareAll', 'startupReconnect']) {
      try {
        await this[step]();
      }
      catch (error) {
        const text = m('srvdevices.join.startupFailed', step, sliced(error, 160));
        this.startupFailure = { ...setMsg({}, 'text', text), phase: (await this.read().catch(() => ({}))).phase || null };
        this.store.event('device.join.resume_failed', { step, reason: String(error.message).slice(0, 200) }, this.now());
      }
    }
  }
  async startupReconnect() {
    await this.autoReconnect({ force: true });      // 시작 때 연결이 끊겨 있으면 한 번 바로 다시 연결해 본다
  }
  async migrateShareAll() {
    const s = await this.read();
    return s.phase === 'joined' && s.hostNodeId && this.observer ? this.observer.setShareAll(s.hostNodeId, true) : false;
  }
  // 시작할 때 한 번: 이전 버전이 만든 연결이 이미 장기 자격으로 바뀌었는데 paired 표시가 없으면 붙인다("다시 연결"이 장기 자격을 덮어쓰지 않도록).
  async migratePaired() {
    const s = await this.read();
    if (s.phase !== 'joined' || !s.hostNodeId || !this.observer) return false;
    let saved;
    try {
      saved = JSON.parse((await this.open(this.observationFile)).toString());
    } catch {
      return false;
    }
    return this.observer.markPaired(s.hostNodeId, saved.key);
  }
  // 주관 기기와의 관측 연결의 실제 상태(마지막 수신 시각과 오류). 비밀은 포함하지 않는다.
  observationPeer(s) {
    const peer = s.hostNodeId ? this.observer?.status().peers.find(p => p.id === s.hostNodeId) : null;
    return peer ? { receivedAt: peer.receivedAt || null, lastError: peer.lastError || null, stale: Boolean(peer.stale),
      ...(peer.lastError && peer.lastErrorMsg ? { lastErrorMsg: peer.lastErrorMsg } : {}) } : null;
  }
  // 자동 재연결(WO-5 ③): 합류한 참여 기기에서 관측 연결이 끊겨 있으면(실패 표시·오래된 상태·오류·예약 서버에 닿지 않음) 같은 저장된 연결 정보로 다시 시도한다.
  // 1분마다(force는 바로) 시도하고, 시도했는데도 다음 확인에서 여전히 끊겨 있으면 실패로 센다. 5번 이어지면(약 5분) 결정함에 알린다.
  // 새 신뢰를 만들지 않는다: 이미 합류해 받은 연결 정보를 다시 쓸 뿐이다.
  async needsReconnect(s) {
    if (s.phase !== 'joined' || !s.hostNodeId || !this.observer) return false;
    const peer = this.observationPeer(s);
    return s.observation === 'failed' || Boolean(peer && (peer.lastError || peer.stale)) || this.authority.unreachableSince() !== null;
  }
  // 틱과 "다시 연결"이 동시에 돌지 않게 한다: 시도 중이면 틱은 건너뛰고, 사용자의 재시도는 그 시도가 끝나기를 기다린 뒤 한다.
  async exclusive(work, { wait }) {
    while (this.reconnecting) {      // 기다리는 호출이 여럿이어도 앞 시도가 끝난 뒤 하나씩만 진행한다
      if (!wait) return false;
      await this.reconnecting.catch(() => {});
    }
    const run = Promise.resolve().then(work);
    this.reconnecting = run;
    try {
      return await run;
    } finally {
      if (this.reconnecting === run) this.reconnecting = null;
    }
  }
  autoReconnect(options = {}) {
    return this.exclusive(() => this.autoReconnectNow(options), { wait: false });
  }
  async autoReconnectNow({ force = false } = {}) {
    const s = await this.read(), state = this.reconnect;
    if (!(await this.needsReconnect(s))) {
      Object.assign(state, { failures: 0, since: null, attempted: false, host: null, nextAt: 0 });
      return false;
    }
    if (!force && this.now() < state.nextAt) return false;      // 실패가 이어지면 간격을 늘린다(백오프)
    if (state.attempted) state.failures += 1;      // 지난 시도 뒤에도 끊겨 있다
    state.since ??= this.now();
    state.attempted = true;
    state.nextAt = this.now() + reconnectDelay(state.failures);
    state.host = { hostNodeId: s.hostNodeId, joinedAt: s.joinedAt, name: s.hostName || '' };      // 결정함이 동기로 읽을 수 있게 기억한다
    try {
      await this.reconnectObservation();
    } catch {
      return false;      // 이유는 observationReason에 남고, 다음 확인에서 다시 센다
    }
    return true;
  }
  startAutoReconnect({ intervalMs = 60000 } = {}) {
    this.stopAutoReconnect();
    this.reconnectTimer = setInterval(() => { this.autoReconnect().catch(() => {}); }, intervalMs);
    this.reconnectTimer.unref();
  }
  stopAutoReconnect() {
    clearInterval(this.reconnectTimer);
    this.reconnectTimer = null;
  }
  // 결정함이 읽는 값(동기): 자동 재연결이 5번 이어서 실패했을 때만 { 주관 기기 이름·id·합류 시각, 시도 횟수, 시작 시각 }, 아니면 null.
  reconnectNotice() {
    const state = this.reconnect;
    return state.failures >= RECONNECT_NOTICE_AFTER && state.host ? { ...state.host, failures: state.failures, since: state.since } : null;
  }
  // 결정함 "다시 연결": 바로 한 번 다시 연결해 보고 성공하면 센 횟수를 지운다. 실패하면 이유와 함께 오류를 낸다.
  retryNow() {
    return this.exclusive(async () => {
      await this.reconnectObservation();
      Object.assign(this.reconnect, { failures: 0, since: null, attempted: false, host: null, nextAt: 0 });
      return this.status();
    }, { wait: true });
  }
  // "다시 연결": 저장된 관측 연결 정보(0600 파일)로 같은 연결을 다시 시도한다.
  async reconnectObservation() {
    const s = await this.read();
    check(s.phase === 'joined' && this.observer, m('srvdevices.join.reconnectOnlyJoined'), 409);
    let saved;
    try {
      saved = JSON.parse((await this.open(this.observationFile)).toString());
    }
    catch (error) {
      if (error.code === 'ENOENT') throw new Fault(m('srvdevices.join.noSavedObservation'), 409);
      throw error;
    }
    check(saved.nodeId === s.hostNodeId, m('srvdevices.join.savedMismatch'), 409);
    try {
      this.observer.connect({ ...saved, shareAll: true, reuseLongTerm: true });
    }
    catch (error) {
      const cause = sliced(error, 200);
      await this.write(this.file, { ...s, observation: 'failed', observationReason: String(cause), ...(isMsg(cause) ? { observationReasonMsg: cause } : {}) });
      throw new Fault(m('srvdevices.join.reconnectFailed', cause), 409);
    }
    await this.write(this.file, { ...s, observation: 'connected', observationReason: null });
    this.store.event('device.observation.reconnected', { hostNodeId: s.hostNodeId }, this.now());
    return this.status();
  }
  finished(s, phase, reason) {
    return { phase, url: s.url, fingerprint: s.fingerprint, hostNodeId: s.hostNodeId, name: s.name, shared: s.shared, reason: String(reason),
      ...(isMsg(reason) ? { reasonMsg: reason } : {}), finishedAt: this.now() };
  }
  // 주관 기기가 이 기기를 내보냈는지 확인한다. 근거는 기기 자격이 401로 거절된 것(removedByHost)뿐이다(오프라인 중에 내보냈어도 다음 pump에서 드러난다).
  // 관측 연결만 거절되면(관측만 폐기됐을 수 있다) 'removed'로 보지 않고 관측 실패와 "다시 연결" 안내만 남긴다.
  async detectRemoval() {
    const s = await this.read();
    if (s.phase !== 'joined') return false;
    if (this.authority.removedByHost) {
      const marker = `${s.hostNodeId}:${s.joinedAt}`;
      // 같은 합류에 대한 중복 감지(동시에 도는 status와 주기 확인)는 한 번만 처리한다
      if (this.removalReported === marker) return false;
      this.removalReported = marker;
      await this.write(this.file, { ...this.finished(s, 'removed', m('srvdevices.join.removedByHost')), joinedAt: s.joinedAt });
      this.store.event('device.removed_by_host', { hostNodeId: s.hostNodeId }, this.now());
      return true;
    }
    const peer = this.observer?.status().peers.find(p => p.id === s.hostNodeId);
    if (/\(401\)/.test(peer?.lastError || '') && s.observation !== 'failed') {
      await this.write(this.file, setMsg({ ...s, observation: 'failed' }, 'observationReason', m('srvdevices.join.observationRejected')));
    } else if (s.observation === 'failed' && peer?.receivedAt && !peer.lastError && !peer.stale) {
      // 이후 교환이 성공하면 실패 표시를 거둔다
      await this.write(this.file, { ...s, observation: 'connected', observationReason: null });
    }
    return false;
  }
  // 참가 상태를 지우고 처음부터 다시 참가할 수 있게 한다.
  // 합류한 기기는 내보내진 것이 확인됐거나(removed), 주관 기기에 3분 넘게 닿지 않아 확인할 수 없을 때만 가능하다.
  // (서버가 꺼진 채 내보내졌을 수 있다)
  // 합류했던 기기는 기기 자격·manifest·에이전트 자격·주관 기기 설정·관측 연결까지
  // 모두 지워 실제로 미합류 상태로 만든다.
  async reset({ force = false } = {}) {
    await this.detectRemoval();
    const s = await this.read();
    check(s.phase !== 'joining', m('srvdevices.join.finishing'), 409);
    this.epoch = (this.epoch || 0) + 1;      // 진행 중이던 poll의 늦은 결과는 버린다
    // 합류한 기기는 내보내진 것이 확인됐거나(removed), 연결이 3분 넘게 끊겼거나, 정리가 중간에 멈춰 연결 설정만 꺼져 있을 때만 지울 수 있다.
    const lost = s.phase === 'joined' && (this.authority.unreachableSince() !== null || !this.authority.remote());
    const message = m('srvdevices.join.mustRemove');
    check(s.phase !== 'joined' || lost, message, 409);
    const work = s.phase === 'joined' ? this.openWork() : { reservations: 0, goals: 0 };
    if (work.reservations || work.goals) {
      const detail = `열린 예약 ${work.reservations}건, 끝나지 않은 목표 ${work.goals}건이 주관 기기에 남습니다. `
        + '주관 기기에서 이 기기를 내보내야 합니다(강제로 지우면 주관 기기에서 이 기기를 강제로 내보내야 예약이 풀립니다).';
      check(force && lost, `이 기기의 에이전트에 ${detail}`, 409);
      this.store.event('device.join.reset_forced', { reservations: work.reservations, runs: work.goals }, this.now());
      this.blockGoals();
    }
    if (lost) this.store.event('device.join.reset_unreachable', { hostNodeId: s.hostNodeId }, this.now());
    if (['joined', 'removed', 'unjoining'].includes(s.phase)) await this.unjoin(s);
    await this.clearJoinFiles();
    return this.status();
  }
  // 이 기기 에이전트의 열린 예약 수(로컬 스냅샷 사본과 보내지 못한 예약 의도)와 끝나지 않은 예약 목표 수.
  openWork() {
    const open = ['queued', 'reserved', 'running', 'uncertain'], state = this.authority.state();
    const mine = r => r.nodeId === this.authority.nodeId && open.includes(r.status);
    const reservations = (state.snapshot.reservations || []).filter(mine).length
      + state.outbox.filter(o => o.status !== 'done' && o.input?.action === 'reserve').length;
    const goals = this.store.all('runs').filter(r => reserving(r) && !executionEnded(r.status)).length;
    return { reservations, goals };
  }
  // 강제로 지운 기기의 끝나지 않은 예약 목표는 예약 연결이 없으므로 멈춘 이유를 적어 blocked로 둔다.
  blockGoals() {
    for (const run of this.store.all('runs').filter(r => reserving(r) && !executionEnded(r.status))) {
      transition(run, 'blocked');
      setMsg(run, 'reason', m('srvdevices.join.forcedBlocked'));
      this.store.put('runs', run);
    }
  }
  async unjoin(s) {
    // 정리 도중 멈춰도 다음 시작 때 이어서 끝낼 수 있게 먼저 표시를 남긴다(0600).
    await this.write(this.file, { phase: 'unjoining', hostNodeId: s.hostNodeId, name: s.name || null, startedAt: this.now() });
    this.authority.disconnect();
    try {
      this.observer?.revoke(s.hostNodeId);
    } catch { /* 이미 폐기됐거나 연결이 없다 */ }
    await fs.unlink(this.credentialFile).catch(() => {});
    let manifest = null;
    try {
      manifest = JSON.parse((await this.open(this.manifestFile)).toString());
    } catch { /* 파일이 없다 */ }
    const kept = {};
    for (const [nativeId, entry] of Object.entries(manifest?.agents || {})) {
      // 직접 발급한 자격은 사용자의 것이라 남긴다.
      if (!nativeId.startsWith('device:') && entry.issued !== true) {
        kept[nativeId] = entry;
        continue;
      }
      if (typeof entry.credentialFile === 'string') await fs.unlink(entry.credentialFile).catch(() => {});
    }
    if (Object.keys(kept).length) await this.write(this.manifestFile, { ...manifest, agents: kept });
    else await fs.unlink(this.manifestFile).catch(() => {});
    this.store.event('device.join.unjoined', { hostNodeId: s.hostNodeId }, this.now());
  }
}
