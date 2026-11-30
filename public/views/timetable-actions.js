// 시간표 화면의 버튼 동작(F5). app.js의 문서 클릭 처리기가 handle(el)을 부른다. 규칙 순서는 예전 if 사슬과 같다.
import { createClicks } from '../lib/actions.js';
import { refresh } from '../lib/bus.js';
import { api, toast } from '../shared/api.js';
import { ui } from '../ui.js';
import { t } from '../i18n/index.js';
import { refreshTimetable } from './timetable.js';

export const timetableClicks = createClicks('timetable')
  .on('data-range', el => Boolean(el.dataset.range), async el => {
    ui.timetableRange = el.dataset.range;
    ui.shownTimetable = '';
    await refreshTimetable();
  })
  .on('data-baseline-reset', el => el.dataset.baselineReset !== undefined, async () => {
    await api('/timetable/baseline', {});
    toast(t('devices.toast.baseline'));
    await refreshTimetable();
  })
  .on('data-reservation-action', el => Boolean(el.dataset.reservationAction), async el => {
    await api(`/timetable/reservations/${el.dataset.id}/release`, {});
    toast(t('devices.toast.released'));
    await refresh();
    if (ui.currentView === 'timetable') await refreshTimetable();
  })
  .on('data-block-action', el => Boolean(el.dataset.blockAction), async el => {
    await api(`/timetable/blocks/${el.dataset.id}/${el.dataset.blockAction}`, {});
    toast(el.dataset.blockAction === 'cancel' ? t('devices.toast.blockCancelled') : t('devices.toast.blockReleased'));
    await refreshTimetable();
  });
