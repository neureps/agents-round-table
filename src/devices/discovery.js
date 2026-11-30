// 주관 기기 자동 탐색(WO-5 ②): LAN은 mDNS(_roundtable._tcp, node:dgram, 의존성 없음), Tailscale은 읽기 전용 `tailscale status --json`의 피어 주소로 후보를 만든다.
// 광고는 참가 받기 창이 열려 있는 동안만 하고, 이 서비스의 질의에만 답하며 다른 mDNS 서비스는 건드리지 않는다. 창이 닫히면 goodbye(TTL 0)를 보낸다.
// 광고에는 사용자가 정한 기기 이름과 지문 해시 앞 8자(표시용)만 들어 있다. 신뢰는 6자리 확인 코드와 고정된 TLS 지문이 정하고 광고는 후보 표시일 뿐이다.
import dgram from 'node:dgram';
import crypto from 'node:crypto';
import { tailscaleStatus } from './tailscale.js';
import { lanAddress } from '../core/tls.js';
import { terminalLanguage } from '../core/system-language.js';

export const SERVICE = '_roundtable._tcp.local';
const MDNS_ADDRESS = '224.0.0.251', MDNS_PORT = 5353, MAX_PACKET = 1500, MAX_FOUND = 16, DEFAULT_NAMES = { ko: 'Roundtable 주관 기기', en: 'Roundtable host device' };
const TYPE = { A: 1, PTR: 12, TXT: 16, SRV: 33 };

// ---- DNS 패킷(필요한 범위만) --------------------------------------------------------------------------------------------------------
function encodeName(name) {
  const parts = name.split('.').filter(Boolean).map(label => Buffer.from(label, 'utf8'));
  for (const part of parts) if (part.length === 0 || part.length > 63) throw new Error('label length');
  return Buffer.concat([...parts.flatMap(part => [Buffer.from([part.length]), part]), Buffer.from([0])]);
}
const u16 = value => { const b = Buffer.alloc(2); b.writeUInt16BE(value); return b; };
const u32 = value => { const b = Buffer.alloc(4); b.writeUInt32BE(value); return b; };
const record = (name, type, ttl, data) => Buffer.concat([encodeName(name), u16(type), u16(1), u32(ttl), u16(data.length), data]);
export const encodeQuery = () => Buffer.concat([u16(0), u16(0), u16(1), u16(0), u16(0), u16(0), encodeName(SERVICE), u16(TYPE.PTR), u16(1)]);

// 서비스 한 개의 응답(PTR+SRV+TXT+A). ttl이 0이면 goodbye다.
export function encodeResponse(service, ttl = 120) {
  const instance = `${service.instance}.${SERVICE}`, target = `${service.instance}.local`;
  const text = [`v=1`, `n=${service.name}`, `f=${service.fingerprint8}`].map(item => {
    const bytes = Buffer.from(item, 'utf8').subarray(0, 200);
    return Buffer.concat([Buffer.from([bytes.length]), bytes]);
  });
  const srv = Buffer.concat([u16(0), u16(0), u16(service.port), encodeName(target)]);
  const answers = [record(SERVICE, TYPE.PTR, ttl, encodeName(instance)), record(instance, TYPE.SRV, ttl, srv),
    record(instance, TYPE.TXT, ttl, Buffer.concat(text)), record(target, TYPE.A, ttl, Buffer.from(service.address.split('.').map(Number)))];
  return Buffer.concat([u16(0), u16(0x8400), u16(0), u16(answers.length), u16(0), u16(0), ...answers]);
}

