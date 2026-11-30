import path from 'node:path';

// 데이터 폴더 아래 파일과 폴더 이름의 유일한 정의. 다른 모듈은 파일 이름 문자열을 직접 조합하지 않고 이 함수의 결과를 쓴다.
// 이름은 이미 운영 중인 데이터와 같아야 하므로 바꾸지 않는다(test/paths.test.js가 목록을 고정한다).
export function dataPaths(dataDir) {
  const at = (...names) => path.join(dataDir, ...names);
  return {
    dir: dataDir,
    connection: at('connection.json'),               // 실행 중인 서버 주소와 관리 토큰(0600)
    lock: at('daemon.lock'),
    database: at('roundtable.sqlite'),
    journalHistory: at('journal-history'),
    resourceServer: at('resource-server.json'),
    resourceCredentials: at('resource-server-credentials.json'),
    resourceManifest: at('resource-agent-connections.json'),
    resourceAgent: nativeId => at(`resource-agent-${nativeId}.json`),
    joinClient: at('join-client.json'),
    joinDevice: at('join-device-credential.json'),
    joinObservation: at('join-observation.json'),         // 참여 기기가 승인 봉투에서 받은 관측 연결 정보(일회 키 포함, 다시 연결에 쓴다)
    authDir: at('auth'),
    login: at('auth', 'login.json'),
    publicOrigin: at('auth', 'public.json'),
    access: at('auth', 'access.json'),                        // Cloudflare Access 로그인 설정(0600). 없으면 기본 꺼짐
    certsDir: at('certs'),                                   // 주관 기기 원클릭이 만든 자기서명 인증서와 개인키
    hostCert: at('certs', 'host-cert.pem'),
    hostKey: at('certs', 'host-key.pem'),                    // 개인키(0600)
    hostCertNext: at('certs', 'host-cert.next.pem'),         // 교체할 새 인증서·키: 서버가 모두 켜진 뒤에만 정식 이름으로 확정한다
    hostKeyNext: at('certs', 'host-key.next.pem'),
    appContext: at('app-context.json'),                    // 검증에 성공한 Codex 앱 실행 연결 정보(0600). 서버를 다시 시작해도 다시 쓴다
    vapid: at('auth', 'vapid.json'),                         // 푸시 알림 서명 키(0600)
    pushSubscriptions: at('auth', 'push-subscriptions.json'),      // 푸시 구독(주소·키, 0600). DB·저널·응답·로그·이벤트에는 두지 않는다
    serverLog: at('server.log'),                              // roundtable-up.sh가 서버 stdout·stderr를 이어 쓰는 로그(0600). 화면 로그 보기가 읽기만 한다
    externalAccessDir: at('external-access'),
    observationListener: at('observation-listener.json'),
    helper: sessionId => at(`helper-${sessionId}.json`)
  };
}
