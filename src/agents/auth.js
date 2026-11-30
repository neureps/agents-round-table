import path from 'node:path';
import os from 'node:os';
import { readFile } from 'node:fs/promises';
import { execute } from './process.js';
import { check } from '../core/util.js';
import { m, setMsg } from '../../public/i18n/index.js';

const apiVariables = [
  'OPENAI_API_KEY',
  'CODEX_API_KEY',
  'CODEX_ACCESS_TOKEN',
  'ANTHROPIC_API_KEY',
  'ANTHROPIC_AUTH_TOKEN',
  'ANTHROPIC_BASE_URL',
  'CLAUDE_CODE_USE_BEDROCK',
  'CLAUDE_CODE_USE_VERTEX',
  'CLAUDE_CODE_USE_FOUNDRY',
  'GEMINI_API_KEY',
  'GOOGLE_API_KEY',
  'GOOGLE_GENAI_USE_VERTEXAI',
  'GOOGLE_APPLICATION_CREDENTIALS',
  'GOOGLE_GEMINI_BASE_URL',
  'GEMINI_CLI_USE_COMPUTE_ADC',
  'CLOUD_SHELL'
];
export function authEnvironment(mode = 'subscription', source = process.env) {
  const env = { ...source };
  if (mode === 'subscription') {
    // Empty rather than undefined: .env loaders cannot silently fill these keys.
    for (const key of Object.keys(env)) if (apiVariables.includes(key.toUpperCase())) env[key] = '';
    for (const key of apiVariables) env[key] = '';
    env.GOOGLE_GENAI_USE_GCA = 'true';
  } else env.GOOGLE_GENAI_USE_GCA = '';
  return env;
}
// 준비 검사 한 줄. label·detail·action은 m()이며 화면용 문장(한국어)과 키를 함께 적는다.
const step = (id, label, status, detail, action = null) => {
  const row = setMsg(setMsg({ id, label: null, status, detail: null, action: null }, 'label', label), 'detail', detail);
  return action ? setMsg(row, 'action', action) : row;
};
const failure = msg => Object.assign(new Error(String(msg)), { msg });
// 로그인 확인 명령이 시간 안에 끝나지 않은 것(부하·느린 시작)은 로그아웃과 다르다: 「확인 실패」로 따로 알리고 호출하는 쪽이 기다렸다 다시 시도한다.
export const AUTH_UNCONFIRMED = String(m('srvagents.auth.unconfirmed'));
const timedOut = result => result?.reason === 'timeout';
async function readJson(filename) {
  try {
    return JSON.parse(await readFile(filename, 'utf8'));
  }
  catch (error) {
    if (error.code === 'ENOENT') return null;
    throw failure(m('srvagents.auth.settingsUnreadable'));
  }
}

