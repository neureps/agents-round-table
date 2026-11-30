// 사용 가능한 에이전트 감지(모델 호출 0회): 공급자 CLI의 설치·실행 파일·버전·로그인(구독/API)·폴더 신뢰를 한 번에 알려 준다.
// 기존 준비 검사(CliAdapters.diagnose)를 그대로 쓰고, 그 결과를 화면용 한 줄 문구와 다음 행동으로 바꾼다. 결과는 30초 동안 캐시한다.
import { access, constants } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import path from 'node:path';
import { check } from '../core/util.js';
import { modelDefaults, purposeOf } from './models.js';
import { isSelectableProvider, providerOff, requireProviderOn } from './providers/commands.js';
import { m, render, setMsg } from '../../public/i18n/index.js';

export const DETECT_TTL_MS = 30000;
// 문장 옆의 키가 그 문장 그대로일 때만 키를 값으로 넘긴다(다른 문장에 끼워 넣을 때 화면 언어로 풀리게).
const known = (text, msg) => (msg && render(msg, 'ko') === text ? msg : text);

// 감지·안내에 쓰는 공급자 정보. 설치·로그인 명령과 문서 주소는 공급자 공식 안내를 따른다.
export const PROVIDERS = {
  codex: { label: 'Codex', command: 'codex', login: 'codex login', install: 'npm install -g @openai/codex', docs: 'https://github.com/openai/codex' },
  claude: {
    label: 'Claude Code', command: 'claude', login: 'claude auth login', install: 'npm install -g @anthropic-ai/claude-code',
    docs: 'https://code.claude.com/docs/en/setup'
  },
  antigravity: { label: 'Antigravity', command: 'agy', login: 'agy', install: String(m('srvagents.detect.antigravityInstall')), installMsg: m('srvagents.detect.antigravityInstall'), docs: 'https://antigravity.google/' },
  gemini: {
    label: 'Gemini CLI', command: 'gemini', login: 'gemini', install: 'npm install -g @google/gemini-cli',
    docs: 'https://geminicli.com/docs/get-started/installation/',
    // 공식 공지(2026-05-19 발표, 2026-06-18 적용): Google 계정 구독·무료 개인 경로의 Gemini CLI는 Antigravity CLI(agy)로 대체됐다. API 키 방식은 계속 지원한다.
    notice: String(m('srvagents.detect.geminiNotice')), noticeMsg: m('srvagents.detect.geminiNotice'),
    alternate: { command: 'agy', label: 'Antigravity CLI' }
  }
};
export const ROLES = ['actor', 'reviewer', 'coordinator'];
// 빠른 생성·빠른 시작이 만드는 에이전트의 허용 범위 기본값(사용자 결정): 실행은 프로젝트 폴더 안에서 파일을 고칠 수 있고(workspace-write),
// 리뷰는 읽기 전용이다. 총괄은 관리 CLI로 만들지 않으므로 해당 없지만 안전하게 읽기 전용으로 둔다. 기본값은 이 함수에서만 읽는다.
export const defaultAgentMode = role => (role === 'actor' ? 'workspace-write' : 'read-only');

// PATH에서 실행 파일을 찾는다(셸을 쓰지 않는다). 찾지 못하면 null.
export async function findExecutable(command, { env = process.env, platform = process.platform, test = file => access(file, constants.X_OK) } = {}) {
  const win = platform === 'win32', pathValue = env.PATH ?? env.Path ?? '';
  const extensions = win ? (env.PATHEXT || '.EXE;.CMD;.BAT').split(';').filter(Boolean) : [''];
  for (const folder of pathValue.split(win ? ';' : ':').filter(Boolean)) {
    for (const extension of extensions) {
      const file = path.join(folder, command + extension);
      try {
        await test(file);
        return file;
      } catch {}
    }
  }
  return null;
}

