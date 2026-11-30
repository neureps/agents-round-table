// 요청별 소요 시간 계측(구조 개선 6번): 경로·방식·상태·소요 ms·응답 바이트만 센다(요청·응답 내용, 쿼리, 사용자·토큰은 기록하지 않는다).
// 창(기본 10분)마다 경로별 합계를 이벤트 한 건(`http.timing`)으로 남긴다. 경로의 id 조각은 `:id`로 바꿔 한 종류로 센다.
const WINDOW_MS = 10 * 60_000, SAMPLES = 200;
export const normalizePath = pathname => String(pathname || '').replace(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi, ':id').replace(/\/\d+(?=\/|$)/g, '/:n').replace(/\/[0-9a-f]{16,}(?=\/|$)/gi, '/:id').slice(0, 120);
const pct = (sorted, p) => sorted.length ? sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * p))] : 0;

export function createRequestTiming(store, { now = () => Date.now(), windowMs = WINDOW_MS } = {}) {
  let stats = new Map(), since = now();
  function flush() {
    if (!stats.size) { since = now();return null; }
    const paths = [...stats.entries()].map(([key, s]) => {
      const sorted = [...s.samples].sort((a, b) => a - b);
      return { path: key, count: s.count, totalMs: Math.round(s.totalMs), p50Ms: Math.round(pct(sorted, 0.5)), p95Ms: Math.round(pct(sorted, 0.95)), maxMs: Math.round(s.maxMs), totalBytes: s.totalBytes, maxBytes: s.maxBytes, errors: s.errors };
    }).sort((a, b) => b.totalMs - a.totalMs).slice(0, 25);
    const data = { windowMs: now() - since, at: now(), paths };
    stats = new Map();since = now();
    try { store.event('http.timing', data, data.at); } catch { /* 계측은 서버를 막지 않는다 */ }
    return data;
  }
  return {
    record(method, pathname, status, ms, bytes) {
      const key = `${method} ${normalizePath(pathname)}`;
      let s = stats.get(key);if (!s) { s = { count: 0, totalMs: 0, maxMs: 0, totalBytes: 0, maxBytes: 0, errors: 0, samples: [] };stats.set(key, s); }
      s.count++;s.totalMs += ms;s.maxMs = Math.max(s.maxMs, ms);s.totalBytes += bytes;s.maxBytes = Math.max(s.maxBytes, bytes);if (status >= 500) s.errors++;
      if (s.samples.length < SAMPLES) s.samples.push(ms);else s.samples[s.count % SAMPLES] = ms;
      if (now() - since >= windowMs) flush();
    },
    flush
  };
}
