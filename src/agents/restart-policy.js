// Pure restart policy. Session instances change, but no provider is contacted.
import { m, setMsg } from '../../public/i18n/index.js';
export function recoveredSession(original, { id }) {
  const session = structuredClone(original);
  if (session.connectionTest?.status === 'running') {
    session.connectionTest.interrupted = true;
    session.connectionTest.status = session.connectionTest.modelCalls ? 'uncertain' : 'blocked';
    setMsg(session.connectionTest, 'reason', m('srvagents.test.restarted'));
  }
  session.instance = id();
  if (session.state !== 'terminal') { session.state = 'disconnected';session.restartRecovered = true; }      // 서버를 다시 띄운 직후라 아직 연결을 확인하지 않은 상태(끊김이 아니다): 다음에 쓸 때 다시 연결한다
  session.credentialHash = null;
  return session;
}
