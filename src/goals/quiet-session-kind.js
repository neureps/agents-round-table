// 방해금지 v2: 세션이 어떤 적용 방식인가(Q2-6 A 조사·결정). 사람이 앱에서 승인하는 연결은 방해금지에 쓸 수 없다.
//   claude-cli: 승인 도구(MCP approve)로 실행 전 차단 / codex-managed: on-request 승격 요청으로 실행 전 차단(샌드박스 병행)
//   post-only: Codex CLI(exec)·Gemini — 승인 창구가 없어 사후 감지만 / human-app: Claude 앱(Remote Control)·Codex 기존 앱(desktop) — 사람이 앱에서 승인
import { isAppInterface } from '../agents/providers/index.js';
import { m } from '../../public/i18n/index.js';
export function quietEnforcementKind(session) {
  if (!session) return 'post-only';
  if (session.provider === 'claude') return isAppInterface(session) ? 'human-app' : 'claude-cli';
  if (session.provider === 'codex') {
    if (session.connection === 'desktop') return 'human-app';
    return session.connection === 'app-server' ? 'codex-managed' : 'post-only';
  }
  return 'post-only';
}
export const APP_SESSION_MSG = m('srvquiet.appSession');
export const APP_SESSION_REASON = String(APP_SESSION_MSG);
