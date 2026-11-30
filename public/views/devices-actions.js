// 참여 기기 화면의 버튼 동작(F5). app.js의 문서 클릭 처리기가 handle(el)을 부른다. 규칙 순서는 예전 if 사슬과 같다.
import { createClicks } from '../lib/actions.js';
import { api, dismissToast, toast } from '../shared/api.js';
import { $ } from '../shared/format.js';
import { t } from '../i18n/index.js';
import { ui } from '../ui.js';
import { connectFound, refreshDevices, resetDiscovery, selectFound } from './devices.js';

const refreshAfter = async () => { await refreshDevices(); };
// 버튼을 잠그고 일을 한 뒤 풀어 준다.
async function locked(el, work) {
  el.disabled = true;
  try { await work(); } finally { el.disabled = false; }
}

export const devicesClicks = createClicks('devices')
  .on('data-found', el => Boolean(el.dataset.found), el => selectFound(el.dataset.found))
  .on('data-devices-choose=participant', el => el.dataset.devicesChoose === 'participant', async () => {
    ui.devicesChosen = 'participant';
    resetDiscovery();
    await refreshDevices();
  })
  .on('data-devices-action=edit-name', el => el.dataset.devicesAction === 'edit-name', async () => {
    ui.editingName = true;      // 연필을 눌렀을 때만 "이 기기" 카드(이름 입력)를 보인다
    await refreshDevices();
    $('#node-name').focus();
  })
  .on('data-join-action=invite|forget', el => ['invite', 'forget'].includes(el.dataset.joinAction), el => locked(el, async () => {
    const action = el.dataset.joinAction, node = el.dataset.node;
    const done = await api(`/join/removed/${node}/${action}`, {});
    if (action === 'invite') toast(t('devices.toast.invited', done.invited?.name || t('devices.toast.thatDevice')));
    await refreshDevices();
  }))
  .on('data-join-action=rediscover', el => el.dataset.joinAction === 'rediscover', async () => {
    resetDiscovery();
    await refreshDevices();
  })
  .on('data-join-action=connect-found', el => el.dataset.joinAction === 'connect-found', el => locked(el, connectFound))
  // 설정·시작 단계 버튼은 다른 곳이 처리하므로 여기서 끝낸다. 값이 없으면 이 화면의 버튼이 아니다.
  .on('data-join-action=setup|start', el => !el.dataset.joinAction || ['setup', 'start'].includes(el.dataset.joinAction), () => {})
  .on('data-join-action=host-setup', el => el.dataset.joinAction === 'host-setup', async el => {
    const chosen = document.querySelector('input[name="host-address"]:checked');
    el.disabled = true;
    try {
      const done = await api('/join/host-setup', { ...(chosen ? { address: chosen.value } : {}), ...(ui.hostConfirm ? { confirm: ui.hostConfirm } : {}) });
      ui.hostConfirm = null;
      toast(done.fingerprintChanged ? t('devices.toast.hostNewCert') : done.open ? t('devices.toast.hostOn') : t('devices.toast.hostOnOpenNext'));
      await refreshDevices();
    } catch (error) {
      if (error.confirm) {
        ui.hostConfirm = error.confirm;      // 지문이 바뀌어 합류한 기기를 다시 연결해야 하는 경우: 같은 버튼을 다시 누르면 진행한다
        toast(error.message, true);
        return;
      }
      throw error;
    } finally {
      el.disabled = false;
    }
  })
  .on('data-join-action=reset-joined', el => el.dataset.joinAction === 'reset-joined', () => { $('#reset-join-dialog').showModal(); })
  .on('data-join-action=probe', el => el.dataset.joinAction === 'probe', async () => {
    const url = $('#join-url').value;
    if (!url) throw new Error(t('devices.probe.needUrl'));
    const found = await api('/join/probe', { url });
    $('#join-fingerprint').value = found.fingerprint;
    $('#join-probe-result').textContent = t('devices.probe.compare');
  })
  // 나머지 join 동작: 버튼을 잠그고 서버에 보낸 뒤 목록을 다시 읽는다(모르는 값도 다시 읽기만 한다).
  .on('data-join-action', el => Boolean(el.dataset.joinAction), el => locked(el, () => joinAction(el)));

async function joinAction(el) {
  const action = el.dataset.joinAction;
  if (action === 'open') {
    await api('/join/open', {});
    dismissToast();      // "이제 참가 받기를 켜세요" 안내는 켠 뒤에는 필요 없다
  } else if (action === 'close') {
    await api('/join/close', {});
  } else if (action === 'approve') {
    await api(`/join/requests/${el.dataset.id}/approve`, {});
    toast(t('devices.toast.approved'));
  } else if (action === 'reject') {
    await api(`/join/requests/${el.dataset.id}/reject`, {});
  } else if (action === 'remove') {
    try {
      await api(`/join/devices/${el.dataset.node}/remove`, {});
      toast(t('devices.toast.removed'));
    } catch (error) {
      if (error.status !== 409 || !/예약/.test(error.errorKo || error.message)) throw error;
      ui.forceRemoveNode = el.dataset.node;
      $('#force-remove-dialog').showModal();
      return;
    }
  } else if (action === 'force-remove-confirmed') {
    try {
      await api(`/join/devices/${ui.forceRemoveNode}/remove`, { force: true });
    } catch (error) {
      $('#force-remove-dialog').close();
      throw error;
    }
    $('#force-remove-dialog').close();
    toast(t('devices.toast.forceRemoved'));
  } else if (action === 'reconnect') {
    await api('/join/reconnect', {});
    toast(t('devices.toast.reconnect'));
  } else if (action === 'revoke-agent') {
    await api(`/join/devices/${el.dataset.node}/agents/${el.dataset.agent}/revoke`, {});
    toast(t('devices.toast.agentRevoked'));
  } else if (action === 'reset') {
    await api('/join/reset', {});
  } else if (action === 'reset-confirmed') {
    try {
      await api('/join/reset', {});
    } catch (error) {
      if (error.status !== 409 || !/열린 예약/.test(error.errorKo || error.message)) throw error;
      $('#reset-join-dialog').close();
      $('#reset-force-detail').textContent = error.message;
      $('#reset-force-dialog').showModal();
      return;
    }
    $('#reset-join-dialog').close();
    toast(t('devices.toast.reset'));
  } else if (action === 'reset-forced') {
    await api('/join/reset', { force: true });
    $('#reset-force-dialog').close();
    toast(t('devices.toast.resetForced'));
  }
  await refreshDevices();
}
