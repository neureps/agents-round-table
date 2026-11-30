// 푸시 알림 켜기·끄기·테스트와 앱 배지. 서버와는 /api/push/*만 주고받는다.
import { $ } from '../shared/format.js';
import { api, toast } from '../shared/api.js';
import { ui } from '../ui.js';
import { t, currentLocale } from '../i18n/index.js';
import { renderPushCard, renderSheetPush, sameKey } from './render-push.js';

const supported = () => 'serviceWorker' in navigator && 'PushManager' in window && 'Notification' in window;
const env = subscribed => ({
  supported: supported(), secure: window.isSecureContext, tabNotifications: 'Notification' in window, subscribed,
    permission: 'Notification' in window ? Notification.permission : 'denied',
  ios: /iPad|iPhone|iPod/.test(navigator.userAgent) || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1),
  standalone: window.matchMedia('(display-mode: standalone)').matches || navigator.standalone === true
});
const key = value => Uint8Array.from(atob(value.replace(/-/g, '+').replace(/_/g, '/')), c => c.charCodeAt(0));
const registration = () => navigator.serviceWorker.register('/sw.js').then(() => navigator.serviceWorker.ready);

async function refreshPushNow() {
  const status = await api('/push/status');
  ui.push = status;
  let subscribed = false;
  if (status.canSubscribe && supported() && window.isSecureContext) {
    const reg = await registration();
    let existing = await reg.pushManager.getSubscription();
    // 서버 키가 바뀌었으면(데이터 폴더 교체 등) 옛 구독은 쓸 수 없다: 지우고 새 키로 다시 구독한다(허용된 기기만).
    if (existing && !sameKey(existing.options?.applicationServerKey, status.publicKey)) {
      await existing.unsubscribe().catch(() => {});
      existing = Notification.permission === 'granted'
        ? await reg.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: key(status.publicKey) }).catch(() => null) : null;
      if (existing) ui.pushSynced = false;
    }
    subscribed = Boolean(existing) && Notification.permission === 'granted';
    // 이미 이 기기가 구독했다면 서버에 다시 알려 둔다(서버가 구독 파일을 잃었어도 복구된다). 같은 주소면 키만 갱신된다.
    if (subscribed && !ui.pushSynced) {
      try {await api('/push/subscribe', { ...existing.toJSON(), currentLocale: currentLocale() });ui.pushSynced=true;}
      catch {ui.pushSynced=false;subscribed=false;}
    }
  }
  ui.pushSubscribed=subscribed;
  ui.pushChannelReady=true;
  $('#push-body').innerHTML = renderPushCard(status, env(subscribed));
  $('#sheet-push').innerHTML = renderSheetPush(status, env(subscribed));
}
export async function refreshPush() {
  try {return await refreshPushNow();}
  catch(error){
    // When status fails, inspect this browser's existing subscription before native fallback.
    let subscribed=Boolean(ui.pushSynced);
    try {if('serviceWorker' in navigator){const reg=await navigator.serviceWorker.getRegistration();subscribed=Boolean(await reg?.pushManager?.getSubscription());}} catch { /* Retain last confirmed sync state. */ }
    ui.pushSubscribed=subscribed;ui.pushChannelReady=true;
    throw error;
  }
}
export async function enablePush() {
  if (!ui.push?.canSubscribe) return false;
  const permission = await Notification.requestPermission();
  if (permission !== 'granted') {
    toast(t('settings.push.notAllowed'), true);
    await refreshPush();
    return true;
  }
  const reg = await registration();
  const subscription = await reg.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: key(ui.push.publicKey) });
  await api('/push/subscribe', { ...subscription.toJSON(), currentLocale: currentLocale() });
  toast(t('settings.push.enabled'));
  await refreshPush();
  return true;
}
export async function disablePush() {
  const subscription = await (await registration()).pushManager.getSubscription();
  if (subscription) {
    await api('/push/unsubscribe', { endpoint: subscription.endpoint });
    await subscription.unsubscribe();
  }
  toast(t('settings.push.disabled'));
  await refreshPush();
}
export async function testPush() {
  const result = await api('/push/test', {});
  toast(result.sent ? t('settings.push.testSent') : t('settings.push.testFailed'), !result.sent);
}
// 앱 배지: 이 기기에서 답할 결정 수. 지원하지 않는 브라우저는 조용히 넘어간다.
export function updateBadge(count) {
  try {
    if (count > 0) navigator.setAppBadge?.(count)?.catch(() => {});
    else navigator.clearAppBadge?.()?.catch(() => {});
  } catch {}
}
