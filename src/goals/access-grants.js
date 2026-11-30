// WO-11: 프로젝트별 "접근 허용"(ssh 호스트·네트워크·추가 폴더). 사용자가 승인한 것만 데이터 폴더 projects/<id>/access-grants.json(0600)에 남고,
// 세션 실행 인자는 그 파일만 근거로 만든다. 파일이 없거나 읽을 수 없으면 접근 0(지금과 같다). 추출(제안)·승인·화면은 이후 단계다.
// 값(호스트 별칭·경로)은 이벤트·전달 기록에 남기지 않고 grant id만 남긴다.
import { inEnglish } from '../core/reply-language.js';
import { m } from '../../public/i18n/index.js';
import os from 'node:os';
import path from 'node:path';
import { lstat, mkdir, readFile } from 'node:fs/promises';
import { lstatSync } from 'node:fs';
import { readPrivateFile, readPrivateFileSync, writePrivateFile } from '../core/private-files.js';
import { Fault, check, id } from '../core/util.js';
import { MAX_EXTRA, extraPrefix, parseSafe, safeRules, safeView, SAFE_ITEMS } from './safe-commands.js';
import { isCodexProvider } from '../agents/providers/index.js';
import { actorFrom } from '../core/actor.js';

export const GRANT_FILE = 'access-grants.json';
export const GRANT_KINDS = Object.freeze(['ssh', 'network', 'folder', 'command']);      // command: 승인 카드의 '항상 허용'(그 프로젝트의 정확히 같은 명령 원문)
export const MAX_COMMAND_GRANTS = 30;
export const GRANT_STATUS = Object.freeze(['proposed', 'granted', 'denied', 'revoked']);
// goal-user: 사용자가 적은 목표 문장, goal-model: 에이전트(총괄)가 쓴 목표 문장(접수의 첫 목표 후보 등). 'goal'은 옛 기록이다.
const SOURCES = ['intake', 'goal', 'goal-user', 'goal-model', 'manual', 'approval', 'coupled:ssh'], DECIDERS = [null, 'local', 'public'];
export const MAX_GRANTS = 50;
// ssh 별칭: ~/.ssh/config의 Host 이름 형식. 공백·글롭·따옴표·앞의 '-'는 거부하므로 인자 문자열에 끼어들 수 없다.
const ALIAS = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
const num = value => value === null || (typeof value === 'number' && Number.isFinite(value));

// 값 검사. folder는 형식만 예약한다(추출·인자 생성은 후속): 절대 경로, '..'·NUL·줄바꿈 없음.
export function grantValue(kind, value) {
  check(GRANT_KINDS.includes(kind), m('srvgoals.grant.kind'));
  if (kind === 'ssh') {
    check(typeof value === 'string' && ALIAS.test(value), m('srvgoals.grant.sshAlias'));
    return value;      // 대소문자를 그대로 둔다: OpenSSH는 config의 Host를 대소문자를 구분해 대조하므로 소문자로 바꾸면 config 항목을 못 탈 수 있다
  }
  if (kind === 'network') {
    check(value === 'all', m('srvgoals.grant.networkAll'));
    return value;
  }
  if (kind === 'command') {
    check(typeof value === 'string' && value.length >= 1 && value.length <= 8000 && !value.includes('\0'), m('srvgoals.grant.command'));
    return value;      // 원문 그대로: 공백·대소문자를 바꾸지 않는다(정확히 같은 명령만 맞는다)
  }
  check(typeof value === 'string' && value.length <= 1000 && path.isAbsolute(value) && !/[\0\r\n]/.test(value)
    && !value.split(/[\\/]/).includes('..'), m('srvgoals.grant.folder'));
  return path.normalize(value);
}

