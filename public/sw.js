// 서비스 워커: 푸시 알림을 받아 보여 주고, 눌렀을 때 화면을 연다. 화면 코드와 따로 브라우저가 백그라운드에서 실행한다.
// 알림 내용은 서버가 보낸 고정 문구와 개수뿐이다. 캐시·오프라인 동작은 하지 않는다(요청은 항상 서버로 간다).
const TAGS = ['roundtable-decisions', 'roundtable-test'];
self.addEventListener('install', () => self.skipWaiting());
self.addEventListener('activate', event => event.waitUntil(self.clients.claim()));
self.addEventListener('push', event => {
  let data = {};
  try {
    data = event.data ? event.data.json() : {};
  } catch {}
  const text = (value, max) => (typeof value === 'string' ? value.slice(0, max) : '');
  const count = Number.isInteger(data.count) && data.count > 0 && data.count < 1000 ? data.count : 0;
  // focus: 눌렀을 때 열 결정을 가리키는 서버의 식별 토큰(16자리 16진수). 그 밖의 값은 무시하고 홈을 연다.
  const focus = typeof data.focus === 'string' && /^[0-9a-f]{16}$/.test(data.focus) ? data.focus : '';
  const shown = self.registration.showNotification(text(data.title, 80) || '원탁의 AI', {
    body: text(data.body, 200), tag: TAGS.includes(data.tag) ? data.tag : TAGS[0], icon: '/icon-192.png', badge: '/icon-192.png', renotify: true,
    data: { url: focus ? `/#decision=${encodeURIComponent(focus)}` : '/' }
  });
  const badge = count && self.navigator.setAppBadge ? self.navigator.setAppBadge(count).catch(() => {}) : Promise.resolve();
  event.waitUntil(Promise.all([shown, badge]));
});
self.addEventListener('notificationclick', event => {
  event.notification.close();
  event.waitUntil((async () => {
    const url = typeof event.notification.data?.url === 'string' && event.notification.data.url.startsWith('/') ? event.notification.data.url : '/';
    const windows = await self.clients.matchAll({ type: 'window', includeUncontrolled: true });
    const open = windows.find(client => 'focus' in client);
    if (!open) return self.clients.openWindow(url);
    await open.focus();
    return 'navigate' in open && url.includes('#') ? open.navigate(url).catch(() => open) : open;
  })());
});