// 안전하게 읽는다: 길이를 넘는 읽기·압축 포인터 순환·너무 많은 항목은 버린다. 실패하면 null.
export function parsePacket(buffer) {
  if (!Buffer.isBuffer(buffer) || buffer.length < 12 || buffer.length > MAX_PACKET) return null;
  try {
    let at = 12;
    const readName = start => {      // 압축 포인터 순환은 아래 guard(64번)가 끊는다
      const labels = [];
      let position = start, end = null;
      for (let guard = 0; guard < 64; guard++) {
        const length = buffer[position];
        if (length === undefined) throw new Error('truncated');
        if (length === 0) return { name: labels.join('.'), next: end ?? position + 1 };
        if ((length & 0xc0) === 0xc0) {
          end ??= position + 2;
          position = ((length & 0x3f) << 8) | buffer[position + 1];
          if (position >= buffer.length) throw new Error('bad pointer');
          continue;
        }
        if (length > 63 || position + 1 + length > buffer.length) throw new Error('bad label');
        labels.push(buffer.toString('utf8', position + 1, position + 1 + length));
        position += 1 + length;
      }
      throw new Error('too long');
    };
    const flags = buffer.readUInt16BE(2), counts = [4, 6, 8, 10].map(offset => buffer.readUInt16BE(offset));
    if (counts.some(n => n > 32)) return null;
    const questions = [], records = [];
    for (let i = 0; i < counts[0]; i++) {
      const { name, next } = readName(at);
      questions.push({ name, type: buffer.readUInt16BE(next) });
      at = next + 4;
    }
    for (let i = 0; i < counts[1] + counts[2] + counts[3]; i++) {
      const { name, next } = readName(at);
      const type = buffer.readUInt16BE(next), ttl = buffer.readUInt32BE(next + 4), length = buffer.readUInt16BE(next + 8), data = next + 10;
      if (data + length > buffer.length) throw new Error('bad rdata');
      const item = { name, type, ttl };
      if (type === TYPE.PTR) item.target = readName(data).name;
      else if (type === TYPE.SRV) Object.assign(item, { port: buffer.readUInt16BE(data + 4), target: readName(data + 6).name });
      else if (type === TYPE.A && length === 4) item.address = [...buffer.subarray(data, data + 4)].join('.');
      else if (type === TYPE.TXT) {
        item.text = [];
        for (let p = data; p < data + length;) {
          const size = buffer[p];
          if (p + 1 + size > data + length) throw new Error('bad txt');      // 항목이 이 레코드의 끝을 넘으면 패킷을 버린다
          item.text.push(buffer.toString('utf8', p + 1, p + 1 + size));
          p += 1 + size;
        }
      }
      records.push(item);
      at = data + length;
    }
    return { response: Boolean(flags & 0x8000), questions, records };
  } catch {
    return null;
  }
}

// 응답 패킷 하나에서 탐색 결과 하나를 만든다(goodbye·다른 서비스·모양이 틀린 것은 null). 이름은 출력 가능한 글자 40자까지만 쓴다.
export function serviceFrom(packet, sender) {
  if (!packet?.response) return null;
  const ptr = packet.records.find(r => r.type === TYPE.PTR && r.name === SERVICE && r.ttl > 0);
  if (!ptr) return null;
  const srv = packet.records.find(r => r.type === TYPE.SRV && r.name === ptr.target);
  const txt = packet.records.find(r => r.type === TYPE.TXT && r.name === ptr.target);
  if (!srv || !txt) return null;
  const fields = Object.fromEntries((txt.text || []).map(item => [item.slice(0, item.indexOf('=')), item.slice(item.indexOf('=') + 1)]));
  // 주소는 패킷 안의 A 레코드가 아니라 실제로 응답을 보낸 주소를 쓴다(남이 다른 기기의 주소를 대신 광고하지 못하게).
  const address = sender;
  if (fields.v !== '1' || !/^[0-9a-f]{8}$/.test(fields.f || '') || !srv.port || !lanAddress(address || '')) return null;
  const name = String(fields.n || '').replace(/[^\p{L}\p{N} ._()\-]/gu, '').trim().slice(0, 40) || null;
  return { address, port: srv.port, name, fingerprint8: fields.f, source: 'mdns' };
}

export const fingerprint8 = fingerprint => crypto.createHash('sha256').update(String(fingerprint).toLowerCase().replace(/[^a-f0-9]/g, ''))
  .digest('hex').slice(0, 8);

