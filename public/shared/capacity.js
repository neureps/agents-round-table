// 에이전트 용량 표시 문구(순수 함수). 값은 서버가 스트림에서 받아 둔 마지막 값이다: 「주간 63% 남음 · 재설정 11/27 09:00 · 12분 전 기준」, 값이 없는 공급자는 「용량 확인 불가」.
import { t, dateLocale } from '../i18n/index.js';
// timeZone을 주지 않는다: 보는 사람의 브라우저 시간대로 적는다.
const stamp = ms => { const parts = new Intl.DateTimeFormat(dateLocale(), { hourCycle: 'h23', month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit' }).formatToParts(new Date(ms));
  const get = type => parts.find(p => p.type === type)?.value || '';return `${get('month')}/${get('day')} ${get('hour').padStart(2, '0')}:${get('minute').padStart(2, '0')}`; };
export const agoText = (ms, now) => { const min = Math.max(0, Math.floor((now - ms) / 60000));return min < 1 ? t('shell.ago.now') : min < 60 ? t('shell.ago.minutes', min) : min < 1440 ? t('shell.ago.hours', Math.floor(min / 60)) : t('shell.ago.days', Math.floor(min / 1440)); };
// capacity: 서버 state.capacity[공급자]. 반환 { text, known, title }.
export function capacityLine(capacity, now = Date.now()) {
  if (!capacity?.available || !capacity.windows?.length) return { known: false, text: t('shell.capacity.unknown'), title: capacity?.reason || t('shell.capacity.unknownWhy') };
  const w = capacity.windows.find(x => x.type === 'seven_day' && x.used !== null) || capacity.windows.find(x => x.used !== null) || capacity.windows[0];
  const left = w.used === null || w.used === undefined ? null : Math.max(0, Math.min(100, Math.round((1 - w.used) * 100)));
  const parts = [left === null ? `${w.label}${w.status ? ` ${w.status}` : ''}` : t('shell.capacity.left', w.label, left)];
  if (Number.isFinite(w.resetsAt)) parts.push(t('shell.capacity.reset', stamp(w.resetsAt)));
  parts.push(t('shell.capacity.asOf', agoText(w.at ?? capacity.at, now)));
  return { known: true, text: parts.join(' · '), title: t('shell.capacity.title'), low: left !== null && left <= 10 };
}