export function parseGrants(data) {
  check(data && typeof data === 'object' && !Array.isArray(data) && data.version === 1 && Array.isArray(data.grants),
    m('srvgoals.grant.fileShape', GRANT_FILE));
  check(data.grants.length <= MAX_GRANTS, m('srvgoals.grant.fileMax', MAX_GRANTS));
  const ids = new Set();
  const grants = data.grants.map(g => {
    check(g && typeof g === 'object' && !Array.isArray(g), m('srvgoals.grant.entryShape'));
    check(typeof g.id === 'string' && /^[a-z0-9-]{1,40}$/.test(g.id) && !ids.has(g.id), m('srvgoals.grant.entryId'));
    ids.add(g.id);
    check(GRANT_STATUS.includes(g.status) && SOURCES.includes(g.source) && DECIDERS.includes(g.decidedBy ?? null), m('srvgoals.grant.entryState'));
    check([g.proposedAt, g.decidedAt ?? null, g.revokedAt ?? null].every(num) && (g.expiresAt ?? null) === null, m('srvgoals.grant.entryTime'));
    check(g.quote === undefined || g.quote === null || (typeof g.quote === 'string' && g.quote.length <= 500), m('srvgoals.grant.entryQuote'));
    check(g.kind !== 'command' || (typeof g.tool === 'string' && g.tool.length >= 1 && g.tool.length <= 80), m('srvgoals.grant.entryTool'));
    return { id: g.id, kind: g.kind, ...(g.kind === 'command' ? { tool: g.tool } : {}), value: grantValue(g.kind, g.value), status: g.status,
      source: g.source, quote: g.quote ?? null,
      proposedAt: g.proposedAt, decidedAt: g.decidedAt ?? null, decidedBy: g.decidedBy ?? null, revokedAt: g.revokedAt ?? null,
      ...(DECIDERS.includes(g.revokedBy) && g.status === 'revoked' ? { revokedBy: g.revokedBy } : {}),
      ...(g.kind === 'network' && typeof g.coupledTo === 'string' && /^[a-z0-9-]{1,40}$/.test(g.coupledTo) ? { coupledTo: g.coupledTo }
        : {}), expiresAt: null };
  });
  check(grants.filter(g => g.kind === 'network' && g.status === 'granted').length <= 1, m('srvgoals.grant.oneNetwork'));
  check(grants.filter(g => g.kind === 'command').length <= MAX_COMMAND_GRANTS, m('srvgoals.grant.commandMax', MAX_COMMAND_GRANTS));
  return { version: 1, grants, ...(data.safe === undefined ? {} : { safe: parseSafe(data.safe) }) };
}

// 허용된(granted) 항목에서 세션 실행 인자의 재료만 뽑는다. folder는 인자로 나가지 않는다(후속).
export function accessOf(grants) {
  const granted = (grants?.grants || []).filter(g => g.status === 'granted');
  const ssh = [...new Set(granted.filter(g => g.kind === 'ssh').map(g => g.value))];
  const network = granted.some(g => g.kind === 'network');
  const ids = granted.filter(g => g.kind === 'ssh' || g.kind === 'network').map(g => g.id);
  return ssh.length || network ? { ssh, network, ids } : null;
}

// ---- 추출(제안만): 본문에서 ssh 호스트·네트워크 단서를 찾는다. 승인은 사용자가 결정함에서 항목별로 한다. ------------------------------------------------------
// ~/.ssh/config의 Host 별칭은 본문에 나온 것을 가려내는 대조용으로만 쓴다(목록 자체는 어디에도 내지 않고 일치한 단어만 후보가 된다).
const SSH_CONFIG_MAX = 1024 * 1024;
export function sshAliasesOf(configText) {
  const aliases = new Set();
  for (const line of String(configText || '').split('\n')) {
    const match = line.match(/^\s*Host\s+(.+?)\s*$/i);
    if (!match) continue;
    for (const word of match[1].split(/\s+/)) if (!/[*?!]/.test(word) && ALIAS.test(word)) aliases.add(word);
  }
  return aliases;
}
const STOP = new Set(['into', 'to', 'in', 'on', 'from', 'with', 'and', 'the', 'via', 'a', 'an', 'at', 'for', 'then', 'is', 'as', 'by', 'or', 'it',
  'server', 'host',
  'machine', 'connect', 'access', 'using', 'command', 'commands', 'session', 'sessions', 'key', 'keys', 'config', 'tunnel', 'remote', 'shell']);
