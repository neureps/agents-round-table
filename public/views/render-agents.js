// "사용 가능한 에이전트" 목록의 순수 렌더 함수. 서버의 감지 결과(GET /api/agents/detect)만 받는다.
// 행마다 공급자 이름, 상태 한 줄, 버튼 하나(사용 / 설치 방법 / 명령 복사)를 보인다. 안내 명령은 복사 버튼으로 준다.
import { esc } from '../shared/esc.js';
import { readOnlyNote, readOnlyUnsupported, postOnlyNote, isPostOnlyProvider, providerNote, termsNotice } from '../shared/labels.js';
import { t, currentLocale } from '../i18n/index.js';
export const QUICK_ROLES = Object.freeze({ get actor() { return t('labels.role.actor'); }, get reviewer() { return t('labels.role.reviewer'); }, get coordinator() { return t('labels.role.coordinator'); } });
// 상세 만들기 창이 보내는 허용 범위: 파일을 고치는 것은 실행뿐이고 총괄·리뷰는 읽기 전용이다.
export const sessionDialogMode = role => (role === 'actor' ? 'workspace-write' : 'read-only');
export function quickAgentRequest(provider, role) {
  if (!Object.hasOwn(QUICK_ROLES, role)) throw new Error(t('labels.agent.roleCheck'));
  return { provider, role, ...(currentLocale() === 'en' ? { language: 'en' } : {}) };
}
// 쓸 수 없는 이유 한마디(접수의 공급자 목록·홈과 접수의 안내가 함께 쓴다).
const SHORT_STATES = { 'not-installed': 'notInstalled', 'login-needed': 'loginNeeded', 'auth-mismatch': 'subscriptionNeeded', 'trust-needed': 'trustNeeded', 'folder-missing': 'folderMissing' };
export const unusableReason = agent => t(`home.agentState.${SHORT_STATES[agent?.state] || 'check'}`);
export const noneUsable = agents => Array.isArray(agents) && !agents.some(a => a.usable);
const reasons = agents => agents.filter(a => a.state !== 'disabled').map(a => `${a.label || a.provider}: ${unusableReason(a)}`).join(' · ');
const toAgents = () => `<button type="button" class="primary" data-view="sessions">${t('home.noAgent.open')}</button>`;
export const renderNoAgentWarning = agents => `<div class="warning-box" role="status" data-no-agent><p>${t('home.noAgent.warning')}${reasons(agents) ? ` (${esc(reasons(agents))})` : ''}</p>${toAgents()}</div>`;
// 홈 맨 위 카드. 에이전트를 이미 만든 사람에게는 모두가 「설치 안 됨·로그인 필요」일 때만 보인다(다른 인증 방식으로 쓰는 경우를 막지 않는다).
export function renderHomeNoAgent(agents, sessionCount = 0) {
  if (!noneUsable(agents) || (sessionCount && !agents.every(a => ['not-installed', 'login-needed', 'disabled'].includes(a.state)))) return '';
  return `<section class="card home-no-agent" data-home-card="no-agent"><h2>${t('home.noAgent.title')}</h2><p class="home-line">${esc(reasons(agents) || t('home.noAgent.none'))}</p>${toAgents()}</section>`;
}
// 역할별 기본 허용 범위 안내(서버의 defaultAgentMode와 같은 규칙).
export const ROLE_RULE = Object.freeze({ get actor() { return t('labels.agent.ruleActor'); }, get reviewer() { return t('labels.agent.ruleReviewer'); } });

function actions(agent, role = 'actor') {
  const action = agent.action;
  if (agent.usable && role !== 'actor' && readOnlyUnsupported(agent.provider)) return `<button class="primary" disabled data-quick-locked="${esc(agent.provider)}">${t('labels.agent.use')}</button><p class="hint">${esc(readOnlyNote())}</p>`;
  if (agent.usable) return `<button class="primary" data-quick="${esc(agent.provider)}">${t('labels.agent.use')}</button>`;
  if (action?.kind === 'install') {
    return `<code class="detect-command">${esc(action.command)}</code><button data-copy-command="${esc(action.command)}">${t('labels.agent.copy')}</button>`
      + `<a class="link-button" href="${esc(action.url)}" target="_blank" rel="noopener noreferrer">${t('labels.agent.installGuide')}</a>`;
  }
  if (action?.command) return `<code class="detect-command">${esc(action.command)}</code><button data-copy-command="${esc(action.command)}">${t('labels.agent.copy')}</button>`;
  return '';
}

export function renderDetect(agents, role = 'actor', { needsProject = false } = {}) {
  if (!agents) return `<p class="hint" role="status">${t('labels.agent.checking')}</p>`;
  // 처음 설치: 만들 폴더가 아직 없다. 「이 에이전트 사용」 대신 첫 프로젝트로 보낸다.
  const start = needsProject && agents.some(a => a.usable)
    ? `<div class="first-project"><p class="hint">${t('labels.agent.firstProject')}</p><button type="button" class="primary" data-view="home">${t('labels.agent.startFirst')}</button></div>` : '';
  const roles = `<div class="role-pick" data-tier="collab" role="group" aria-label="${t('labels.agent.roleGroup')}">${t('labels.agent.role')}`
    + Object.entries(QUICK_ROLES).map(([key, label]) => `<button type="button" data-quick-role="${key}" aria-pressed="${key === role}">${label}</button>`)
      .join('')
    + '</div>';
  const rule = `<p class="hint role-rule">${esc(ROLE_RULE.actor)} ${esc(ROLE_RULE.reviewer)}</p>`;
  return (needsProject ? start : roles + rule) + `<p class="hint terms-notice">${esc(termsNotice())}</p>` + agents.map(agent => `<section class="card detect-row" data-detect="${esc(agent.provider)}" data-state="${esc(agent.state)}">`
    + `<div><h3>${esc(agent.label)}${providerNote(agent.provider)} <span class="source" ${agent.path ? `title="${esc(agent.path)}"` : ''}>`
    + `${esc(agent.command)}${agent.version ? ` · ${esc(agent.version)}` : ''}</span></h3><p class="detect-line">${esc(agent.line)}</p>`
    + `${agent.notice ? `<p class="hint">${esc(agent.notice)}</p>` : ''}${isPostOnlyProvider(agent.provider) ? `<p class="hint">${esc(postOnlyNote())}</p>` : ''}`
    + `${agent.alternate ? `<p class="hint">${t('labels.agent.alternate', esc(agent.alternate.label), esc(agent.alternate.command))}</p>` : ''}</div>`
    + `<div class="detect-actions">${needsProject && agent.usable ? '' : actions(agent, role)}</div></section>`).join('');
}
