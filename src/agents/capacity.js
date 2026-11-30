// 에이전트 용량(주간 남은 양) 표시: 스트림에 이미 오는 값만 쓴다(용량을 알아내려고 모델을 따로 부르지 않는다).
//   · Claude: stream-json의 rate_limit_event.rate_limit_info (rateLimitType, unifiedWindows[종류].utilization = 쓴 비율 0~1, resetsAt = epoch 초, status).
//   · Codex: `--json` 스트림에는 rate_limits가 없다(thread.started·turn.started·item.completed·turn.completed(usage)뿐, 2026-11-24 실측). 값은 CLI가 따로 쓰는 세션 기록 파일에만 있어 읽지 않는다 → 확인 불가.
//   · Antigravity: agy 스트림에 용량 필드가 없다(init·step_update·result, 토큰 사용량뿐) → 확인 불가.
// 마지막으로 받은 값과 받은 시각을 meta `capacity:<공급자>`에 두고, 화면은 값과 「몇 분 전 기준」을 함께 보인다.
import { allow } from '../core/permissions.js';
import { actorFrom } from '../core/actor.js';
import { m, setMsg } from '../../public/i18n/index.js';

export const CAPACITY_UNAVAILABLE = Object.freeze({
  codex: String(m('srvagents.capacity.noStreamValue', 'Codex')),
  antigravity: String(m('srvagents.capacity.noStreamValue', 'Antigravity')),
  gemini: String(m('srvagents.capacity.noStreamValue', 'Gemini'))
});
const PROVIDER_NAME = Object.freeze({ codex: 'Codex', antigravity: 'Antigravity', gemini: 'Gemini' });
const WINDOW_MSG = Object.freeze({ seven_day: m('srvagents.capacity.week'), seven_day_opus: m('srvagents.capacity.weekOf', 'Opus'), seven_day_sonnet: m('srvagents.capacity.weekOf', 'Sonnet'), five_hour: m('srvagents.capacity.fiveHours') });
const WINDOW_LABEL = Object.freeze(Object.fromEntries(Object.entries(WINDOW_MSG).map(([type, msg]) => [type, String(msg)])));
const used = value => { const n = Number(value);return Number.isFinite(n) && n >= 0 ? Math.min(1, n > 1 ? n / 100 : n) : null; };      // 0~1. 1보다 크면 퍼센트 값으로 본다

// 한 줄의 rate_limit_event → { windows: [{ type, label, used, resetsAt(ms), status }] } | null
export function parseClaudeCapacity(event) {
  const info = event?.rate_limit_info;
  if (!info || typeof info !== 'object') return null;
  const windows = [];
  for (const [type, value] of Object.entries(info.unifiedWindows && typeof info.unifiedWindows === 'object' ? info.unifiedWindows : {})) {
    if (!value || typeof value !== 'object') continue;
    const fraction = used(value.utilization), resets = Number(value.resetsAt);
    if (fraction === null && !Number.isFinite(resets)) continue;
    windows.push({ type: String(type).slice(0, 40), label: WINDOW_LABEL[type] || String(type).slice(0, 40), used: fraction, resetsAt: Number.isFinite(resets) ? resets * 1000 : null, status: String(value.status ?? info.status ?? '').slice(0, 30) || null });
  }
  if (!windows.length && typeof info.rateLimitType === 'string') {      // 윈도 표가 없고 종류·상태만 온 경우: 값은 없이 상태만 남긴다
    const resets = Number(info.resetsAt);
    windows.push({ type: info.rateLimitType.slice(0, 40), label: WINDOW_LABEL[info.rateLimitType] || info.rateLimitType.slice(0, 40), used: null, resetsAt: Number.isFinite(resets) ? resets * 1000 : null, status: String(info.status ?? '').slice(0, 30) || null });
  }
  return windows.length ? { windows } : null;
}

export const capacity = {
  // 받은 값을 공급자별로 합쳐 저장한다(종류별 최신 값 유지). 저장 실패가 전달을 막지 않는다.
  recordCapacity(provider, parsed) {
    if (!parsed?.windows?.length || provider !== 'claude') return;
    const key = `capacity:${provider}`, row = this.store.get('meta', key) || { id: key, kind: 'capacity', provider, windows: [] };
    const at = this.now();
    for (const w of parsed.windows) {
      const kept = row.windows.filter(x => x.type !== w.type);
      row.windows = [...kept, { ...w, at }];
    }
    row.at = at;
    this.store.put('meta', row);
  },
  // 화면용. 값이 있는 공급자는 windows와 받은 시각, 없는 공급자는 이유와 함께 available:false.
  capacityView(options = {}) {
    if (!allow(actorFrom(options), 'capacityView')) return {};
    const out = {};
    for (const [provider, reason] of Object.entries(CAPACITY_UNAVAILABLE)) out[provider] = { available: false, reason, reasonMsg: m('srvagents.capacity.noStreamValue', PROVIDER_NAME[provider]) };
    const row = this.store.get('meta', 'capacity:claude');
    out.claude = row?.windows?.length ? { available: true, at: row.at, windows: row.windows.map(({ type, label, used: u, resetsAt, status, at }) => ({ type, label, ...(Object.hasOwn(WINDOW_MSG, type) ? { labelMsg: WINDOW_MSG[type] } : {}), used: u, resetsAt, status, at })) }
      : setMsg({ available: false, reason: null }, 'reason', m('srvagents.capacity.noneYet'));
    return out;
  }
};
