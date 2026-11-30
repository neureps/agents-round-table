// 시간표가 약속 기반 예약 한 줄을 그리는 데 쓰는 순수 함수(다른 모듈을 가져오지 않는다).
// 시간표가 약속 기반 예약 한 줄에 보여 주는 수명주기(단계), 경고 플래그, 메모, 질의 횟수.
// A promise-based (honor) reservation reports its own lifecycle (queued, granted, in_use, finishing, unconfirmed) with flags.
export function honorView(snapshot, r, now, staleMs, held) {
  const h = r.honor || {}, warnings = [];
  if (held) {
    if (r.overrunAt) warnings.push({ code: 'overrun', promisedEndAt: r.estimatedEndAt, since: r.overrunAt });
    if (h.lateStartAt && h.state === 'granted') warnings.push({ code: 'late_start', since: h.lateStartAt });
    // 실제 시작 시각 기준으로 끝이 뒤로 밀려 같은 공유 하드웨어의 대기 예약 시작 요청과 겹친다. 표시만 하고 뒤 예약을 미루지 않는다.
    const waiting = (snapshot.reservations || []).filter(x => x.resourceId === r.resourceId && x.status === 'queued' && x.startAt < r.estimatedEndAt);
    if (h.plannedEndAt && r.estimatedEndAt > h.plannedEndAt && waiting.length) warnings.push({ code: 'overlap_next', count: waiting.length });
    // The owning device stopped reporting: the reservation stays held and nobody is promoted until it is returned.
    const seen = (snapshot.resources || []).filter(x => x.nodeId === r.nodeId && x.lastSeenAt).map(x => x.lastSeenAt);
    if (seen.length && now - Math.max(...seen) > staleMs) warnings.push({ code: 'peer_offline', lastSeenAt: Math.max(...seen) });
  }
  const phase = r.status === 'queued' ? 'queued' : r.status === 'reserved' ? 'granted' : (h.state || 'granted');
  return { warnings, phase, note: h.stillRunningReason || h.unconfirmedReason || null, asks: h.confirmAsks || 0 };
}