// ---- 광고(주관 기기) -------------------------------------------------------------------------------------------------------------------
export class LanAdvertiser {
  // port·multicast는 시험에서만 바꾼다(기본: 5353과 멀티캐스트 가입).
  constructor({ createSocket = dgram.createSocket, port = MDNS_PORT, multicast = true, now = Date.now, onDiagnostic = () => {} } = {}) {
    Object.assign(this, { createSocket, port, multicast, now, onDiagnostic });
    this.socket = null;
    this.service = null;
    this.answered = new Map();      // 보낸 주소별 마지막 응답 시각(최대 64개, 오래된 것부터 지운다)
  }
  get active() { return this.socket !== null; }
  async start({ name, port, address, fingerprint }) {
    await this.stop();
    const label = crypto.randomBytes(4).toString('hex');      // 창을 열 때마다 새로 만든다(기기를 계속 따라다닐 수 없게 노드 ID는 쓰지 않는다)
    const service = { instance: `rt-${label}`, name: String(name || '').trim().slice(0, 40) || DEFAULT_NAMES[terminalLanguage()],
      port, address, fingerprint8: fingerprint8(fingerprint) };
    const socket = this.createSocket({ type: 'udp4', reuseAddr: true });
    socket.on('error', () => {});
    socket.on('message', (message, remote) => this.onMessage(message, remote));
    try {
      await new Promise((resolve, reject) => { socket.once('error', reject); socket.bind(this.port, this.multicast ? '0.0.0.0' : address, resolve); });
    } catch (error) {
      await new Promise(resolve => { try { socket.close(resolve); } catch { resolve(); } });      // 실패해도 소켓을 남기지 않는다
      throw error;
    }
    if (this.multicast) {
      try {
        socket.addMembership(MDNS_ADDRESS, address);
        socket.setMulticastInterface(address);
        socket.setMulticastTTL(255);
        socket.setMulticastLoopback(true);
      } catch {
        this.onDiagnostic({ event: 'discovery.advertise_degraded' });      // 멀티캐스트 가입 실패: 직접 질의에만 답한다(주소는 남기지 않는다)
      }
    }
    this.socket = socket;
    this.service = service;
    this.send(encodeResponse(service), this.multicast ? { address: MDNS_ADDRESS, port: MDNS_PORT } : null);
  }
  send(packet, to) {
    if (to) this.socket?.send(packet, to.port, to.address, () => {});
  }
  // 이 서비스의 PTR 질의에만 답한다. 보낸 곳이 사설 주소(LAN·Tailscale)나 링크 로컬(169.254)일 때만 답하고, 그 밖의 주소는 무시한다.
  // 보낸 쪽의 포트가 5353이 아니면(일반 질의) 그 주소로 직접, 5353이면 멀티캐스트로 답한다. 같은 보낸 주소에는 0.5초에 한 번만 답한다.
  allowedSender(address) {
    const text = String(address || '');
    return lanAddress(text);      // lanAddress가 사설(10·172.16/12·192.168), Tailscale(100.64/10), 링크 로컬(169.254)을 모두 포함한다
  }
  onMessage(message, remote) {
    if (!this.socket || message.length > MAX_PACKET || !this.allowedSender(remote?.address)) return;
    const packet = parsePacket(message);
    if (!packet || packet.response || !packet.questions.some(q => q.name.toLowerCase() === SERVICE && q.type === TYPE.PTR)) return;
    const now = this.now();
    if (now - (this.answered.get(remote.address) ?? -Infinity) < 500) return;
    const multicast = remote.port === MDNS_PORT && this.multicast;
    // 전체 상한: 멀티캐스트 응답은 1초에 한 번(RFC 6762), 유니캐스트를 포함한 전체는 슬라이딩 1초 창에서 20회까지. 송신 주소를 바꿔 가며 보내도 응답 수는 늘지 않는다.
    this.recent = (this.recent ?? []).filter(at => now - at < 1000);
    if (this.recent.length >= 20 || (multicast && now - (this.lastMulticast ?? -Infinity) < 1000)) return;
    this.recent.push(now);
    if (multicast) this.lastMulticast = now;
    this.answered.delete(remote.address);
    this.answered.set(remote.address, now);      // Map은 넣은 순서를 지키므로 맨 앞이 가장 오래된 주소다
    if (this.answered.size > 64) this.answered.delete(this.answered.keys().next().value);
    this.send(encodeResponse(this.service), multicast ? { address: MDNS_ADDRESS, port: MDNS_PORT } : { address: remote.address, port: remote.port });
  }
  // goodbye(TTL 0)를 보내고 닫는다. 켜져 있지 않으면 아무것도 하지 않는다.
  async stop() {
    const socket = this.socket;
    if (!socket) return;
    const goodbye = encodeResponse(this.service, 0);
    this.socket = null;
    if (this.multicast) await new Promise(resolve => socket.send(goodbye, MDNS_PORT, MDNS_ADDRESS, () => resolve()));
    this.goodbyes = (this.goodbyes || 0) + 1;
    await new Promise(resolve => socket.close(resolve));
  }
}

