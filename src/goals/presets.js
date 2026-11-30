// 협업 역할 프리셋(WO-7b). 목표 빠른 시작이 "혼자 / 실행+리뷰 / 총괄+실행+리뷰" 중 하나로 역할을 정하는 순수 규칙. DOM·저장소 없음.
// 실행은 지금 한 명뿐이다(사용자 결정, WO-7 Q1). 나중에 늘릴 수 있게 workerIds 배열로 받되 길이는 1로 제한한다.
import { quickAssignmentReleased } from './states.js';
import { connectionCapabilities, isAppInterface, canTakeReadOnlyRoles } from '../agents/providers/index.js';
import { runSessionIds } from './run-sessions.js';
import { m } from '../../public/i18n/index.js';
import { preferredProvider } from '../../public/shared/provider-default.js';

export const QUICK_PRESETS = ['solo', 'pair', 'review', 'lead'];
export const MAX_WORKERS = 1;
export const PRESET_LABELS = { solo: '혼자', pair: '총괄 + 실행 (2명)', review: '실행 + 리뷰', lead: '총괄 + 실행 + 리뷰' };

// 총괄을 맡을 수 있는 에이전트인가: Codex 앱 서버로 연결된 관리 세션은 다른 세션에 직접 위임할 수 없다(서버 createRun의 같은 규칙).
// 세션이 아직 없으면(새로 만들 때) 만들어지는 세션은 앱 서버 연결이 아니므로 맡을 수 있다.
export const leadAllowed = session => !session || session.connection !== 'app-server';

// 열려 있는(끝나지 않은) 목표가 쓰는 에이전트 id 집합.
export const openAgentIds = runs => new Set(runs.filter(r => !quickAssignmentReleased(r.status)).flatMap(runSessionIds).filter(Boolean));

// 실행이 될 수 있는 세션(서버 createRun과 같은 규칙, 이 한 곳에서 정한다):
// ① 기존 Codex 앱 실행 세션(관리 세션, 앱 서버 연결이 아닌 것, 네이티브 id 있음) 또는 ② 파일을 고칠 수 있는 관리 CLI 세션(Claude CLI 포함, 리뷰 역할이 아닌 것).
export const codexAppWorker = s => connectionCapabilities(s).route === 'codex-desktop' && connectionCapabilities(s).automaticDelivery && Boolean(s.nativeId)
  && s.connection !== 'app-server';
export const cliWorker = s => connectionCapabilities(s).automaticDelivery && !isAppInterface(s) && s.mode === 'workspace-write' && s.role !== 'reviewer'
  && s.connection !== 'app-server';
export const workerAllowed = s => codexAppWorker(s) || cliWorker(s);
// 실행 후보: 이 폴더의 쉬는 세션 중 위 규칙에 맞는 것. 기존 Codex 앱 세션을 먼저, 그다음 CLI 세션(최근 것부터).
export function qualifiedWorkers(sessions, folder, open = new Set()) {
  return sessions.filter(s => workerAllowed(s) && s.cwd === folder && ['prepared', 'idle'].includes(s.state) && !open.has(s.id))
    .sort((a, b) => Number(codexAppWorker(b)) - Number(codexAppWorker(a)) || (b.createdAt || 0) - (a.createdAt || 0));
}

// 리뷰 공급자 기본값(2026-11-21 사용자 결정: 같은 공급자 우선, 독립 검토는 사용자가 다른 공급자를 고를 때): 작업하는 에이전트와 같은 공급자(별도 읽기 전용 에이전트).
// 같은 공급자를 쓸 수 없으면 가장 최근에 쓴 다른 공급자, 그것도 없으면 기본 공급자(Claude, 없으면 첫째). 다른 공급자는 설치·로그인된 경우에만 고를 수 있다.
export function reviewerProviderDefault(workProvider, usableProviders, recentProviders = []) {
  if (usableProviders.includes(workProvider)) return workProvider;
  return recentProviders.find(p => usableProviders.includes(p)) ?? preferredProvider(usableProviders);
}

const fail = (msg, status) => ({ error: String(msg), errorMsg: msg, status });

// 입력 검사와 기본값 채움. 돌려주는 값: { preset, reviewerProvider, workerIds } 또는 { error, status }.
// input: { preset, reviewerProvider, workerIds }, context: { workProvider, usableProviders, recentProviders, workers(후보 세션 목록) }
export function resolvePreset(input, { workProvider, usableProviders, recentProviders = [], workers = [] }) {
  const preset = input.preset ?? 'solo';
  if (!QUICK_PRESETS.includes(preset)) return fail(m('srverrors.preset.check'), 400);
  if (preset === 'solo') {
    if (input.reviewerProvider !== undefined || (input.workerIds ?? []).length) return fail(m('srverrors.preset.solo'), 400);
    return { preset, reviewerProvider: null, workerIds: [] };
  }
  const reviewable = usableProviders.filter(canTakeReadOnlyRoles);      // 리뷰는 읽기 전용이다: Antigravity는 아직 고를 수 없다
  const reviewerProvider = input.reviewerProvider ?? reviewerProviderDefault(workProvider, reviewable, recentProviders);
  if (!reviewerProvider || !reviewable.includes(reviewerProvider)) return fail(m('srverrors.preset.noReviewer'), 409);
  if (preset === 'review' || preset === 'pair') {
    if ((input.workerIds ?? []).length) return fail(m('srverrors.preset.pairNoWorker'), 400);
    return { preset, reviewerProvider, workerIds: [] };
  }
  const given = input.workerIds;
  if (given !== undefined && (!Array.isArray(given) || given.length > MAX_WORKERS || given.some(x => typeof x !== 'string'))) {
    return fail(m('srverrors.preset.maxWorkers', MAX_WORKERS), 400);
  }
  // 실행 후보가 없으면 빈 목록: 시작할 때 이 폴더에 파일을 고칠 수 있는 새 CLI 세션을 자동으로 만든다(quickGoalRun).
  const ids = given?.length ? given : workers.slice(0, MAX_WORKERS).map(s => s.id);
  if (!ids.every(workerId => workers.some(s => s.id === workerId))) return fail(m('srverrors.preset.workerUnavailable'), 409);
  return { preset, reviewerProvider, workerIds: ids };
}