// 명시적인 표현만(URL·다운로드·패키지 설치 같은 단어는 소음이라 제외한다).
const NETWORK = new RegExp([
  '네트워크\\s*(?:접근|접속|연결)?\\s*(?:을|를)?\\s*(?:허용|열어|열고)', '인터넷(?:에|을)?\\s*(?:접속|연결|접근)',
  '외부\\s*(?:서버|사이트|망)(?:에|으로)?\\s*(?:접속|접근|연결)', 'network\\s+access', 'internet\\s+access', 'access\\s+the\\s+internet'
].join('|'), 'i');
const snippet = (text, start, end) => text.slice(Math.max(0, start - 24), Math.min(text.length, end + 24)).replace(/\s+/g, ' ').trim().slice(0, 200);
export function extractAccess(text, aliases = new Set()) {
  const source = String(text || ''), found = [], seen = new Set();
  const add = (kind, value, start, end) => {
    const key = `${kind}:${value.toLowerCase()}`;      // 같은 호스트를 다른 대소문자로 두 번 제안하지 않는다(저장은 원래 표기)
    if (seen.has(key)) return;
    seen.add(key);
    found.push({ kind, value, quote: snippet(source, start, end) });
  };
  const sshWords = [...source.matchAll(/\bssh\s+(?:-[A-Za-z]\s+\S+\s+)*([A-Za-z0-9][A-Za-z0-9._-]{0,63})(?![A-Za-z0-9._-])/g)];
  for (const match of sshWords) {
    const word = match[1];
    if (!STOP.has(word.toLowerCase()) && ALIAS.test(word)) add('ssh', word, match.index, match.index + match[0].length);
  }
  // config 별칭과의 대조는 `ssh <단어>`가 본문에 있을 때만 한다(단어만으로 별칭이 있는지 알아낼 수 없게).
  for (const alias of sshWords.length ? aliases : []) {
    const found1 = new RegExp(`(?<![A-Za-z0-9._-])${alias.replace(/[.]/g, '\\.')}(?![A-Za-z0-9_-])`).exec(source);      // config의 Host는 대소문자를 구분한다
    if (found1) add('ssh', alias, found1.index, found1.index + alias.length);
  }
  const net = NETWORK.exec(source);
  if (net) add('network', 'all', net.index, net.index + net[0].length);
  return found;
}

// 승인 도구 요청이 이 프로젝트에서 '항상 허용'된 정확히 같은 명령인지(도구 이름과 원문이 모두 같아야 한다).
export const commandAllowed = (grants, tool, text) => (grants?.grants || [])
  .some(g => g.kind === 'command' && g.status === 'granted' && g.tool === tool && g.value === text);

