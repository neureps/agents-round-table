// A classic entry script can explain startup even when index.html is opened as a file.
// 상태 문구는 "지금 상태. 다음에 할 일." 두 문장이고, 오류 화면에는 다음 행동 버튼(새로 고침)을 둔다.
function showStartup(title, message, status) {
  document.querySelector('#workspace').hidden = true;
  document.querySelector('#login').hidden = false;
  document.querySelector('#login-title').textContent = title;
  document.querySelector('#login-message').textContent = message;
  document.querySelector('#login-command').textContent = 'npm start';
  document.querySelector('#connection-status').textContent = status;
  document.querySelectorAll('.nav').forEach(button => { button.disabled = true; });
  document.querySelector('#login-actions').hidden = false;
  const insecure = location.protocol === 'http:' && !['localhost', '127.0.0.1', '[::1]'].includes(location.hostname);
  const link = document.querySelector('#https-link');
  link.hidden = !insecure;
  if (insecure) link.href = `https://${location.host}${location.pathname}`;
}
document.querySelector('#reload-page').addEventListener('click', () => location.reload());

if (location.protocol === 'file:') {
  showStartup('프로그램을 먼저 실행하세요',
    '프로그램이 아직 실행되지 않았습니다. 프로젝트 폴더의 터미널에서 아래 명령을 실행하세요. 로컬 서버가 시작되고 로그인된 화면이 열립니다. 이미 실행 중이면 기존 서버의 화면을 엽니다.',
    '서버 실행 필요');
} else {
  import('./app.js').catch(() => {
    showStartup('화면을 불러오지 못했습니다',
      '화면 파일을 불러오지 못했습니다. 새로 고침하거나 프로젝트 폴더의 터미널에서 아래 명령으로 화면을 다시 여세요.',
      '화면 연결 필요');
    // 화면 언어를 읽을 수 있으면 같은 안내를 그 언어로 바꾼다. 읽지 못하면 위의 한국어를 그대로 둔다.
    import('./i18n/index.js').then(({ t, applyStaticText }) => {
      applyStaticText();
      showStartup(t('settings.entry.loadTitle'), t('settings.entry.loadMessage'), t('settings.entry.loadStatus'));
    }).catch(() => {});
  });
}
