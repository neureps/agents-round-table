// 에이전트 표시 이름(순수 함수): Roundtable이 프로젝트를 위해 만든 에이전트(총괄·실행·리뷰, 접수 총괄 포함)는 「프로젝트 이름 · 역할 · 모델 이름」으로 보인다.
// 저장된 이름(session.name)과 내부 ID·native 연결은 바꾸지 않고 화면에서 계산하므로 프로젝트 제목·역할·모델이 바뀌면 이름도 따라 바뀐다.
// 사용자가 직접 지은 이름(nameSource === 'user')은 그대로 둔다. 프로젝트에 속하지 않은 에이전트는 저장된 이름을 쓴다.
import { modelDisplayName } from './model-names.js';
import { ROLE_NAMES, AGENT_STATE_NAMES } from './labels.js';
import { t } from '../i18n/index.js';

export { ROLE_NAMES };
// 이 에이전트가 속한 프로젝트와 역할: 만들 때 붙은 createdFor를 먼저, 없으면 프로젝트의 역할 연결(접수 총괄·역할 설정)을 본다.
export function agentPlace(session, state) {
  const projects = state?.projects || [];
  const owner = projects.find(p => p.id === session.createdFor);
  if (owner) return { project: owner, role: ROLE_NAMES[session.role] ? session.role : bound(owner, session.id) };
  for (const p of projects) { const role = bound(p, session.id);if (role) return { project: p, role }; }
  return { project: null, role: null };
}
function bound(project, sessionId) {
  const roles = project.roles || {};
  if ([project.intake?.lead?.sessionId, roles.leadSessionId].includes(sessionId)) return 'coordinator';
  if ([roles.workerSessionId, roles.agentSessionId].includes(sessionId)) return 'actor';
  if (roles.reviewerSessionId === sessionId) return 'reviewer';
  return null;
}
export function agentDisplayName(session, state) {
  if (!session || session.nameSource === 'user') return session?.name ?? '';
  const { project, role } = agentPlace(session, state);
  if (!project || !ROLE_NAMES[role]) return session.name;
  if (session.chatFor) return `${project.name || t('goals.agentName.project')} · ${t('goals.agentName.chatLead')} · ${session.model ? modelDisplayName(session.provider, session.model) : t('goals.agentName.providerDefault')}`;      // 사용자와 직접 대화하는 읽기 전용 총괄(C4)
  const base = `${project.name || t('goals.agentName.project')} · ${ROLE_NAMES[role]} · ${session.model ? modelDisplayName(session.provider, session.model) : t('goals.agentName.providerDefault')}`;
  const same = (state.sessions || []).filter(s => s.nameSource !== 'user' && !s.chatFor && s.createdFor === project.id && agentPlace(s, state).role === role)
    .sort((a, b) => (a.createdAt || 0) - (b.createdAt || 0) || String(a.id).localeCompare(String(b.id)));
  const index = same.findIndex(s => s.id === session.id);
  return index > 0 ? `${base} ${index + 1}` : base;
}
// 목록 묶음: 프로젝트별(머리글) → 총괄 → 실행 → 리뷰, 어느 프로젝트에도 속하지 않은 에이전트는 「프로젝트 없음」.
export function agentGroups(sessions, state) {
  const order = ['coordinator', 'actor', 'reviewer'], groups = new Map();
  for (const s of sessions) {
    const { project, role } = agentPlace(s, state), key = project?.id ?? '';
    if (!groups.has(key)) groups.set(key, { id: key, title: project?.name || t('goals.agentName.noProject'), items: [] });
    groups.get(key).items.push({ session: s, role });
  }
  for (const g of groups.values()) g.items.sort((a, b) => (order.indexOf(a.role) + 1 || 9) - (order.indexOf(b.role) + 1 || 9) || (a.session.createdAt || 0) - (b.session.createdAt || 0));
  return [...groups.values()].sort((a, b) => (a.id === '') - (b.id === '') || a.title.localeCompare(b.title, 'ko'));
}
// 목록 줄의 상태: 「Codex · 연결 끊김(다시 연결 필요)」처럼 쉬운 말로. 관리 CLI 같은 내부 용어는 상세 화면에서만 보인다.
export const agentStateText = state => AGENT_STATE_NAMES[state] || t('goals.agentName.checking');
