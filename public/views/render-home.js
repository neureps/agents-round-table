// 홈 카드(목표·에이전트·기기)의 상태 문구와 다음 행동. DOM·네트워크 없이 /api/state 스냅샷과 합류 정보만 받는다.
// 상태 문구 규칙: "지금 상태. 다음에 할 일." 두 문장.
import { pendingDecision } from '../shared/decision-pending.js';
import { t } from '../i18n/index.js';

const CLOSED = new Set(['completed', 'cancelled']);
const ALIVE = new Set(['prepared', 'idle', 'working', 'terminal']);

// 사용자 결정을 기다리는 목표: 앱 도구 권한, 사용자 확인, 막힘, 상한 도달, 재시작 뒤 복구 대기.
export const isDecisionWait = (r,deliveries=[]) => (Boolean(r.waitingOn)
  || (['awaiting_user', 'blocked', 'limit_reached'].includes(r.status) && !pendingDecision(r,deliveries))
  || (r.status === 'paused' && Boolean(r.restartRecovery)));

// inbox: 서버가 계산한 결정함의 열린 항목 수(counts.total). 주어지면 결정 대기 수는 이 값 하나만 쓴다(홈의 숫자가 결정함 카드 수와 같다).
export function goalsSummary(runs, projects, releases = 0, inbox = null, deliveries = []) {
  const open = runs.filter(r => !CLOSED.has(r.status));
  const waiting = runs.filter(r=>isDecisionWait(r,deliveries));
  const paused = open.filter(r => r.status === 'paused' && !isDecisionWait(r,deliveries));
  const active = open.filter(r => !isDecisionWait(r,deliveries) && !['paused'].includes(r.status));
  const decisions = inbox ?? waiting.length + releases, testing = open.filter(r => r.connectionCheck === 'running').length;
  const counts = t('goals.home.counts', active.length, decisions, paused.length, testing);
  let line;
  if (decisions) line = t('goals.home.decideFirst', counts);
  else if (!projects.length) line = t('goals.home.noProject');
  else if (active.length + paused.length) line = t('goals.home.more', counts);
  else line = t('goals.home.idle');
  return { open, waiting: decisions, active: active.length, paused: paused.length, line, button: t('goals.home.newGoal') };
}

export function agentsSummary(sessions) {
  const live = sessions.filter(s => ALIVE.has(s.state)).length, down = sessions.length - live;
  let line;
  if (!sessions.length) line = t('goals.home.noAgent');
  else if (down) line = t('goals.home.agentsDown', live, down);
  else line = t('goals.home.agentsOk', live);
  return { live, down, line, button: t('goals.home.addAgent') };
}

// devices: 합류 서비스가 있을 때 { host: { devices: [...] }, client: { phase } }, 없거나 읽지 못하면 null.
export function devicesSummary(devices) {
  const participants = devices?.host?.devices?.length || 0, joined = devices?.client?.phase === 'joined';
  if (joined) return { participants, joined, line: t('goals.home.joined'), button: t('goals.home.seeDevices') };
  if (participants) return { participants, joined, line: t('goals.home.participants', participants), button: t('goals.home.seeDevices') };
  return { participants, joined, line: t('goals.home.alone'), button: t('goals.home.chooseHost') };
}

// 작업 폴더는 마지막 이름만 보여 준다(전체 경로는 title 속성과 목표 상세에 있다). 끝의 구분자·윈도 경로·빈 값을 처리한다.
export const folderName = folder => String(folder ?? '').split(/[\\/]+/).filter(Boolean).at(-1) ?? String(folder ?? '');

// 선택한 표시 기기는 전역 모드와 관계없이 적용한다.
export const effectiveFilter = filter => filter || 'all';

// 같은 폴더 이름이 서로 다른 경로에 둘 이상 있으면 상위 폴더 하나를 붙여(…/상위/이름) 구분한다.
export function folderLabels(folders) {
  const unique = [...new Set(folders.filter(Boolean))], names = new Map();
  for (const folder of unique) names.set(folderName(folder), (names.get(folderName(folder)) || 0) + 1);
  return new Map(unique.map(folder => {
    const parts = String(folder).split(/[\\/]+/).filter(Boolean), name = folderName(folder);
    return [folder, names.get(name) > 1 && parts.length > 1 ? `…/${parts.at(-2)}/${name}` : name];
  }));
}

// 홈에서 [새 목표]를 누르면 쓸 프로젝트: 지금 고른 프로젝트, 없으면 가장 최근에 목표를 만든 프로젝트. 프로젝트가 없으면 null.
export function defaultProject(projects, runs, selected) {
  if (selected && selected !== 'unassigned' && projects.some(p => p.id === selected)) return selected;
  const latest = p => Math.max(0, ...runs.filter(r => r.projectId === p.id).map(r => r.createdAt || 0));
  return [...projects].sort((a, b) => latest(b) - latest(a))[0]?.id ?? null;
}
