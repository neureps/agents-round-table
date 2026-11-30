import { codexManagedProvider } from './codex-managed.js';
import { codexDesktopProvider } from './codex-desktop.js';
import { claudeAppProvider } from './claude-app.js';
import { cliProvider } from './cli.js';
import { canTakeReadOnlyRoles } from './commands.js';
export { cliCommand, canTakeReadOnlyRoles, HIDDEN_PROVIDERS, isSelectableProvider, antigravityEnabled, providerOff, PROVIDER_OFF_REASON, requireProviderOn } from './commands.js';

// 공급자 레지스트리. 세션이 어느 연결 방식인지는 각 항목의 matches(session)가 정하고, 앞에서부터 처음 맞는 항목을 쓴다.
// 새 공급자나 연결은 모듈을 만들어 여기에 한 줄 추가하면 된다. CliAdapters는 이 목록을 조회만 한다.
// 항목의 메서드는 모두 첫 인자로 ctx(CliAdapters)를 받는다: {matches(session), route?, probe?, create?, recoverCreation?, inspect?, deliver, recoverReply?, update?, close?}
export const providers = [codexManagedProvider, codexDesktopProvider, claudeAppProvider, cliProvider];
export { cliProvider };
export const providerFor = session => providers.find(provider => provider.matches(session));
// 화면의 "앱 연결" 목록(연결 경로와 라벨)
export const appRoutes = providers.filter(provider => provider.route);

// Connection facts only. Role, state, ownership and platform policy stay with each feature.
// 사람이 앱에서 승인하는 외부 앱 연결인가(Claude 앱, 또는 앱 서버가 아닌 Codex 앱): 이미 보낸 질문은 취소할 수 없어 방해금지 중에는 새로 보내지 않는다.
export const isExternalApp = session => session?.interface === 'app' && (session.provider === 'claude' || (session.provider === 'codex' && session.connection !== 'app-server'));
// 원탁이 직접 띄우는 CLI 세션인가(앱 연결도, 앱 서버도 아니다): 대화·접수 총괄·복구가 이 연결에서만 동작한다.
export const isManagedCli = session => session?.transport === 'managed' && session.interface !== 'app' && session.connection !== 'app-server';
// Codex 앱 서버로 관리하는 세션인가(원탁의 AI가 관리하는 앱 에이전트).
export const isCodexAppServer = session => session?.provider === 'codex' && session.interface === 'app' && session.transport === 'managed' && session.connection === 'app-server';
// 연결 사실을 묻는 이름들(S11): agents 밖에서는 공급자·연결 문자열을 직접 비교하지 않고 이것을 쓴다. 식은 옛 비교와 같다.
export const SUPPORTED_PROVIDERS = Object.freeze(['codex', 'claude', 'gemini', 'antigravity']);
export const isSupportedProvider = name => SUPPORTED_PROVIDERS.includes(name);
export const isMailbox = session => session?.transport === 'mailbox';        // 직접 확인(우편함) 연결
export const isManagedTransport = session => session?.transport === 'managed';      // 원탁이 관리하는 연결
export const isAppInterface = session => session?.interface === 'app';      // 공급자 앱 연결
export const isAntigravity = who => who?.provider === 'antigravity';
export const isCodexProvider = who => who?.provider === 'codex';
export const acceptsReadDirs = session => session?.provider === 'claude';      // --add-dir로 읽기 폴더를 열 수 있는 공급자(Claude CLI)
export const needsCodexFolderCheck = session => session?.provider === 'codex' && !isAppInterface(session);      // Codex CLI: 보내기 전에 작업 폴더를 확인한다
export const safeCommandAllowlist = session => session?.provider === 'claude';      // 안전 명령 목록을 인자로 줄 수 있는 공급자
export const claudeApprovalFlow = session => session?.provider === 'claude' && !isAppInterface(session);      // Claude CLI의 승인 서버 흐름
export const hasAppReplyRecovery = session => ['codex', 'claude'].includes(session?.provider) && isAppInterface(session) && isManagedTransport(session);
export const isCodexDesktop = session => session?.provider === 'codex' && session.connection === 'desktop';
export function connectionCapabilities(session) {
  const provider = providerFor(session), managed = session.transport === 'managed';
  const cli = managed && session.interface !== 'app' && isSupportedProvider(session.provider);
  const app = managed && session.interface === 'app' && provider !== cliProvider;
  return { route: provider.id, automaticDelivery: cli || app, modelControl: cli, externalApp: isExternalApp(session),
    inspect: app && typeof provider.inspect === 'function', update: app && typeof provider.update === 'function',
    replyRecovery: app && typeof provider.recoverReply === 'function',
    intakeCoordinator: cli && session.connection !== 'app-server' && canTakeReadOnlyRoles(session.provider), terminal: cli && ['codex','claude'].includes(session.provider),
    preApproval: !isAntigravity(session), readOnlyRoles: canTakeReadOnlyRoles(session.provider) };
}
