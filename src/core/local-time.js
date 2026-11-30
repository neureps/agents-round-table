// 이 컴퓨터의 지역 시간: 밤 규칙(00–07시)처럼 서버가 시각을 판정하는 곳이 쓴다. ROUNDTABLE_TZ(IANA 이름, 예: Europe/Berlin)로 덮어쓴다.
export function hostZone(env = process.env) {
  const named = env.ROUNDTABLE_TZ;
  if (named) try { new Intl.DateTimeFormat('en-US', { timeZone: named });return named; } catch { /* 모르는 이름이면 시스템 시간대 */ }
  return Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC';
}
// 그 시간대의 벽시계.
export function wallClock(ms, zone = hostZone()) {
  const parts = new Intl.DateTimeFormat('en-US', { timeZone: zone, hourCycle: 'h23', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit' }).formatToParts(ms);
  const at = Object.fromEntries(parts.map(p => [p.type, Number(p.value)]));
  return { year: at.year, month: at.month, day: at.day, hour: at.hour, minute: at.minute, second: at.second };
}
// 그 순간의 UTC와의 차이(ms).
export function zoneOffset(ms, zone = hostZone()) {
  const w = wallClock(ms, zone);
  return Date.UTC(w.year, w.month - 1, w.day, w.hour, w.minute, w.second) - Math.floor(ms / 1000) * 1000;
}
// ms가 든 날의 hour시(그 시간대)에 해당하는 순간.
export function atHour(ms, hour, zone = hostZone()) {
  const w = wallClock(ms, zone), wall = Date.UTC(w.year, w.month - 1, w.day, hour);
  return wall - zoneOffset(wall - zoneOffset(ms, zone), zone);
}
