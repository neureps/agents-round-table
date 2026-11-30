import { check } from '../core/util.js';
import { m } from '../../public/i18n/index.js';

// 기기 목록 하나. 합류한 참여 기기(JoinHost), 관측 연결(PeerObserver), 에이전트 자격(ResourceHost)을 기기(nodeId) 하나로 묶어 읽고,
// 기기를 제거할 때 그 기기의 모든 자격과 공유 하드웨어와 관측 연결을 함께 폐기한다. 새 저장소는 없고 기존 meta 레코드를 그대로 읽는다.
// 레코드: {nodeId, name, role: 'host'|'participant', joined, joinedAt, shared: [localId], hardware: [{...}], agents: [{agent, issuedAt}],
//   observation: {peerId, transport, receivedAt, lastError, stale, staleAt, shareLimit} | null}
export class DeviceRegistry {
  constructor({ authority, observer, join, resourceHost }) {
    this.authority = authority;
    this.observer = observer;
    this.join = join;
    this.resourceHost = resourceHost;
  }
  observation(peerId) {
    const peer = peerId ? this.observer?.status().peers.find(p => p.id === peerId) : null;
    return peer
      ? {
        peerId: peer.id,
        transport: peer.transport,
        receivedAt: peer.receivedAt || null,
        lastError: peer.lastError || null,
        stale: Boolean(peer.stale),
        staleAt: peer.staleAt || null,
        shareLimit: peer.shareLimit || null,
        ...(peer.lastError && peer.lastErrorMsg ? { lastErrorMsg: peer.lastErrorMsg } : {}),
        ...(peer.shareLimit && peer.shareLimitMsg ? { shareLimitMsg: peer.shareLimitMsg } : {})
      }
      : null;
  }
  hardwareOf(nodeId) {
    return (
      this.authority.sharedHardware?.list() || []
    ).filter(r => r.nodeId === nodeId).map(r => ({ id: r.id, localId: r.localId, kind: r.kind, name: r.name, status: r.status }));
  }
  // 이 기기가 주관 기기라면 자기 자신과 합류한 참여 기기들을, 참여 기기라면 자기 자신과 합류한 주관 기기를 돌려준다.
  async list() {
    const self = { nodeId: this.authority.nodeId, name: this.observer?.node.name || null };
    const hostId = this.authority.config().hostNodeId, host = this.authority.config().enabled && hostId === this.authority.nodeId;
    const records = [{ ...self, role: host ? 'host' : 'participant', joined: true, joinedAt: null, shared: [], hardware: [], agents: [], observation: null }];
    for (const device of this.join?.host?.state().devices || []) {
      records.push({
        nodeId: device.nodeId,
        name: device.name,
        role: 'participant',
        joined: true,
        joinedAt: device.joinedAt,
        shared: [...(device.shared || [])],
        hardware: this.hardwareOf(device.nodeId),
        agents: this.resourceHost?.agentCredentials(device.nodeId) || [],
        lastContactAt: this.resourceHost?.lastContact(device.nodeId) ?? null,
        observation: this.observation(device.peerId)
      });
    }
    // 참여 기기에서 보는 주관 기기: 합류 상태 파일의 hostNodeId가 기준이다(관측 연결만으로는 주관 기기로 보지 않는다).
    const client = await this.join?.client.read().catch(() => null);
    if (client?.phase === 'joined' && client.hostNodeId && client.hostNodeId !== this.authority.nodeId) {
      const peer = this.observer?.status().peers.find(p => p.id === client.hostNodeId);
      records.push({
        nodeId: client.hostNodeId,
        name: client.hostName || peer?.name || null,
        role: 'host',
        joined: true,
        joinedAt: client.joinedAt || null,
        shared: [...(client.shared || [])],
        hardware: [],
        agents: [],
        observation: this.observation(client.hostNodeId)
      });
    }
    // 합류하지 않고 관측만 수동으로 연결한 기기
    const known = new Set(records.map(r => r.nodeId));
    for (const peer of this.observer?.status().peers || [])
      if (!known.has(peer.id))
        records.push({
          nodeId: peer.id,
          name: peer.name,
          role: 'participant',
          joined: false,
          joinedAt: null,
          shared: [],
          hardware: [],
          agents: [],
          observation: this.observation(peer.id)
        });
    return records;
  }
  async get(nodeId) { return (await this.list()).find(record => record.nodeId === nodeId) || null; }
  // 합류한 기기는 예약 자격·에이전트 자격·공유 하드웨어·관측 권한을 모두 폐기하고, 관측만 연결한 기기는 관측 권한만 폐기한다.
  async remove(nodeId, { force = false } = {}) {
    const record = await this.get(nodeId);
    check(record && record.nodeId !== this.authority.nodeId, m('srvdevices.registry.noDevice'), 404);
    check(record.role !== 'host', m('srvdevices.registry.removeHost'), 409);
    if (record.joined) await this.join.host.remove(nodeId, { force });
    else this.observer.revoke(nodeId);
    return this.list();
  }
}