// 준비 검사 결과 하나를 화면용으로 바꾼다. 로그인 상태가 확인되지 않는 공급자(Gemini)는 그대로 "확인 전"이라고 쓴다.
export function describeAgent(provider, { diagnosis, executable, alternate = null }) {
  const info = PROVIDERS[provider], checks = diagnosis?.checks ?? [];
  const byId = id => checks.find(c => c.id === id), blocked = id => byId(id)?.status === 'blocked';
  const installed = byId('installed')?.status === 'ready';
  const row = {
    provider, label: info.label, command: info.command, path: installed ? executable : null, notice: info.notice ?? null,
    ...(info.noticeMsg ? { noticeMsg: info.noticeMsg } : {}),
    alternate: info.alternate && alternate ? { ...info.alternate, path: alternate, supported: false } : null,
    version: installed ? String(byId('installed').detail).split('\n')[0].slice(0, 80) : null,
    checks: checks.filter(c => c.id !== 'roundtrip').map(c => ({ id: c.id, label: c.label, ...(c.labelMsg ? { labelMsg: c.labelMsg } : {}), status: c.status }))
  };
  const out = (state, line, action) => setMsg({ ...row, state, usable: state === 'ready', line: null, action }, 'line', line);
  if (providerOff(provider)) return out('disabled', m('srvagents.detect.disabled'), null);
  const login = byId('login')?.status, geminiAuth = provider === 'gemini' && blocked('auth');
  if (!installed) return out('not-installed', m('srvagents.detect.notInstalled', info.login),
    { kind: 'install', command: info.install, ...(info.installMsg ? { commandMsg: info.installMsg } : {}), url: info.docs });
  if (blocked('cwd')) return out('folder-missing', m('srvagents.detect.folderMissing'), null);
  if (provider !== 'gemini' && blocked('login')) return out('login-needed', m('srvagents.detect.loginNeeded', info.login), { kind: 'login', command: info.login });
  if (provider !== 'gemini' && blocked('auth')) {
    return out('auth-mismatch', m('srvagents.detect.authMismatch', info.login),
      { kind: 'login', command: info.login });
  }
  // 개인 Google 계정 로그인(oauth-personal)은 2026-06-18부로 종료됐다. 상태를 경고로 바꾸고 사용 버튼을 두지 않는다.
  if (provider === 'gemini' && byId('auth')?.authType === 'oauth-personal') {
    return out('retired-login', m('srvagents.detect.retiredLogin'), { kind: 'login', command: info.login });
  }
  if (geminiAuth) return out('login-needed', m('srvagents.detect.loginUnselected'), { kind: 'login', command: info.login });
  if (blocked('trust')) return out('trust-needed', m('srvagents.detect.trustNeeded'), { kind: 'trust', command: info.login });
  if (checks.some(c => c.status === 'blocked')) {
    const reason = checks.find(c => c.status === 'blocked');
    return out('unverified', m('srvagents.detect.unverified', known(reason.detail, reason.detailMsg)), null);
  }
  const line = m(login === 'unknown' ? 'srvagents.detect.readyUnchecked' : 'srvagents.detect.ready');
  return out('ready', line, { kind: 'use' });
}

// 새 에이전트 이름: 공급자 + 폴더 이름, 같은 이름이 있으면 2, 3… 번호를 붙인다.
export function autoName(provider, folderName, existing) {
  const base = `${PROVIDERS[provider].label} · ${folderName || '폴더'}`.slice(0, 110), taken = new Set(existing);
  if (!taken.has(base)) return base;
  for (let n = 2; ; n++) if (!taken.has(`${base} ${n}`)) return `${base} ${n}`;
}

