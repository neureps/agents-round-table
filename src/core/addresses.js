// 이 기기가 다른 기기에 알려 줄 수 있는 사설 주소 후보(WO-5). 기본값은 Tailscale 주소 > 사설 LAN 순이다(kind: tailscale | lan | cgnat).
// 내부(루프백) 인터페이스와 링크 로컬(169.254)은 후보가 아니다. 입력을 주면(시험) os.networkInterfaces() 모양의 객체를 쓴다.
import os from 'node:os';
import { lanAddress } from './tls.js';

const cgnat = address => {
  const [a, b] = address.split('.').map(Number);
  return a === 100 && b >= 64 && b <= 127;
};
// 순위 표: Tailscale 주소가 가장 먼저이고, 사설 LAN과 그 밖의 100.64/10(cgnat)은 같은 순위다.
const RANK = { tailscale: 0, lan: 1, cgnat: 1 };
// own: `tailscale status`가 알려 준 이 기기의 Tailscale 주소. 100.64/10 주소라도 여기 있을 때만 Tailscale이다(인터페이스 이름으로는 판단하지 않는다).
export function candidateAddresses(interfaces = os.networkInterfaces(), { own = [] } = {}) {
  const found = [];
  for (const [name, list] of Object.entries(interfaces || {})) {
    for (const entry of list || []) {
      const address = entry?.address;
      if (entry?.family !== 'IPv4' && entry?.family !== 4) continue;
      if (entry.internal || typeof address !== 'string' || !lanAddress(address) || address.startsWith('169.254.')) continue;      // 루프백은 internal 표시로 거른다
      found.push({ address, kind: cgnat(address) ? (own.includes(address) ? 'tailscale' : 'cgnat') : 'lan', interface: String(name).slice(0, 40) });
    }
  }
  const unique = [...new Map(found.map(c => [c.address, c])).values()];
  return unique.sort((x, y) => RANK[x.kind] - RANK[y.kind] || x.address.localeCompare(y.address, 'en', { numeric: true }));
}