export const accessGrants = {
  grantsFile(projectId) {
    check(this.dataDir && typeof projectId === 'string' && /^[A-Za-z0-9-]{1,80}$/.test(projectId), m('srvgoals.common.noProjectFolder'));
    return path.join(this.dataDir, 'projects', projectId, GRANT_FILE);
  },
  // 파일이 없으면 빈 목록. 있는데 깨졌으면(형식·권한·링크) 던진다: 읽는 쪽이 접근 0으로 처리한다.
  async readAccessGrants(projectId) {
    let read;
    try {
      const dir = path.dirname(this.grantsFile(projectId));
      check(!(await lstat(dir).catch(() => null))?.isSymbolicLink(), m('srvgoals.common.projectLinkRead'), 409);
      read = await readPrivateFile(this.grantsFile(projectId));
    } catch (error) {
      if (error.code === 'ENOENT') return { version: 1, grants: [] };
      throw error;
    }
    let data;
    try {
      data = JSON.parse(read.text);
    } catch {
      check(false, m('srvgoals.grant.fileJson', GRANT_FILE));
    }
    return parseGrants(data);
  },
  async writeAccessGrants(projectId, data) {
    const parsed = parseGrants(data), file = this.grantsFile(projectId), dir = path.dirname(file);
    await mkdir(dir, { recursive: true, mode: 0o700 });
    check(!(await lstat(dir)).isSymbolicLink(), m('srvgoals.common.projectLinkWrite'), 409);
    await writePrivateFile(file, parsed, { indent: 2 });
    const project = this.store.get('projects', projectId);
    if (project) {
      const granted = parsed.grants.filter(g => g.status === 'granted').length, proposed = parsed.grants.filter(g => g.status === 'proposed').length;
      project.access = { file: GRANT_FILE, granted, proposed, total: parsed.grants.length };      // 이름과 개수만(값은 파일에만)
      this.store.transaction(()=>{
        const before=this.store.get('meta',`decision-access:${projectId}`)?.grants || [];
        const snapshot=parsed.grants.map(g=>({id:g.id,kind:g.kind,status:g.status,
          at:g.status==='revoked' ? (g.revokedAt || null) : (g.decidedAt || null),by:g.status==='revoked' ? (g.revokedBy || null) : (g.decidedBy || null)}));
        for(const g of snapshot)if(['granted','denied','revoked'].includes(g.status)
          && !before.some(x=>x.id===g.id && x.status===g.status && x.at===g.at))
          this.decisionRecord(projectId,'access',`${g.id}:${g.status}:${g.at || 0}`,{at:g.at || this.now(),role:g.by?'user':'unknown',channel:g.by || 'unknown',reference:g.id,action:g.status});
        this.store.put('meta',{id:`decision-access:${projectId}`,kind:'decision-access',projectId,grants:snapshot});
        this.store.put('projects', project);
      });
    }
    return parsed;
  },
  // 허용 파일 읽기-고치기-쓰기는 프로젝트마다 한 줄로 이어 겹치는 갱신이 서로를 덮지 않게 한다.
  async withGrantsLock(projectId, work) {
    const run = (this.grantLocks.get(projectId) || Promise.resolve()).catch(() => {}).then(work);
    this.grantLocks.set(projectId, run);
    try {
      return await run;
    } finally {
      if (this.grantLocks.get(projectId) === run) this.grantLocks.delete(projectId);
    }
  },
  // ~/.ssh/config의 별칭. 심볼릭 링크이거나 1MB를 넘는 파일은 읽지 않는다(Include로 이어진 다른 파일도 따라가지 않는다).
  async sshAliases() {
    try {
      const file = this.sshConfigFile ?? path.join(os.homedir(), '.ssh', 'config'), info = await lstat(file);
      if (!info.isFile() || info.size > SSH_CONFIG_MAX) return new Set();
      return sshAliasesOf(await readFile(file, 'utf8'));
    } catch {
      return new Set();
    }
  },
  // 본문에서 후보를 뽑아 proposed로 올린다(이미 있는 같은 종류·값은 상태와 관계없이 다시 제안하지 않는다: 거부도 남는다).
  // 프로젝트 만들기·목표 만들기를 막지 않도록 실패는 삼킨다. 값은 이벤트에 남기지 않는다.
  async proposeAccess(projectId, text, source) {      // source: intake / goal-user / goal-model
    if (!this.dataDir || !projectId) return [];
    try {
      const candidates = extractAccess(text, await this.sshAliases());
      if (!candidates.length) return [];
      return await this.withGrantsLock(projectId, async () => {
        const data = await this.readAccessGrants(projectId), now = this.now();
        const sameHost = (g, c) => g.kind === c.kind && g.value.toLowerCase() === c.value.toLowerCase();      // 다시 제안하지 않는 판정만 대소문자를 무시한다
        const fresh = candidates.filter(c => !data.grants.some(g => sameHost(g, c)))
          .slice(0, Math.max(0, MAX_GRANTS - data.grants.length));
        if (!fresh.length) return [];
        const added = fresh.map(c => ({ id: this.newGrantId(), kind: c.kind, value: c.value, status: 'proposed', source, quote: c.quote, proposedAt: now,
          decidedAt: null, decidedBy: null, revokedAt: null, expiresAt: null }));
        await this.writeAccessGrants(projectId, { ...data, grants: [...data.grants, ...added] });
        this.store.event('project.access_proposed', { projectId, count: added.length }, now);
        return added.map(g => g.id);
      });
    } catch {
      return [];
    }
  },
  // 결정함 항목: 제안된 항목마다 하나. 목록 계산이 동기라 제안이 있는 프로젝트의 작은 파일만 동기로 읽는다.
  // 이 프로젝트의 파일을 고치는 에이전트(총괄·실행)에 Codex가 있는가. Codex 에이전트는 ssh만 따로 열 수 없어(샌드박스 네트워크가 막히면 ssh도 Operation not permitted)
  // ssh 허용에는 네트워크 허용이 함께 필요하다. 리뷰는 읽기 전용이라 세지 않는다.
  projectUsesCodex(project) {
    const roles = project?.roles;      // 접수에서 정한 역할이 있으면 그 구성만 본다(접수 총괄은 그 구성의 총괄이다). 없는 옛 프로젝트만 접수 총괄을 본다.
    return roles ? [roles.lead, roles.worker].some(who => isCodexProvider(who)) : isCodexProvider(project?.intake?.lead);
  },
  // ssh 허용을 기록하는 같은 파일 수정 안에서 네트워크 허용을 함께 기록한다(출처 coupled:ssh, coupledTo = 그 ssh 항목 id). 이미 허용돼 있으면(직접 추가한 것 포함) 그대로 둔다.
  // 철회돼 있던 네트워크 항목은 덮지 않고 새 항목을 만든다(철회 기록을 이력으로 남긴다). 반환: 새로 허용했는가.
  coupleNetwork(data, now, by, sshId) {
    if (data.grants.some(g => g.kind === 'network' && g.status === 'granted')) return false;
    check(data.grants.length < MAX_GRANTS, m('srvgoals.grant.recordMax', MAX_GRANTS));
    data.grants.push({ id: this.newGrantId(), kind: 'network', value: 'all', status: 'granted', source: 'coupled:ssh', coupledTo: sshId, quote: null,
      proposedAt: now,
      decidedAt: now, decidedBy: by, revokedAt: null, expiresAt: null });
    return true;
  },
  accessItems() {
    const items = [];
    if (!this.dataDir) return items;
    for (const project of this.store.peekAll('projects')) {
      if (!(project.access?.proposed > 0)) continue;
      let data;
      try {
        data = parseGrants(JSON.parse(this.readGrantsSync(project.id)));
      } catch {
        continue;
      }
      for (const g of data.grants.filter(x => x.status === 'proposed' && (x.kind === 'ssh' || x.kind === 'network'))) {
        const fromModel = g.source === 'goal-model';
        const codex = g.kind === 'ssh' && this.projectUsesCodex(project);
        const what = g.kind === 'ssh' ? m('srvgoals.grant.sshWhat', g.value, codex ? 1 : 0) : m('srvgoals.grant.networkWhat');
        const target = g.kind === 'ssh' ? `ssh ${g.value}` : m('srvgoals.grant.network');
        const title = m('srvgoals.grant.cardTitle', project.name, target), who = m('srvgoals.grant.project'), summary = m('srvgoals.grant.cardSummary', project.name, target);
        const detail = m('srvgoals.grant.cardDetail', what, g.quote || '', fromModel ? 1 : 0), allow = m('srvgoals.grant.allow'), deny = m('srvgoals.grant.deny');
        items.push({ projectId: project.id, grantId: g.id, title: String(title), titleMsg: title, who: String(who), whoMsg: who,
          here: true, notify: true, info: false, id: `access:${project.id}:${g.id}`, kind: 'access',
          detail: String(detail), detailMsg: detail,
          summary: String(summary), summaryMsg: summary,
          options: [{ id: 'grant', label: String(allow), labelMsg: allow, text: 'none', confirm: true }, { id: 'deny', label: String(deny), labelMsg: deny, text: 'none' }] });
      }
    }
    return items;
  },
  // 승인·거부: 제안 상태에서만 바뀐다. 허용·거부 모두 파일에 남고, 공개 주소에서도 된다(누가 했는지 기록).
  async decideAccess(projectId, grantId, option, options = {}) {
    const actor = actorFrom(options);
    check(option === 'grant' || option === 'deny', m('srvgoals.grant.choice'));
    return this.withGrantsLock(projectId, async () => {
      const data = await this.readAccessGrants(projectId), g = data.grants.find(x => x.id === grantId);
      if (!g || g.status !== 'proposed') throw new Fault(m('srvgoals.common.alreadyHandled'), 409);
      Object.assign(g, { status: option === 'grant' ? 'granted' : 'denied', decidedAt: this.now(), decidedBy: actor.channel });
      const coupled = option === 'grant' && g.kind === 'ssh' && this.projectUsesCodex(this.store.get('projects', projectId))
        && this.coupleNetwork(data, this.now(), actor.channel, g.id);      // Codex가 있으면 ssh와 네트워크를 한 번의 승인으로 함께 기록한다
      await this.writeAccessGrants(projectId, data);
      this.store.event('project.access_decided', { projectId, grantId, status: g.status, ...(coupled ? { coupledNetwork: true } : {}) }, this.now());
      return { grantId, status: g.status };
    });
  },
  // 동기 읽기(결정함 목록·요청 본문용): 프로젝트 폴더가 링크면 거부한다.
  readGrantsSync(projectId) {
    const file = this.grantsFile(projectId);
    check(!lstatSync(path.dirname(file)).isSymbolicLink(), m('srvgoals.common.projectLinkRead'), 409);
    return readPrivateFileSync(file).text;
  },
  // 작업 요청 본문에 붙이는 한 줄(승인된 ssh 허용이 있을 때만): 허용 규칙이 맞는 형태를 알려 에이전트가 거부당하지 않게 한다. 동기로 읽고 실패하면 빈 문자열.
  accessNotice(run) {
    if (!this.dataDir || !run?.projectId) return '';
    try {
      const access = accessOf(parseGrants(JSON.parse(this.readGrantsSync(run.projectId))));
      if (access?.ssh.length && inEnglish(this.store.get('projects', run.projectId))) return '\nRemote access is allowed only in the form `ssh -- <alias> <command>`. The `--` before the alias is required, and no ssh option may follow it. Check the allowed aliases in this project\'s allowed access record.';
      return access?.ssh.length
        ? '\n원격 접속은 `ssh -- <별칭> <명령>` 형태만 허용됩니다. 별칭 앞의 `--`는 필수이고 그 뒤에 ssh 옵션을 둘 수 없습니다. 허용된 별칭은 이 프로젝트의 허용된 접근 기록에서 확인합니다.'
        : '';
    } catch {
      return '';
    }
  },
  // 화면용 목록: 값은 허용 파일에만 있으므로 여기서 읽어 준다(프로젝트 화면의 "허용된 접근" 카드).
  async listAccessGrants(projectId) {
    check(this.store.get('projects', projectId), m('srvgoals.common.noProject'), 404);
    if (!this.dataDir) return [];      // 데이터 폴더가 없는 실행(시험·fixture)은 허용 기록이 없다
    const { grants } = await this.readAccessGrants(projectId).catch(error => {
      throw error.status ? error : new Fault(m('srvgoals.grant.listFailed'), 409);
    });
    return grants.map(({ id: grantId, kind, tool, value, status, source, quote, proposedAt, decidedAt, decidedBy, revokedAt, revokedBy, coupledTo }) =>
      ({ id: grantId, kind, ...(tool ? { tool } : {}), value, status, source, quote, proposedAt, decidedAt, decidedBy, revokedAt,
        ...(revokedBy ? { revokedBy } : {}), ...(coupledTo ? { coupledTo } : {}) }));
  },
  // 철회: 허용된 항목만. 다음 전달부터 인자에서 빠진다(진행 중인 전달은 그대로 끝난다). 공개 주소에서도 된다.
  async revokeAccessGrant(projectId, grantId, options = {}) {
    const actor = actorFrom(options);
    check(this.store.get('projects', projectId), m('srvgoals.common.noProject'), 404);
    return this.withGrantsLock(projectId, async () => {
      const data = await this.readAccessGrants(projectId), g = data.grants.find(x => x.id === grantId);
      if (!g || g.status !== 'granted') throw new Fault(m('srvgoals.grant.notGranted'), 409);
      const by = actor.channel, now = this.now();
      Object.assign(g, { status: 'revoked', revokedAt: now, revokedBy: by });
      // ssh를 모두 철회하면 그 ssh 때문에 함께 열린 네트워크(출처 coupled:ssh)도 함께 철회한다. 직접 추가한 네트워크는 건드리지 않는다.
      const alsoRevoked = [];
      if (g.kind === 'ssh' && !data.grants.some(x => x.kind === 'ssh' && x.status === 'granted')) {
        for (const net of data.grants.filter(x => x.kind === 'network' && x.status === 'granted' && x.source === 'coupled:ssh')) {
          Object.assign(net, { status: 'revoked', revokedAt: now, revokedBy: by });
          alsoRevoked.push(net.id);
        }
      }
      await this.writeAccessGrants(projectId, data);
      this.store.event('project.access_revoked', { projectId, grantId, by, ...(alsoRevoked.length ? { coupledNetworkRevoked: true } : {}) }, now);
      return { grantId, status: 'revoked', ...(alsoRevoked.length ? { alsoRevoked } : {}) };
    });
  },
  // 수동 추가(이 기기 앞에서만): ssh 별칭 또는 네트워크 전체를 바로 허용으로 넣는다. 거부·철회로 남은 같은 항목은 다시 허용으로 바꾼다. folder는 아직 지원하지 않는다.
  async addAccessGrant(projectId, input = {}, options = {}) {      // 공개 주소에서도 된다(사용자 결정: grant 계열은 로그인한 본인에게 공개 허용)
    const actor = actorFrom(options);
    check(this.store.get('projects', projectId), m('srvgoals.common.noProject'), 404);
    check(input && typeof input === 'object' && ['ssh', 'network'].includes(input.kind), m('srvgoals.grant.addKind'));
    const value = grantValue(input.kind, input.kind === 'network' ? 'all' : input.value);
    return this.withGrantsLock(projectId, async () => {
      const data = await this.readAccessGrants(projectId), now = this.now();
      const same = data.grants.find(g => g.kind === input.kind && g.value.toLowerCase() === value.toLowerCase());
      if (same?.status === 'granted') throw new Fault(m('srvgoals.grant.already'), 409);
      let entry = same;
      if (same) Object.assign(same, { value, status: 'granted', source: 'manual', decidedAt: now, decidedBy: actor.channel, revokedAt: null });
      else {
        check(data.grants.length < MAX_GRANTS, m('srvgoals.grant.recordMax', MAX_GRANTS));
        entry = { id: this.newGrantId(), kind: input.kind, value, status: 'granted', source: 'manual', quote: null, proposedAt: now, decidedAt: now,
          decidedBy: actor.channel, revokedAt: null, expiresAt: null };
        data.grants.push(entry);
      }
      const coupled = entry.kind === 'ssh' && this.projectUsesCodex(this.store.get('projects', projectId))
        && this.coupleNetwork(data, now, actor.channel, entry.id);
      await this.writeAccessGrants(projectId, data);
      this.store.event('project.access_added', { projectId, grantId: entry.id, by: actor.channel,
        ...(coupled ? { coupledNetwork: true } : {}) }, now);
      return { grantId: entry.id, status: 'granted' };
    });
  },
  // 승인 카드의 '항상 허용': 그 프로젝트에서 정확히 같은 도구·명령 원문만 이후 묻지 않고 허용한다(공개 주소에서도 된다, 철회는 허용된 접근 카드에서).
  // 비밀이 가려진 명령은 원문을 파일에 남기지 않으려고 저장하지 않는다.
  // 저장만 한다(요청에는 답하지 않는다). 묶음 승인이 모든 저장을 마친 뒤 한꺼번에 답하려고 나눴다.
  async persistAlways(approvalId, options = {}) {
    const actor = actorFrom(options);
    const entry = this.approvals.peek(approvalId);
    if (!entry) throw new Fault(m('srvgoals.common.alreadyHandled'), 409);
    check(entry.kind === 'tool' && entry.always === true, m('srvgoals.grant.onceOnly'), 409);
    check(!entry.redacted, m('srvgoals.grant.secretCommand'), 409);
    const projectId = this.store.get('runs', entry.runId)?.projectId;
    check(projectId, m('srvgoals.grant.noProjectAlways'), 409);
    const grantId = await this.withGrantsLock(projectId, async () => {
      const data = await this.readAccessGrants(projectId), now = this.now();
      let same = data.grants.find(g => g.kind === 'command' && g.tool === entry.tool && g.value === entry.command);
      if (same?.status !== 'granted') {
        check(data.grants.length < MAX_GRANTS, m('srvgoals.grant.recordMax', MAX_GRANTS), 409);
        if (same) Object.assign(same, { status: 'granted', source: 'approval', decidedAt: now, decidedBy: actor.channel, revokedAt: null });
        else {
          same = { id: this.newGrantId(), kind: 'command', tool: entry.tool, value: entry.command, status: 'granted', source: 'approval', quote: null,
            proposedAt: now,            decidedAt: now, decidedBy: actor.channel, revokedAt: null, expiresAt: null };
          data.grants.push(same);
        }
        await this.writeAccessGrants(projectId, data);
        this.store.event('project.access_always', { projectId, grantId: same.id, by: actor.channel }, now);
      }
      return same.id;
    });
    return grantId;
  },
  async approveAlways(approvalId, services = {}) {
    const grantId = await this.persistAlways(approvalId, services);
    this.approvals.answer(approvalId, 'accept');
    return { accepted: true, always: true, grantId };
  },
  // WO-12d: 안전 명령 자동 허용 설정(프로젝트별). 보기는 로컬·공개 모두, 바꾸기도 로그인한 본인에게 공개 허용(grant 계열과 같은 규칙).
  async safeCommands(projectId) {
    check(this.store.get('projects', projectId), m('srvgoals.common.noProject'), 404);
    if (!this.dataDir) return safeView();
    return safeView((await this.readAccessGrants(projectId).catch(() => ({ safe: undefined }))).safe);
  },
  // input: { enabled } | { item: { id, on } } | { add: '명령 앞부분' } | { remove: 추가 항목 id }. 다음 전달부터 적용된다.
  async setSafeCommands(projectId, input = {}, options = {}) {
    const actor = actorFrom(options);
    check(this.store.get('projects', projectId), m('srvgoals.common.noProject'), 404);
    check(input && typeof input === 'object', m('srvgoals.common.checkFields'));
    return this.withGrantsLock(projectId, async () => {
      const data = await this.readAccessGrants(projectId), safe = parseSafe(data.safe), by = actor.channel, now = this.now();
      let what;
      if (typeof input.enabled === 'boolean') {
        safe.enabled = input.enabled;
        what = input.enabled ? 'on' : 'off';
      } else if (input.item && typeof input.item === 'object') {
        const target = SAFE_ITEMS.find(item => item.id === input.item.id);
        check(target && typeof input.item.on === 'boolean', m('srvgoals.grant.safeItem'));
        if (target.defaultOff) safe.on = input.item.on ? [...new Set([...safe.on, target.id])] : safe.on.filter(x => x !== target.id);
        else safe.off = input.item.on ? safe.off.filter(x => x !== target.id) : [...new Set([...safe.off, target.id])];
        what = 'item';
      } else if (typeof input.add === 'string') {
        const value = extraPrefix(input.add);
        check(safe.extra.length < MAX_EXTRA, m('srvgoals.grant.safeMax', MAX_EXTRA), 409);
        check(!safe.extra.some(entry => entry.value === value), m('srvgoals.grant.safeDuplicate'), 409);
        safe.extra.push({ id: this.newGrantId(), value, addedAt: now, addedBy: by });
        what = 'add';
      } else if (typeof input.remove === 'string') {
        check(safe.extra.some(entry => entry.id === input.remove), m('srvgoals.common.alreadyRemoved'), 409);
        safe.extra = safe.extra.filter(entry => entry.id !== input.remove);
        what = 'remove';
      } else check(false, m('srvgoals.grant.safeNothing'));
      await this.writeAccessGrants(projectId, { ...data, safe });
      this.store.event('project.safe_commands', { projectId, what, by }, now);      // 명령 값은 기록하지 않는다
      return safeView(safe);
    });
  },
  // 전달 한 건에 붙일 안전 명령 규칙: 쓰기 세션(읽기 전용 아님)이면서 프로젝트가 있고 askApprovals가 켜진 목표에만. 파일이 없으면 기본 세트, 읽을 수 없는 파일이면 없다.
  async safeFor(run, { readOnly = false } = {}) {
    // 프로젝트가 있고 실행 허가 묻기가 켜진 목표만: 그 밖(프로젝트 없는 목표, 묻기를 끈 목표)은 종전처럼 편집 외 Bash를 모두 거부한다.
    if (readOnly || !this.dataDir || !run?.projectId || run.askApprovals !== true) return null;
    try {
      return safeRules((await this.readAccessGrants(run.projectId)).safe, { dataDir: this.dataDir, home: os.homedir() });
    } catch {
      return null;
    }
  },
  newGrantId() { return id().replace(/[^a-z0-9-]/gi, '').toLowerCase().slice(0, 36); },
  // 전달 한 건의 접근 재료: 그 목표가 속한 프로젝트의 허용만(세션이 아니라 프로젝트 기준이라 역할을 바꿔도 따라간다).
  // 읽기 전용 전달·읽을 수 없는 파일은 null(접근 없음, 지금과 같다).
  async accessFor(run, { readOnly = false } = {}) {
    if (readOnly || !run?.projectId || !this.dataDir) return null;
    try {
      return accessOf(await this.readAccessGrants(run.projectId));
    } catch {
      return null;
    }
  }
};
