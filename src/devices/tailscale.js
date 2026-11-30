// Tailscale 상태를 읽기 전용으로 한 번 읽는다(WO-5): 이 기기 자신의 Tailscale 주소와 피어 주소만 쓴다.
// 실행 파일이 있을 때만 `tailscale status --json`을 3초 안에 부르고, 호스트 이름·사용자 이름은 저장·로그·응답 어디에도 남기지 않는다. 실패하면 빈 값이다.
import { execFile } from 'node:child_process';
import { lanAddress } from '../core/tls.js';

const defaultRun = (file, args, options) => new Promise(resolve => execFile(file, args, options, (error, stdout) => resolve(error ? null : String(stdout))));
const tailnetIp = ip => typeof ip === 'string' && /^\d{1,3}(\.\d{1,3}){3}$/.test(ip) && ip.split('.')[0] === '100' && lanAddress(ip);

export async function tailscaleStatus({ find, run = defaultRun } = {}) {
  const empty = { own: [], peers: [] };
  const executable = await find?.('tailscale').catch(() => null);
  if (!executable) return empty;
  const output = await run(executable, ['status', '--json'], { timeout: 3000, maxBuffer: 1048576, windowsHide: true });
  if (!output) return empty;
  try {
    const data = JSON.parse(output), own = (data.Self?.TailscaleIPs || []).filter(tailnetIp);
    const peers = Object.values(data.Peer || {}).filter(peer => peer?.Online !== false).flatMap(peer => peer?.TailscaleIPs || [])
      .filter(ip => tailnetIp(ip) && !own.includes(ip));
    return { own: [...new Set(own)], peers: [...new Set(peers)].slice(0, 50) };
  } catch {
    return empty;
  }
}