export const agentDetection = {
  // 목표와 에이전트 중 가장 최근에 만든 것의 작업 폴더. 아무것도 없으면 서버의 기본 폴더를 쓴다.
  recentFolder(fallback) {
    const rows = [...this.store.all('runs'), ...this.store.all('sessions')].filter(x => x.cwd);
    return rows.sort((a, b) => (b.createdAt || 0) - (a.createdAt || 0)).find(x => this.folderAllowed(x.cwd) && existsSync(x.cwd))?.cwd || fallback;      // 지워졌거나 작업 폴더로 못 쓰는 곳은 건너뛴다
  },
  // 같은 폴더의 감지가 진행 중이면 그 결과를 함께 기다린다(동시 요청이 CLI를 여러 번 부르지 않게).
  async detectAgents({ cwd, refresh = false } = {}) {
    check(typeof cwd === 'string' && cwd, m('srvagents.agent.checkFolder'));
    const cache = this.detectCache;
    if (!refresh && cache && cache.cwd === cwd && this.now() - cache.at < DETECT_TTL_MS) return cache.agents;
    if (this.detectFlights.has(cwd)) return this.detectFlights.get(cwd);
    const job = this.detectNow(cwd).finally(() => this.detectFlights.delete(cwd));
    this.detectFlights.set(cwd, job);
    return job;
  },
  async detectNow(cwd) {
    const found = await Promise.all(Object.keys(PROVIDERS).filter(isSelectableProvider).map(async provider => ({
      provider,
      executable: await findExecutable(PROVIDERS[provider].command),
      alternate: PROVIDERS[provider].alternate ? await findExecutable(PROVIDERS[provider].alternate.command) : null,
      diagnosis: await this.adapters.diagnose({ provider, cwd, authMode: 'subscription' })
    })));
    const agents = found.map(({ provider, ...rest }) => describeAgent(provider, rest));
    this.detectCache = { cwd, at: this.now(), agents };
    return agents;
  },
  // 감지된 사용 가능 에이전트 하나를 기본값으로 만든다: 폴더는 최근 폴더, 역할은 실행, 이름은 자동. 모델은 부르지 않는다.
  // 동시에 여러 번 불려도 이름이 겹치지 않게 한 번에 하나씩 만든다. 감지 결과는 캐시(30초)를 쓴다.
  quickAgent(input, fallbackCwd, chosenFolder = null) {
    const create = () => this.quickAgentNow(input, fallbackCwd, chosenFolder);
    const next = (this.quickAgentChain ?? Promise.resolve()).then(create, create);
    this.quickAgentChain = next.catch(() => {});
    return next;
  },
  async quickAgentNow(input, fallbackCwd, chosenFolder) {
    check(Object.hasOwn(PROVIDERS, input.provider) && isSelectableProvider(input.provider), m('srvagents.agent.chooseProvider'));
    requireProviderOn(input.provider);
    const role = input.role ?? 'actor';
    check(ROLES.includes(role), m('srvagents.agent.checkRole'));
    const cwd = chosenFolder || this.recentFolder(fallbackCwd);      // chosenFolder는 서버가 검증한 최근 폴더만 넘어온다(요청 본문에서는 받지 않는다)
    // 처음 설치하면 쓸 폴더가 서버를 켠 폴더(앱 저장소)뿐이다: 거절될 폴더로 만들지 않고 어디서 만들어지는지 알린다.
    check(chosenFolder || this.folderAllowed(cwd), m('srvagents.agent.firstProject'), 409);
    const found = (await this.detectAgents({ cwd })).find(agent => agent.provider === input.provider);
    check(found?.usable, found ? known(found.line, found.lineMsg) : m('srvagents.detect.notDetected'), 409);
    const folder = path.basename(cwd), names = this.store.all('sessions').map(s => s.name);
    const name = autoName(input.provider, folder, names);
    // 모델·추론 강도(WO-10): 입력이 있으면 그 값, 없으면 용도(총괄·리뷰·실행)별 기본값. 기본값이 없는 공급자는 공급자 기본(null).
    const defaults = modelDefaults(input.provider, purposeOf(role, { lead: input.lead === true }));
    const model = input.model === undefined ? defaults.model : input.model, effort = input.effort === undefined ? defaults.effort : input.effort;
    return this.createSession({ provider: input.provider, cwd, mode: defaultAgentMode(input.lead === true ? 'coordinator' : role), authMode: 'subscription', name, role, model, effort, language: input.language });
  }
};
