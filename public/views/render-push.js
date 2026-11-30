// 알림 카드(연결 진단 화면)를 그리는 순수 함수. DOM·네트워크 없음.
// status: GET /api/push/status 응답, env: { supported, secure, ios, standalone, permission, subscribed }
import { esc } from '../shared/esc.js';
import { t } from '../i18n/index.js';

export const IOS_GUIDE = () => t('settings.push.iosGuide');

// 상태 하나를 { line, actions } 로 정한다. 알림을 켤 수 없는 이유는 한 줄로, 켤 수 있으면 버튼으로 보여 준다.
export function pushState(status, env) {
  if (status?.error) return { line: t('settings.push.error', status.errorText || status.error), actions: [] };
  if (!status?.available) return { line: t('settings.push.unavailable'), actions: [] };
  if (!status.canSubscribe) return { line: t('settings.push.needsPublic'), actions: [] };
  if (env.ios && !env.standalone) return { line: IOS_GUIDE(), actions: [] };
  if (!env.supported || !env.secure) return { line: t('settings.push.unsupported'), actions: [] };
  if (env.permission === 'denied') return { line: t('settings.push.blocked'), actions: [] };
  if (env.subscribed) {
    return { line: t('settings.push.receiving', status.count), actions: [['push-test', t('settings.push.sendTest')], ['push-off', t('settings.push.offHere')]] };
  }
  return { line: t('settings.push.offer', status.count),
    actions: [['push-on', t('settings.push.onHere')]] };
}
export function renderPushCard(status, env) {
  const { line, actions } = pushState(status, env);
  return `<p>${esc(line)}</p>${actions.map(([id, label]) => `<button type="button" id="${id}">${esc(label)}</button>`).join('')}`;
}

// 브라우저가 가진 구독이 지금 서버의 공개 키로 만든 것인지. 서버 키가 바뀌면 옛 구독은 보낼 수 없으므로 다시 구독해야 한다.
export function sameKey(subscriptionKey, serverKey) {
  if (!subscriptionKey || !serverKey) return false;
  const bytes = ArrayBuffer.isView(subscriptionKey)
    ? new Uint8Array(subscriptionKey.buffer, subscriptionKey.byteOffset, subscriptionKey.byteLength) : new Uint8Array(subscriptionKey);
  const text = btoa(String.fromCharCode(...bytes)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
  return text === serverKey;
}

// 결정함 시트 맨 위 한 줄: 이 기기에서 알림 받기 토글과 켤 수 없는 이유. 연결 진단의 카드와 같은 판정(pushState)을 쓴다.
// 외부 주소(https)면 푸시 켜기·끄기, 그 밖의 경우(이 주소(http)·푸시 불가·오류)는 푸시와 상관없이 탭 알림 권한 토글을 보인다.
export function renderSheetPush(status, env) {
  const state = pushState(status, env), button = (id, label) => `<button type="button" id="${id}" class="sheet-toggle">${label}</button>`;
  if (status?.available && status.canSubscribe) {
    if (state.actions.some(([id]) => id === 'push-on')) return button('push-on', t('settings.push.receiveHere'));
    if (state.actions.some(([id]) => id === 'push-off')) return `<span class="sheet-state">${t('settings.push.sheetOn')}</span>${button('push-off', t('settings.push.off'))}`;
    return `<p class="hint">${esc(state.line)}</p>`;      // 켤 수 없는 이유(iOS 홈 화면 안내 포함)
  }
  const reason = status?.error ? `<p class="hint">${esc(state.line)}</p>` : '';
  if (env.tabNotifications === false) return reason;
  const tab = env.permission === 'granted' ? `<span class="sheet-state">${t('settings.push.tabOn')}</span>`
    : env.permission === 'denied' ? `<p class="hint">${t('settings.push.tabBlocked')}</p>`
      : button('enable-notifications', t('settings.push.tabEnable'));
  return reason + tab;
}
