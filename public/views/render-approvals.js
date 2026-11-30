// 목표 화면의 "실행 허가 묻기" 조각(순수 함수). 켤 수 있는 것: 원탁의 AI가 직접 관리하는 Codex 앱 서버 에이전트, 파일을 고치는 Claude CLI 에이전트(WO-12).
import { esc } from '../shared/esc.js';
import { t } from '../i18n/index.js';

const codexApp = session => session.provider === 'codex' && session.interface === 'app' && session.transport === 'managed'
  && session.connection === 'app-server';
const claudeCli = session => session.provider === 'claude' && session.interface !== 'app' && session.transport === 'managed'
  && session.mode === 'workspace-write';
export const supportsApprovals = session => Boolean(session) && (codexApp(session) || claudeCli(session));

const CODEX_HINT = () => t('decisions.approvals.codexHint');
const CLAUDE_HINT = () => t('decisions.approvals.claudeHint');

export function approvalsPanel(run, session, ended = false) {
  if (!supportsApprovals(session)) return '';
  const on = run.askApprovals === true, claude = claudeCli(session);
  const off = claude ? t('decisions.approvals.offClaude') : t('decisions.approvals.offDefault');
  return `<hr><h3>${t('decisions.approvals.heading')}</h3><p>${on ? t('decisions.approvals.on') : off}</p>`
    + `${ended ? '' : `<button data-approvals="${on ? 'false' : 'true'}" data-run-id="${esc(run.id)}">`
      + `${on ? (claude ? t('decisions.approvals.stopAsking') : t('decisions.approvals.backToDeny')) : t('decisions.approvals.turnOn')}</button>`}`
    + `<p class="hint">${claude ? CLAUDE_HINT() : CODEX_HINT()}</p>`;
}
