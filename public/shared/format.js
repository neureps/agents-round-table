// 화면 전체가 쓰는 표시 도구(선택자, HTML 이스케이프, 상태 문구, 배지, 시간, 하드웨어 용량).
// app.js에서 옮겼다. 함수 본문은 바꾸지 않았고, 서로 호출하는 함수는 모듈 사이에서 import로 이어진다.

export const $ = selector => document.querySelector(selector);
// 공개 화면에서는 앱 스레드 id가 앞 8자리로만 온다: 같거나, 한쪽이 8자리이고 앞 8자리가 같으면 같은 에이전트다.
export const sameNative = (a, b) => typeof a === 'string' && typeof b === 'string' && a !== '' && b !== ''
  && (a === b || (Math.min(a.length, b.length) === 8 && a.slice(0, 8) === b.slice(0, 8)));
// 화면에 보이는 작업 폴더: 공개 화면은 경로 대신 폴더 이름(cwdName)이 온다.
export const folderText = item => item?.cwdName ?? item?.cwd ?? '';
import { esc } from './esc.js';
import { AGENT_STATE_NAMES } from './labels.js';
import { t, dateLocale } from '../i18n/index.js';
export { esc };
// 이름 표: 값은 읽을 때 화면 언어로 만든다(펼침 연산자로 복사하면 한 번만 읽히므로 복사하지 않는다).
const names = entries => Object.defineProperties({}, Object.fromEntries(Object.entries(entries).map(([id, get]) => [id, { enumerable: true, get }])));
export const labels = names({
  ...Object.fromEntries(Object.keys(AGENT_STATE_NAMES).map(id => [id, () => AGENT_STATE_NAMES[id]])),      // 에이전트 상태는 한 표(shared/labels.js)에서 온다
  ready: () => t('settings.status.ready'),
  waiting_result: () => t('settings.status.waitingResult'),
  evaluating: () => t('settings.status.evaluating'),
  waiting_review: () => t('settings.status.waitingReview'),
  monitoring: () => t('settings.status.monitoring'),
  awaiting_user: () => t('settings.status.awaitingUser'),
  pausing: () => t('settings.status.pausing'),
  paused: () => t('settings.status.paused'),
  parked: () => t('settings.status.parked'),
  blocked: () => t('settings.status.blocked'),
  limit_reached: () => t('settings.status.limitReached'),
  skipped: () => t('settings.status.skipped'),
  stopped_hard: () => t('settings.status.stoppedHard'),
  completed: () => t('settings.status.completed'),
  cancelled: () => t('settings.status.cancelled'),
  pending: () => t('settings.status.pending'),
  passed: () => t('settings.status.passed'),
  failed: () => t('settings.status.failed'),
  awaiting_review: () => t('settings.status.awaitingReview'),
  queued: () => t('settings.status.queued'),
  claimed: () => t('settings.status.claimed'),
  running: () => t('settings.status.running'),
  uncertain: () => t('settings.status.uncertain'),
  abandoned: () => t('settings.status.abandoned'),
  succeeded: () => t('settings.status.succeeded'),
  refused: () => t('settings.status.refused'),
  not_sent: () => t('settings.status.notSent'),
  waiting_for_binding: () => t('settings.status.waitingForBinding'),
});
export const sources = names({
  file: () => t('settings.source.file'),
  command: () => t('settings.source.command'),
  numeric: () => t('settings.source.numeric'),
  manual: () => t('settings.source.manual'),
  actor: () => t('settings.source.actor'),
  reviewer: () => t('settings.source.reviewer'),
  coordinator: () => t('settings.source.coordinator'),
});
export function badge(status) {
  const variant=['completed','passed','succeeded','idle'].includes(status)
    ?'success'
    :['blocked','uncertain','failed','refused'].includes(status)
    ?'danger'
    :['pausing','paused','terminal','approval_required','limit_reached','skipped','stopped_hard','awaiting_user','disconnected','not_sent'].includes(status)
    ?'warning'
    :['working','waiting_result','evaluating','waiting_review'].includes(status)
    ?'working'
    :'';
  return `<span class="badge ${variant}">${esc(labels[status]||status)}</span>`;
}
export function time(value) { return value ? new Date(value).toLocaleTimeString(dateLocale(),{hour:'2-digit',minute:'2-digit',second:'2-digit'}) : '—'; }
export function resourceAmount(n){return typeof n==='number'?`${(n/1073741824).toLocaleString(dateLocale(),{maximumFractionDigits:1})} GiB`:t('settings.amount.unknown');}
// "고급 설정" 접기: 내용은 지우지 않고 접기만 한다. 화면을 다시 그려도 사용자가 연 것은 열려 있도록 키로 기억한다.
// openByDefault: 지금 유일한 경로라서 처음에는 펼쳐 두는 항목이다(사용자가 접으면 그 선택을 기억한다).
export const openAdvanced = new Set(), closedAdvanced = new Set();
// 카드 접힘(키가 card-로 시작하는 것)의 펼침 상태는 이 브라우저에 기억한다. 못 읽거나 못 써도 화면은 그대로 동작한다.
const FOLD_KEY = 'rt-card-folds';
try {
  for (const key of JSON.parse(localStorage.getItem(FOLD_KEY) || '[]')) if (typeof key === 'string' && key.startsWith('card-')) openAdvanced.add(key);
} catch { /* 저장소를 못 쓰는 브라우저 */ }
export function rememberFolds() {
  try { localStorage.setItem(FOLD_KEY, JSON.stringify([...openAdvanced].filter(key => key.startsWith('card-')))); } catch { /* 못 써도 된다 */ }
}
export const advanced = (key, summary, body, className = '', openByDefault = false) => `<details class="advanced-fold ${className}" data-adv="${esc(key)}"`
  + `${openAdvanced.has(key) || (openByDefault && !closedAdvanced.has(key)) ? ' open' : ''}><summary>${esc(summary)}</summary>${body}</details>`;

// 다시 그린 접힘에도 사용자의 열기/닫기 선택을 적용한다. 기본 열림은 선택 이력이 없을 때만 쓴다.
export function restoreFolds(root) {
  for (const fold of root.querySelectorAll('details[data-adv]')) {
    if (openAdvanced.has(fold.dataset.adv)) fold.open = true;
    else if (closedAdvanced.has(fold.dataset.adv)) fold.open = false;
  }
}