// ---- 탐색(참여 기기) -----------------------------------------------------------------------------------------------------------------
// targets를 주면 그 주소들에 직접 질의한다(시험). 기본은 멀티캐스트 그룹에 인터페이스별로 한 번씩 보낸다.
export async function browseLan({ addresses = [], targets = null, timeoutMs = 2000, createSocket = dgram.createSocket } = {}) {
  const found = new Map(), socket = createSocket({ type: 'udp4', reuseAddr: false });
  socket.on('error', () => {});
  socket.on('message', (message, remote) => {
    if (found.size >= MAX_FOUND) return;
    const service = serviceFrom(parsePacket(message), remote.address);
    if (service && !found.has(`${service.address}:${service.port}`)) found.set(`${service.address}:${service.port}`, service);
  });
  await new Promise((resolve, reject) => { socket.once('error', reject); socket.bind(0, resolve); });
  const query = encodeQuery();
  if (targets) for (const target of targets) socket.send(query, target.port, target.address, () => {});
  else {
    for (const address of addresses) {
      try {
        socket.setMulticastInterface(address);
        socket.setMulticastTTL(255);
        socket.send(query, MDNS_PORT, MDNS_ADDRESS, () => {});
      } catch {}
    }
  }
  await new Promise(resolve => setTimeout(resolve, timeoutMs));
  await new Promise(resolve => socket.close(resolve));
  return [...found.values()];
}

// ---- Tailscale 피어 -------------------------------------------------------------------------------------------------------------------
// 읽기 전용 `tailscale status`(src/devices/tailscale.js, 3초·이름 저장 없음·실패하면 빈 값)가 알려 준 온라인 피어 주소(100.64.0.0/10 IPv4)만 쓴다.
export const tailscalePeers = async options => (await tailscaleStatus(options)).peers;
// 피어 주소마다 참가 받기 포트에 지문 확인을 시도해 응답하는 곳만 후보로 둔다(동시에 8개, probe 하나당 1.5초).
// found에 찾는 대로 쌓으므로 바깥의 마감이 지나도 그때까지 찾은 것은 남는다. stop()이 참이거나 limit개를 채우면 남은 probe는 시작하지 않는다.
export async function probePeers(ips, { probe, port = 4321, found = [], limit = 16, probeMs = 1500, stop = () => false } = {}) {
  const queue = [...ips];
  const worker = async () => {
    for (let ip = queue.shift(); ip && !stop() && found.length < limit; ip = queue.shift()) {
      let timer;
      const controller = new AbortController();
      const attempt = Promise.resolve().then(() => probe(`https://${ip}:${port}`, { timeoutMs: probeMs, signal: controller.signal })).catch(() => null);
      const result = await Promise.race([attempt, new Promise(resolve => { timer = setTimeout(() => resolve(null), probeMs); })]);
      clearTimeout(timer);
      controller.abort();      // 결과가 버려지는 probe의 소켓이 남지 않게 닫는다
      if (result?.fingerprint && !stop() && found.length < limit) {
        found.push({ address: ip, port, name: null, fingerprint8: fingerprint8(result.fingerprint), source: 'tailscale' });
      }
    }
  };
  await Promise.all(Array.from({ length: 8 }, worker));
  return found;
}