// Public diagnostics contain no account details, credential contents or environment values.
export async function authReadiness(session, runner = execute, { readSettings = readJson } = {}) {
  const mode = session.authMode || 'subscription', env = authEnvironment(mode);
  if (session.provider === 'antigravity') {      // 로그인 상태를 묻는 명령이 없어 `agy models`(모델 호출 아님)가 목록을 돌려주는지로 본다. 구독 로그인만 지원한다.
    const result = await runner('agy', ['models'], { cwd: session.cwd, env, timeoutMs: 20000, maxBytes: 20000 });
    const loggedIn = result.code === 0 && String(result.stdout).split('\n').some(line => line.includes('\t'));
    const action = m('srvagents.auth.agyLogin');
    return { source: 'antigravity', checks: [
      step('login', m('srvagents.auth.loginLabel'), loggedIn ? 'ready' : 'blocked', m(loggedIn ? 'srvagents.auth.agyListed' : 'srvagents.auth.agyUnknown'), loggedIn ? null : action),
      step('auth', m('srvagents.auth.methodLabel'), mode === 'subscription' ? (loggedIn ? 'ready' : 'blocked') : 'blocked', m(mode === 'subscription' ? 'srvagents.auth.isSubscription' : 'srvagents.auth.agySubscriptionOnly'), mode === 'subscription' ? (loggedIn ? null : action) : m('srvagents.auth.chooseSubscription')),
      step('trust', m('srvagents.auth.folderLabel'), 'ready', m('srvagents.auth.noTrustCheck'))
    ] };
  }
  if (['codex', 'claude'].includes(session.provider)) {
    const codex = session.provider === 'codex';
    const askStatus = timeoutMs => runner(session.provider, codex ? ['login', 'status'] : ['auth', 'status', '--json'], { cwd: session.cwd, env, timeoutMs, maxBytes: 16000 });
    let result = await askStatus(5000);
    if (timedOut(result)) result = await askStatus(25000);      // 부하에서 느린 시작일 수 있으니 한 번 더, 더 길게 확인한다
    // 로그아웃이라는 분명한 답(Claude: 읽을 수 있는 JSON의 loggedIn=false, Codex: 「Not logged in」 글)이 아니면 로그아웃으로 단정하지 않는다: 시작 실패·비정상 종료·빈 출력·읽을 수 없는 출력은 모두 「확인 실패」로 보고 두 번까지 짧게 다시 묻는다(실제 로그인된 상태가 0.4초 만에 「로그인 미확인」으로 끝나 사용자 대화가 전달되지 않던 사고).
    const parsed = r => { try { return JSON.parse(r.stdout); } catch { return null; } };
    const definite = r => codex ? r.code === 0 || /not logged in|logged out/i.test(`${r.stdout}\n${r.stderr}`) : parsed(r)?.loggedIn === true || parsed(r)?.loggedIn === false;
    for (let again = 0; again < 2 && !timedOut(result) && !definite(result); again++) {
      await new Promise(resolve => setTimeout(resolve, session.authRetryMs ?? 700));
      result = await askStatus(25000);
    }
    if (timedOut(result) || !definite(result)) {      // 그래도 끝나지 않거나 분명한 답이 없으면 로그아웃으로 단정하지 않는다
      const action = m('srvagents.auth.retryLater');
      return { source: mode === 'subscription' ? codex ? 'chatgpt' : 'claude.ai' : 'api', checks: [
        step('login', m('srvagents.auth.loginLabel'), 'unconfirmed', m('srvagents.auth.unconfirmedDetail', m('srvagents.auth.unconfirmed'), codex ? 'Codex' : 'Claude',
          timedOut(result) ? m('srvagents.auth.timedOut') : m('srvagents.auth.noClearAnswer', result.code ?? m('srvagents.auth.none'), result.reason || '')), action),
        step('trust', m('srvagents.auth.folderLabel'), 'ready', m('srvagents.auth.noTrustCheckTools'))
      ] };
    }
    let info = {};
    if (!codex) {
      try {
        info = JSON.parse(result.stdout);
      } catch {}
    }
    const output = codex ? `${result.stdout}\n${result.stderr}` : '';
    const loggedIn = codex ? result.code === 0 : result.code === 0 && info.loggedIn === true;
    const matches = codex ? (mode === 'subscription' ? /ChatGPT/i.test(output) : /API key/i.test(output) || Boolean(env.CODEX_API_KEY))
      : mode === 'subscription' ? info.authMethod === 'claude.ai' : ['api_key', 'apiKey', 'anthropic'].includes(info.authMethod);
    const action = m(codex ? 'srvagents.auth.codexLogin' : 'srvagents.auth.claudeLogin');
    return { source: mode === 'subscription' ? codex ? 'chatgpt' : 'claude.ai' : 'api', checks: [
      step(
        'login',
        m('srvagents.auth.loginLabel'),
        loggedIn ? 'ready' : 'blocked',
        loggedIn ? m('srvagents.auth.loggedIn') : m('srvagents.auth.loginUnknown', codex ? 'Codex' : 'Claude'),
        loggedIn ? null : action
      ),
      step(
        'auth',
        m('srvagents.auth.methodLabel'),
        loggedIn && matches ? 'ready' : 'blocked',
        loggedIn && matches ? m('srvagents.auth.methodMatches', mode === 'subscription' ? m('srvagents.auth.subscriptionName') : 'API') : m('srvagents.auth.methodMismatch'),
        loggedIn && matches ? null : action
      ),
      step('trust', m('srvagents.auth.folderLabel'), 'ready', m('srvagents.auth.noTrustCheckTools'))
    ] };
  }
  const system = process.env.GEMINI_CLI_SYSTEM_SETTINGS_PATH
    || (
      process.platform === 'darwin'
        ? '/Library/Application Support/GeminiCli/settings.json'
        : process.platform === 'win32'
        ? 'C:\\ProgramData\\gemini-cli\\settings.json'
        : '/etc/gemini-cli/settings.json'
    );
  const paths = [
    process.env.GEMINI_CLI_SYSTEM_DEFAULTS_PATH || path.join(path.dirname(system), 'system-defaults.json'),
    path.join(os.homedir(), '.gemini', 'settings.json'),
    path.join(session.cwd, '.gemini', 'settings.json'),
    system
  ];
  let selected, enforced, folderTrust = true, external = false;
  for (const filename of paths) {
    const settings = await readSettings(filename);
    if (!settings) continue;
    const auth = settings.security?.auth || {};
    selected = auth.selectedType ?? selected;
    enforced = auth.enforcedType ?? enforced;
    external = auth.useExternal ?? external;
    folderTrust = settings.security?.folderTrust?.enabled ?? folderTrust;
  }
  const expected = mode === 'subscription' ? 'oauth-personal' : 'gemini-api-key';
  const matches = selected === expected && (!enforced || enforced === expected) && !external;
  const checks = [
    // authType: 설정에 선택된 인증 종류(없으면 null). 개인 Google 계정(oauth-personal)이 종료됐음을 알리는 데 쓴다.
    Object.assign(step(
      'auth',
      m('srvagents.auth.methodLabel'),
      matches ? 'ready' : 'blocked',
      matches ? m('srvagents.auth.geminiSelected', mode === 'subscription' ? m('srvagents.auth.googleSubscription') : 'Gemini API') : m('srvagents.auth.geminiMismatch'),
      matches ? null : m('srvagents.auth.geminiSetMethod')
    ), { authType: selected ?? null })
  ];
  checks.push(step(
    'login',
    m(mode === 'subscription' ? 'srvagents.auth.googleLogin' : 'srvagents.auth.apiKeyLabel'),
    mode === 'subscription' ? 'unknown' : env.GEMINI_API_KEY ? 'ready' : 'blocked',
    m(mode === 'subscription'
      ? 'srvagents.auth.googleUnchecked'
      : env.GEMINI_API_KEY
      ? 'srvagents.auth.apiKeyPresent'
      : 'srvagents.auth.apiKeyMissing'),
    mode === 'subscription' ? m('srvagents.auth.googleNext') : env.GEMINI_API_KEY ? null : m('srvagents.auth.apiKeyNext')
  ));
  if (folderTrust) {
    const trusted = await readSettings(process.env.GEMINI_CLI_TRUSTED_FOLDERS_PATH || path.join(os.homedir(), '.gemini', 'trustedFolders.json')) || {};
    const entries = Object.entries(trusted).filter(([folder, level]) => {
      const effective = level === 'TRUST_PARENT' ? path.dirname(folder) : folder;
      return session.cwd === effective || session.cwd.startsWith(`${effective}${path.sep}`);
    }).sort((a, b) => b[0].length - a[0].length);
    const ready = entries.length > 0 && ['TRUST_FOLDER', 'TRUST_PARENT'].includes(entries[0][1]);
    checks.push(step(
      'trust',
      m('srvagents.auth.trustLabel'),
      ready ? 'ready' : 'blocked',
      m(ready ? 'srvagents.auth.trusted' : 'srvagents.auth.untrusted'),
      ready ? null : m('srvagents.auth.trustNext')
    ));
  } else checks.push(step('trust', m('srvagents.auth.trustLabel'), 'ready', m('srvagents.auth.trustOff')));
  return { source: expected, checks };
}

// 검사 줄들의 설명과 다음 행동을 한 문장 묶음으로.
const sentences = steps => m('srvagents.join.space', ...steps.flatMap(s => [s.detailMsg || s.detail, s.actionMsg || s.action || '']));

export async function authCheck(session, runner = execute) {
  const readiness = await authReadiness(session, runner);
  const blockers = readiness.checks.filter(s => s.status === 'blocked');
  check(!blockers.length, sentences(blockers));
  const unconfirmed = readiness.checks.filter(s => s.status === 'unconfirmed');
  if (unconfirmed.length) throw Object.assign(failure(sentences(unconfirmed)), { transient: true });
  return { env: authEnvironment(session.authMode), source: readiness.source };
}
