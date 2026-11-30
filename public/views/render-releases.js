// 반납 확인(사용자 확인)이 필요한 약속 기반 예약을 시간표 보기(GET /api/timetable)에서 골라 결정 패널 카드로 만든다. DOM·네트워크 없음.
// 답하는 API는 시간표 화면과 같다: POST /api/timetable/reservations/:id/release (주관 기기만).
import { esc } from '../shared/esc.js';
import { t } from '../i18n/index.js';
const escape = esc;

// 사용자 반납 확인을 받는 상태: 반납 확인 대기(unconfirmed), 약속한 구간 초과(overrun), 서버 재시작 뒤 불확실(uncertain).
// 에이전트에게 완료 확인을 묻는 중(finishing)은 코드가 처리하는 단계라 사용자 결정이 아니다. 아직 막힌 상태가 아니다.
export function needsRelease(entry, readOnly = false) {
  if (readOnly || entry?.type !== 'agent' || entry.mode !== 'honor') return false;
  return entry.phase === 'unconfirmed' || entry.status === 'uncertain' || (entry.warnings || []).some(w => w.code === 'overrun');
}

export function releaseReason(entry) {
  if (entry.status === 'uncertain') return t('decisions.release.uncertain');
  if ((entry.warnings || []).some(w => w.code === 'overrun')) return t('decisions.release.overrun');
  return t('decisions.release.unconfirmed');
}

export function releaseWaits(view) {
  if (!view || view.readOnly) return [];
  return (view.hardware || []).flatMap(hardware => (hardware.entries || []).filter(entry => needsRelease(entry, view.readOnly))
    .map(entry => ({ id: entry.id, taskId: entry.taskId ?? null, purpose: entry.purpose || '', hardware: hardware.name || '', reason: releaseReason(entry) })));
}

// 열린 예약 수(수동 예약 포함). 열린 예약이 있으면 반납 안내에 쓴다.
export const openReservations = view => (view?.hardware || []).reduce((sum, hardware) => sum + (hardware.entries || []).length, 0);

export function renderReleaseCards(waits) {
  return waits.map(wait => `<section class="card confirmation-notice" data-release="${escape(wait.id)}"><strong>${t('decisions.release.heading', escape(wait.hardware))}</strong>`
    + `<p>${escape(wait.purpose)}</p><p>${escape(wait.reason)}</p>`
    + `<button data-reservation-action="release" data-id="${escape(wait.id)}">${t('decisions.release.confirm')}</button></section>`).join('');
}
