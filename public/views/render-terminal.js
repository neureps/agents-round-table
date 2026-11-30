// 터미널에서 열기 버튼 판정(순수 함수, 서버 규칙 terminalBlock과 같다): 'open' | 'release' | null.
// 열기는 이 Mac 앞의 로컬 화면에서만(공개 주소·맥이 아닌 서버에서는 숨김), 돌려주기는 공개 주소에서도 보인다.
import { t } from '../i18n/index.js';
import { esc } from '../shared/esc.js';
const SUPPORTED = new Set(['claude', 'codex']);
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
export function terminalAction(session, { os = '', publicOrigin = false, deliveries = [] } = {}) {
  if (!session) return null;
  if (session.state === 'terminal') return 'release';
  if (os !== 'darwin' || publicOrigin) return null;
  const supported = session.connectionCapabilities?.terminal
    ?? (session.transport === 'managed' && session.interface !== 'app' && SUPPORTED.has(session.provider));
  if (!supported || !UUID.test(String(session.nativeId ?? ''))) return null;
  if (!['prepared', 'idle'].includes(session.state)) return null;
  if (deliveries.some(d => d.sessionId === session.id && ['claimed', 'running', 'uncertain'].includes(d.status))) return null;
  return 'open';
}
// 「실제 응답 테스트」 버튼을 끌지: 일하는 중·결과 불확실·터미널에서 쓰는 중이거나 미종료 목표가 쓰는 세션(서버의 testSession 거절과 같은 규칙).
export const testBusy = (session, used = false) => ['working', 'unknown', 'terminal'].includes(session?.state)
  || session?.connectionTest?.status === 'uncertain' || Boolean(used);
export function terminalButton(session, context) {
  const action = terminalAction(session, context);
  if (action === 'open') return `<button type="button" data-terminal-open="${esc(session.id)}">${t('agents.terminal.open')}</button>`;
  if (action === 'release') return `<button type="button" class="primary" data-terminal-release="${esc(session.id)}">${t('agents.terminal.release')}</button>`;
  return '';
}
