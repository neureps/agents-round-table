import fs from 'node:fs/promises';
import { watch } from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import net from 'node:net';
import { promisify } from 'node:util';
import { execFile } from 'node:child_process';
import { scrypt as scryptCallback, randomBytes, timingSafeEqual, createHash } from 'node:crypto';
import { check, hash, Fault, defaultDataDirectory, shellQuote, errorPart } from '../core/util.js';
import { m, t, isMsg } from '../../public/i18n/index.js';
export { shellQuote };
import { dataPaths } from '../core/paths.js';
import { AccessMode } from './access-state.js';
import { AccessKeys, parseAccessConfig } from './access-jwt.js';
import { readPrivateFile, writePrivateFile, checkPrivateDirectory } from '../core/private-files.js';

// 외부 접속(https://table.example.com 등)과 아이디·비밀번호 로그인.
// 관리 서버는 계속 127.0.0.1만 listen하고, 외부 연결은 사용자가 따로 설정한 Cloudflare Tunnel(cloudflared)이 맡는다.
// 이 모듈은 설정 파일 두 개(<dataDir>/auth/public.json, login.json)를 읽고, 로그인 검증과 시도 제한을 하며, 예시 파일을 만든다.
// 터널·DNS·launchd 설치는 하지 않고 기존 cloudflared 설정과 plist는 읽지도 않는다.
const scrypt = promisify(scryptCallback);
export const SCRYPT = { N: 32768, r: 8, p: 1 };
export const MIN_PASSWORD = 12;
const SCRYPT_MAXMEM = 128 * 1024 * 1024;
const WINDOW_MS = 15 * 60000, LOCK_MS = 15 * 60000, IP_LIMIT = 5, USER_LIMIT = 10, MAX_USERS = 20, VERIFY_ACTIVE = 2, VERIFY_QUEUE = 8;
const GUARD = 'login-guard', HISTORY = 'login-history', GENERATIONS = 'login-generations';
export const MAX_ORIGINS = 5;
// 공개 주소 하나를 검사한다: https만, 도메인 이름만(IP·localhost·포트·경로·쿼리·사용자 정보 불가). 오류 문구에는 입력값을 넣지 않는다.
export function parseOrigin(value) {
  const raw = typeof value === 'string' ? value.trim() : '';
  let url = null;
  try {
    url = new URL(raw);
  } catch { /* the check below reports it */ }
  check(
    url
      && /^https:\/\/[^/:@?#\s]+\/?$/i.test(raw)
      && url.protocol === 'https:'
      && !url.username
      && !url.password
      && !url.port
      && url.pathname === '/'
      && !url.search
      && !url.hash
      && /^[a-z0-9-]+(\.[a-z0-9-]+)+$/i.test(url.hostname)
      && !net.isIP(url.hostname)
      && url.hostname !== 'localhost',
    m('srvother.ext.origin')
  );
  return { origin: url.origin.toLowerCase(), host: url.host.toLowerCase() };
}
// cloudflared 예시 plist의 LaunchAgent 라벨. 운영 앱이 쓰는 기본 데이터 폴더에서는 운영 라벨(scripts/roundtable-up.sh의 기본값)을 그대로 쓰고,
// 다른 데이터 폴더(격리 점검·개발)에서는 폴더마다 다른 접미사를 붙여 운영 터널의 LaunchAgent를 덮어쓰지 않게 한다.
export const OPERATING_TUNNEL_LABEL = 'com.roundtable.cloudflared', OPERATING_TUNNEL_NAME = 'roundtable';
// 운영 폴더면 빈 문자열, 아니면 폴더마다 다른 8자리 접미사(라벨과 터널 이름이 같은 접미사를 쓴다).
const instanceSuffix = (dataDir, operatingDir) => {
  const dir = path.resolve(dataDir);
  return dir === path.resolve(operatingDir) ? '' : hash(dir).slice(0, 8);
};
export function tunnelLabel(dataDir, operatingDir = defaultDataDirectory()) {
  const suffix = instanceSuffix(dataDir, operatingDir);
  return suffix ? `${OPERATING_TUNNEL_LABEL}.${suffix}` : OPERATING_TUNNEL_LABEL;
}
// 준비 파일의 ingress가 가리킬 이 서버의 포트(CLI용). 격리 폴더에서 포트를 모르면 운영 4317을 가리키게 되므로 추측하지 않는다:
// 이 데이터 폴더에서 실행 중인 서버의 포트(connectionPort)가 있으면 그것이 먼저다
// (local.env에서 채워진 ROUNDTABLE_PORT보다 우선이고, 둘이 다르면 warn으로 알린다).
// 없으면 ROUNDTABLE_PORT를 정수로 명시한 값(운영 폴더가 아니면 4317은 거부),
// 아니면 운영 기본 폴더에 한해 4317, 그 밖에는 오류다.
// ROUNDTABLE_PORT=0은 "아무 포트"라는 뜻이라 명시한 포트가 아니다.
export function preparePort({ env = process.env, dataDir, connectionPort = null, operatingDir = defaultDataDirectory(), warn = () => {} } = {}) {
  const given = Number(env.ROUNDTABLE_PORT), operating = path.resolve(dataDir) === path.resolve(operatingDir);
  const validGiven = Number.isInteger(given) && given >= 1 && given <= 65535;
  if (Number.isInteger(connectionPort) && connectionPort >= 1 && connectionPort <= 65535) {
    if (validGiven && given !== connectionPort) {
      warn(t('srvother.ext.portDiffers', given, connectionPort));
    }
    return connectionPort;
  }
  if (validGiven) {
    if (!operating && given === 4317) {
      throw new Fault(m('srvother.ext.operatingPort'), 400);
    }
    return given;
  }
  if (operating) return 4317;
  throw new Fault(m('srvother.ext.noServer'), 400);
}
// cloudflared 터널 이름: 운영 폴더에서만 운영 터널 이름 `roundtable`이고 다른 폴더(격리 점검)는 `roundtable-<같은 8자리>`다.
// 그래야 격리 점검에서 복사한 `route dns`가 점검 호스트를 운영 터널에 붙이지 않는다.
export function tunnelName(dataDir, operatingDir = defaultDataDirectory()) {
  const suffix = instanceSuffix(dataDir, operatingDir);
  return suffix ? `${OPERATING_TUNNEL_NAME}-${suffix}` : OPERATING_TUNNEL_NAME;
}
const checkUsername = username =>
  check(typeof username === 'string' && username.length >= 1 && username.length <= 100 && !/[\u0000-\u001f\u007f]/.test(username), m('srvother.ext.username'));
const checkPassword = password =>
  check(typeof password === 'string' && password.length >= MIN_PASSWORD && password.length <= 200, m('srvother.ext.passwordRange', MIN_PASSWORD));

// ---- 비밀번호 해시: scrypt$N$r$p$salt$hash, salt 16바이트 이상, 상수 시간 비교 ---------------------------------
export async function hashPassword(password) {
  check(typeof password === 'string' && password.length >= 1 && password.length <= 200, m('srvother.ext.passwordLength'));
  const salt = randomBytes(16), derived = await scrypt(password, salt, 32, { ...SCRYPT, maxmem: SCRYPT_MAXMEM });
  return `scrypt$${SCRYPT.N}$${SCRYPT.r}$${SCRYPT.p}$${salt.toString('base64')}$${derived.toString('base64')}`;
}
export function parseHash(record) {
  const parts = typeof record === 'string' ? record.split('$') : [];
  if (parts.length !== 6 || parts[0] !== 'scrypt') return null;
  const [N, r, p] = parts.slice(1, 4).map(Number), salt = Buffer.from(parts[4], 'base64'), expected = Buffer.from(parts[5], 'base64');
  if (
    ![N, r, p].every(Number.isSafeInteger)
      || N < 16384
      || N > 131072
      || (N & (N - 1)) !== 0
      || r < 1
      || r > 16
      || p < 1
      || p > 4
      || 128 * N * r > SCRYPT_MAXMEM
      || salt.length < 16
      || expected.length < 16
      || expected.length > 128
  )
    return null;
  return { N, r, p, salt, expected };
}
export async function verifyPassword(password, record) {
  const parsed = parseHash(record);
  if (!parsed || typeof password !== 'string') return false;
  let derived;
  // 메모리 한도 오류도 로그인 실패로만 취급한다
  try {
    derived = await scrypt(password, parsed.salt, parsed.expected.length, { N: parsed.N, r: parsed.r, p: parsed.p, maxmem: SCRYPT_MAXMEM });
  } catch {
    return false;
  }
  return derived.length === parsed.expected.length && timingSafeEqual(derived, parsed.expected);
}

const prefixOf = ip => net.isIPv4(ip)
  ? `${ip.split('.').slice(0, 2).join('.')}.x.x`
  : net.isIPv6(ip)
  ? `${ip.split(':').slice(0, 2).join(':')}::/32`
  : '알 수 없음';
const plain = address => String(address || '').replace(/^::ffff:/, '');
export const isLoopback = address => ['127.0.0.1', '::1'].includes(plain(address));

export class ExternalAccess {
  constructor({ store, dataDir, now = Date.now, verify = verifyPassword, accessFetch = undefined,
  run = (cmd, args) => promisify(execFile)(cmd, args, { timeout: 3000, maxBuffer: 1 << 20 }) }) {
    this.verify = verify;
    this.active = 0;
    this.waiting = [];
    this.store = store;
    this.dataDir = dataDir;
    this.now = now;
    this.run = run;
    const files = dataPaths(dataDir);
    this.authDir = files.authDir;
    this.loginFile = files.login;
    this.publicFile = files.publicOrigin;
    this.public = { state: 'absent', reason: null };
    this.cred = { state: 'absent', reason: null, users: new Map(), converted: 0, plaintext: false };
    this.seen = { public: null, login: null };
    this.dummy = null;
    this.watcher = null;
    this.watchedIno = null;      // 감시 중인 auth 폴더의 inode
    this.loading = Promise.resolve();
    this.writing = Promise.resolve();
    this.accessFetch = accessFetch;
    this.access = new AccessMode({ owner: this, file: files.access, authDir: files.authDir, fetch: accessFetch });
    this.onRevokeMode = null;      // (mode: 'password'|'access') => 그 모드로 만든 공개 세션을 모두 끊는다(서버가 연결한다)
    this.onRevoke = null;      // (username) => 그 사용자의 공개 접속 브라우저 세션을 끊는다(서버가 연결한다)
  }
  async init() {
    this.dummy = await hashPassword(randomBytes(12).toString('base64'));       // equalizes the timing of unknown usernames
    await this.refresh();
    return this;
  }
  // auth 폴더가 서버가 뜬 뒤에 생길 수 있으므로(화면에서 처음 켜는 경우) 감시가 없으면 refresh마다 다시 건다.
  // 감시에만 기대지 않는다: 공개 세션 요청은 매번 refresh()로 파일 서명을 싸게 비교한다(server.js).
  // 감시 대상 폴더가 지워졌다 다시 만들어졌다면(inode가 다르거나 폴더가 없다) 옛 감시는 오류 없이 남을 수 있으므로 닫고 다시 건다.
  async watchAuth() {
    const found = await fs.stat(this.authDir).catch(() => null);
    if (this.watcher && (!found || found.ino !== this.watchedIno)) {
      this.watcher.close();
      this.watcher = null;
    }
    if (this.watcher || !found) return;
    try {
      const watcher = watch(this.authDir, { persistent: false }, () => { this.refresh().catch(() => {}); });
      watcher.on('error', () => {
        if (this.watcher === watcher) this.watcher = null;      // 폴더가 지워졌다면 다음 refresh에서 다시 건다
        watcher.close();
      });
      this.watcher = watcher;
      this.watchedIno = found.ino;
    } catch { /* the directory does not exist yet; refresh() tries again */ }
  }
  close() {
    this.watcher?.close();
    this.watcher = null;
  }
  serial(fn) {
    const next = this.loading.then(fn);
    this.loading = next.catch(() => {});
    return next;
  }
  // 파일이 바뀌었는지(소유 inode·mtime·크기)만 싸게 확인하고, 바뀌었을 때만 다시 읽고 변환한다.
  refresh() {
    return this.serial(async () => {
      await this.watchAuth();
      await this.loadPublic();
      await this.loadLogin();
      await this.access.load();
    });
  }
  async signature(file) {
    try {
      const s = await fs.lstat(file);
      return `${s.ino}:${s.mtimeMs}:${s.size}:${s.mode}`;
    } catch (error) {
      if (error.code === 'ENOENT') return 'absent';
      return `error:${error.code}`;
    }
  }

  async loadPublic() {
    const sig = await this.signature(this.publicFile);
    if (sig === this.seen.public) return;
    this.seen.public = sig;
    this.public = { state: 'absent', reason: null };
    if (sig === 'absent') return;
    try {
      await checkPrivateDirectory(this.authDir);
      const { text } = await readPrivateFile(this.publicFile);
      let config;
      try {
        config = JSON.parse(text);
      } catch {
        throw new Fault(m('srvother.ext.publicJson'));
      }
      check(
        config
          && typeof config === 'object'
          && !Array.isArray(config)
          && Object.keys(config).every(k => ['publicOrigin', 'publicOrigins', 'sessionDays', 'enabled'].includes(k)),
        m('srvother.ext.publicEntries')
      );
      const listed = config.publicOrigins === undefined ? [config.publicOrigin] : config.publicOrigins;
      check(Array.isArray(listed) && listed.length >= 1 && listed.length <= MAX_ORIGINS, m('srvother.ext.originCount', MAX_ORIGINS));
      const parsed = listed.map(parseOrigin);
      check(new Set(parsed.map(o => o.host)).size === parsed.length, m('srvother.ext.originDuplicate'));
      if (config.publicOrigins !== undefined && config.publicOrigin !== undefined)
        check(parseOrigin(config.publicOrigin).origin === parsed[0].origin, m('srvother.ext.originFirst'));
      check(config.enabled === undefined || typeof config.enabled === 'boolean', m('srvother.common.enabledBool'));
      const days = config.sessionDays === undefined ? 30 : config.sessionDays;
      check(Number.isInteger(days) && days >= 1 && days <= 365, m('srvother.ext.sessionDays'));
      this.public = {
        state: config.enabled === false ? 'disabled' : 'ready', reason: null, origin: parsed[0].origin, host: parsed[0].host,
        origins: parsed.map(o => o.origin), hosts: parsed.map(o => o.host), sessionDays: days
      };
    } catch (error) {
      const part = errorPart(error, 200);
      this.public = { state: 'error', reason: String(error.message).slice(0, 200), ...(isMsg(part) ? { reasonMsg: part } : {}) };
    }
  }

  // 평문 `password`가 있으면 즉시 scrypt 해시로 바꿔 `passwordHash`만 남기고 0600으로 원자적으로 다시 쓴다.
  // 어떤 이유로든 검사·변환이 실패하면 로그인만 끈다(서버는 뜬다). 평문은 로그·오류 메시지에 쓰지 않는다.
  async loadLogin() {
    const sig = await this.signature(this.loginFile);
    if (sig === this.seen.login) return;
    this.seen.login = sig;
    this.cred = { state: 'absent', reason: null, users: new Map(), converted: 0, plaintext: false };
    if (sig === 'absent') {
      this.recordUsers([], 0);      // 파일이 없어졌다 = 알던 사용자가 모두 사라졌다
      return;
    }
    let plaintext = false, read = false;
    try {
      await checkPrivateDirectory(this.authDir);
      const { text } = await readPrivateFile(this.loginFile);
      read = true;
      let data;
      try {
        data = JSON.parse(text);
      } catch {
        plaintext = /"password"\s*:/.test(text);
        throw new Fault(m('srvother.ext.loginJson'));
      }
      plaintext = Array.isArray(data?.users) && data.users.some(u => typeof u?.password === 'string');
      check(
        data
          && typeof data === 'object'
          && !Array.isArray(data)
          && data.version === 1
          && Array.isArray(data.users)
          && data.users.length >= 1
          && data.users.length <= MAX_USERS,
        m('srvother.ext.loginShapeUsers')
      );
      const seen = new Set(), problems = [];
      data.users.forEach((u, index) => {
        const name = u && typeof u.username === 'string' ? u.username : '';
        if (!name || name.length > 100 || /[\u0000-\u001f\u007f]/.test(name)) {
          problems.push(m('srvother.ext.userName', index + 1));
          return;
        }
        if (seen.has(name.toLowerCase())) problems.push(m('srvother.ext.userDuplicate', index + 1));
        seen.add(name.toLowerCase());
        if (typeof u.password === 'string') {
          if (u.password.length < MIN_PASSWORD) problems.push(m('srvother.ext.userPasswordShort', index + 1, MIN_PASSWORD));
          else if (u.password.length > 200) problems.push(m('srvother.ext.userPasswordLong', index + 1));
        }
        else if (!parseHash(u.passwordHash)) problems.push(m('srvother.ext.userNoHash', index + 1));
      });
      check(!problems.length, m('srvother.common.join', ...problems));
      let converted = 0;
      const users = [];
      for (const u of data.users) {
        if (typeof u.password === 'string') {
          users.push({ username: u.username, passwordHash: await hashPassword(u.password), createdAt: u.createdAt || this.now() });
          converted++;
        }
        else users.push({ username: u.username, passwordHash: u.passwordHash, createdAt: u.createdAt || this.now() });
      }
      if (converted) {
        await writePrivateFile(this.loginFile, { version: 1, users }, { indent: 2 });
        plaintext = false;
        this.seen.login = await this.signature(this.loginFile);
      }
      this.cred = { state: 'ready', reason: null, users: new Map(users.map(u => [u.username.toLowerCase(), u])), converted, plaintext: false };
      this.recordUsers(users, converted);
    } catch (error) {
      const part = error.code === 'ENOENT' ? m('srvother.ext.credentialMissing') : errorPart(error, 300);
      const reason = String(part).slice(0, 300);
      let note = '';
      if (plaintext) note = m('srvother.ext.plaintextRemains');
      else if (!read && error.code !== 'ENOENT') note = m('srvother.ext.plaintextUnknown');
      const reasonMsg = note ? m('srvother.common.concat', part, note) : isMsg(part) ? part : null;
      this.cred = { state: 'error', reason: `${reason}${note}`, ...(reasonMsg ? { reasonMsg } : {}), users: new Map(), converted: 0, plaintext };
    }
  }

  enabled() { return this.public.state === 'ready'; }
  loginReady() { return this.enabled() && this.cred.state === 'ready' && this.cred.users.size > 0; }
  get publicOrigin() { return this.public.origin || null; }
  get sessionSeconds() { return (this.public.sessionDays || 30) * 86400; }
  isPublicHost(host) { return this.enabled() && typeof host === 'string' && this.public.hosts.includes(host.toLowerCase()); }
  // 요청 Host에 해당하는 공개 주소(목록에 있을 때만, 입력을 그대로 반환하지 않는다)
  originOf(host) { return this.isPublicHost(host) ? this.public.origins[this.public.hosts.indexOf(host.toLowerCase())] : null; }
  // 사용자마다 세대 번호를 저장해 두고(재시작해도 유지) 공개 세션에도 적는다. 비밀번호 변경·삭제 때 올리므로 옛 세대의 세션은 요청 때 지워진다.
  generationOf(username) { return this.store.get('meta', GENERATIONS)?.users?.[String(username).toLowerCase()] || 0; }
  // 자격 파일이 바뀌는 모든 길(화면·CLI·수동 편집·서버가 꺼진 동안의 변경)은 loadLogin을 지나므로 여기서 한 번만 회수한다:
  // 사용자별 비밀번호 해시 지문을 영속해 두고, 지문이 바뀌었거나 사라진 사용자는 세대를 올리고(영속) 열린 세션을 끊는다.
  // 지문 기록이 아직 없으면(처음 실행·업그레이드) 기록만 하고 회수하지 않는다.
  // 기록에 실패하면(저장소 오류) 로그인 상태를 오류로 두고 서명을 비워 다음 refresh에서 다시 시도한다(공개 세션은 그동안 닫혀 있다).
  recordUsers(users, converted) {
    try {
      this.reconcileUsers(users);
    } catch {
      this.seen.login = null;
      this.cred = { state: 'error', reason: m('srvother.ext.credentialRecordFailed'), users: new Map(), converted, plaintext: false };
    }
  }
  reconcileUsers(users) {
    const saved = this.store.get('meta', GENERATIONS) || { id: GENERATIONS, users: {} };
    const known = saved.hashes, next = {}, changed = [];
    for (const u of users) next[u.username.toLowerCase()] = this.fingerprintOf(u.passwordHash);
    if (known) {
      for (const [key, fingerprint] of Object.entries(next)) if (key in known && known[key] !== fingerprint) changed.push(key);
      for (const key of Object.keys(known)) if (!(key in next)) changed.push(key);
    }
    if (!known || changed.length || Object.keys(next).length !== Object.keys(known).length) {
      saved.hashes = next;
      saved.users = saved.users || {};
      for (const key of changed) saved.users[key] = (saved.users[key] || 0) + 1;
      this.store.put('meta', saved);
    }
    for (const key of changed) this.onRevoke?.(key);
  }
  bumpGeneration(username) {
    const saved = this.store.get('meta', GENERATIONS) || { id: GENERATIONS, users: {} }, key = String(username).toLowerCase();
    saved.users[key] = (saved.users[key] || 0) + 1;
    this.store.put('meta', saved);
  }
  // 공개 접속을 아예 닫아야 하는가: Access 설정 파일이 있는데 깨졌다(fail-closed).
  publicClosed() { return this.access.closed(); }
  // 공개 비밀번호 로그인과 Access 로그인은 한 번에 하나만 열린다. Access가 켜져 있으면 비밀번호 로그인은 없다.
  accessEnabled() { return this.access.enabled(); }
  verifyAccess(token) { return this.access.verify(token); }
  // 세션을 실제로 발급한 뒤에만 부른다. 토큰 출처(header·cookie)만 남기고 토큰·이메일은 기록하지 않는다.
  recordAccessLogin(source) { this.store.event('external.access_login', { source }, this.now()); }
  // 모든 사용자의 세대를 복사해 돌려준다(검증 전에 잡아 두고 검증 뒤의 세대와 비교한다).
  generationsSnapshot() { return { ...(this.store.get('meta', GENERATIONS)?.users || {}) }; }
  accessState() {
    if (this.public.state === 'absent' || this.public.state === 'error') return this.public.state;
    if (this.public.state === 'disabled') return 'off';
    return this.loginReady() ? 'on' : 'no-login';
  }

  // ---- 로그인 시도 제한(IP 5회, 아이디 10회 / 15분, 재시작 후에도 유지) ------------------------------------
  guard() {
    const saved = this.store.get('meta', GUARD) || { id: GUARD, ips: {}, users: {} }, now = this.now();
    for (const group of [saved.ips, saved.users]) for (const [key, entry] of Object.entries(group)) {
      entry.fails = (entry.fails || []).filter(t => now - t < WINDOW_MS);
      if (!entry.fails.length && !(entry.lockedUntil > now)) delete group[key];
    }
    return saved;
  }
  recent() { return (this.store.get('meta', HISTORY)?.entries || []).slice(-20).reverse(); }
  remember(entry) {
    const old = this.store.get('meta', HISTORY)?.entries || [];
    this.store.put('meta', { id: HISTORY, entries: [...old, { at: this.now(), ...entry }].slice(-50) });
  }
  async login({ username, password, ip, publicRequest, local }) {
    await this.refresh();
    check(this.enabled(), m('srvother.ext.off'), 404);
    check(this.loginReady(), m('srvother.ext.loginUnavailable'), 503);
    check(
      typeof username === 'string'
        && typeof password === 'string'
        && username.length >= 1
        && username.length <= 100
        && password.length >= 1
        && password.length <= 200,
      m('srvother.ext.credentialsRequired')
    );
    const now = this.now(), ipKey = hash(ip), userKey = hash(username.toLowerCase()), prefix = prefixOf(ip);
    const guard = this.guard(), locked = !local && ((guard.ips[ipKey]?.lockedUntil > now) || (guard.users[userKey]?.lockedUntil > now));
    if (locked) {
      this.remember({ ok: false, ip: prefix, public: publicRequest, reason: 'locked' });
      throw new Fault(m('srvother.ext.locked'), 429);
    }
    // 실패 횟수는 검증을 시작하기 전에 먼저 올리고 성공하면 지운다. 동시에 몰려도 같은 주소는 한도에서 바로 잠긴다.
    let lockedNow = false;
    if (!local) {
      for (const [group, key, limit] of [[guard.ips, ipKey, IP_LIMIT], [guard.users, userKey, USER_LIMIT]]) {
        const entry = (group[key] ||= { fails: [] });
        entry.fails.push(now);
        if (entry.fails.length >= limit) {
          entry.lockedUntil = now + LOCK_MS;
          lockedNow = true;
        }
      }
      guard.id = GUARD;
      this.store.put('meta', guard);
    }
    try {
      await this.acquire();
    }
    // 대기열이 가득 찬 요청은 시도로 세지 않는다
    catch (error) {
      if (!local) this.undo(ipKey, userKey, now);
      throw error;
    }
    let ok = false, user = null, generation = 0;
    try {
      user = this.cred.users.get(username.toLowerCase()) || null;
      generation = user ? this.generationOf(user.username) : 0;
      ok = await this.verify(password, user ? user.passwordHash : this.dummy) && Boolean(user);
      // 검증을 기다리는 동안 비밀번호가 바뀌었거나 사용자가 지워졌다면 성공으로 보지 않는다(일반 실패와 같은 응답).
      if (ok) ok = this.cred.users.get(username.toLowerCase())?.passwordHash === user.passwordHash;
    } finally {
      this.release();
    }
    if (ok) {
      if (!local) {
        const current = this.guard();
        delete current.ips[ipKey];
        delete current.users[userKey];
        current.id = GUARD;
        this.store.put('meta', current);
      }
      this.remember({ ok: true, ip: prefix, public: publicRequest });
      this.store.event('login.succeeded', { ip: prefix, public: publicRequest }, now);
      return { username: user.username, generation };
    }
    this.remember({ ok: false, ip: prefix, public: publicRequest });
    this.store.event(lockedNow ? 'login.locked' : 'login.failed', { ip: prefix, public: publicRequest }, now);   // never the username or the password
    throw new Fault(m('srvother.ext.badLogin'), 401);
  }
  // scrypt는 메모리를 많이 써서 동시에 2개까지만 검증하고, 8개까지 기다리게 하며, 넘치면 바로 429로 거절한다.
  async acquire() {
    if (this.active < VERIFY_ACTIVE) {
      this.active++;
      return;
    }
    if (this.waiting.length >= VERIFY_QUEUE) throw new Fault(m('srvother.ext.loginBusy'), 429);
    await new Promise(resolve => this.waiting.push(resolve));
  }
  release() {
    const next = this.waiting.shift();
    if (next) next();
    else this.active--;
  }
  undo(ipKey, userKey, at) {
    const guard = this.guard();
    for (const [group, key] of [[guard.ips, ipKey], [guard.users, userKey]]) {
      const entry = group[key];
      if (!entry) continue;
      const k = entry.fails.lastIndexOf(at);
      if (k >= 0) entry.fails.splice(k, 1);
      if (entry.lockedUntil && entry.fails.length < (group === guard.ips ? IP_LIMIT : USER_LIMIT)) delete entry.lockedUntil;
      if (!entry.fails.length && !entry.lockedUntil) delete group[key];
    }
    guard.id = GUARD;
    this.store.put('meta', guard);
  }
  unlock() {
    this.store.put('meta', { id: GUARD, ips: {}, users: {} });
    this.store.event('login.unlocked', {}, this.now());
  }

  // ---- 진단(설정 화면의 "외부 접속" 카드). 비밀값과 평문은 나오지 않는다. ---------------------------------
  async status({ local = false, probe = true } = {}) {
    await this.refresh();
    const guard = this.guard(), now = this.now();
    return {
      state: this.accessState(), off: this.public.state === 'disabled', origins: this.public.origins || [],
      ...(this.public.state === 'error' && this.public.reasonMsg ? { configErrorMsg: this.public.reasonMsg } : {}),
      enabled: this.enabled(), configError: this.public.state === 'error'
        ? this.public.reason
        : null, publicOrigin: this.publicOrigin, sessionDays: this.public.sessionDays
        || null,
      publicFile: local ? this.publicFile : null, loginFile: local ? this.loginFile : null,
      login: {
        state: this.cred.state,
        ready: this.loginReady(),
        users: this.cred.users.size,
        names: local ? [...this.cred.users.values()].map(u => u.username) : [],
        hashed: this.cred.state === 'ready',
        convertedNow: this.cred.converted,
        plaintextRemains: this.cred.plaintext,
        reason: this.cred.state === 'error' ? this.cred.reason : null,
        ...(this.cred.state === 'error' && this.cred.reasonMsg ? { reasonMsg: this.cred.reasonMsg } : {})
      },
      locks: {
        ips: Object.values(guard.ips).filter(e => e.lockedUntil > now).length,
        users: Object.values(guard.users).filter(e => e.lockedUntil > now).length
      },
      access: this.access.status({ local }),
      recent: this.recent(), cloudflared: probe ? await this.cloudflared() : null
    };
  }
  // 프로세스 목록에서 roundtable.yml을 인자로 가진 cloudflared가 있는지만 본다(읽기 전용, 다른 터널은 이름도 보지 않는다).
  async cloudflared() {
    try {
      const { stdout } = await this.run('ps', ['-axo', 'command=']);
      const lines = String(stdout).split('\n').filter(line => /(^|[\s/])cloudflared(\s|$)/.test(line));
      return { checked: true, roundtableTunnel: lines.some(line => /(^|[\s/=])roundtable\.yml(\s|$)/.test(line)) };
    } catch {
      return { checked: false, roundtableTunnel: false };
    }
  }

  // ---- 화면에서 쓰는 설정(WO-6a). 호출하는 쪽(routes/external.js)이 로컬 관리자 요청만 통과시킨다. ----------------------
  // 쓰기는 한 줄로 세워(읽기 갱신과 별개) 동시에 두 번 써도 서로의 결과를 덮지 않게 한다. 파일은 0600 원자적 교체로 쓴다.
  mutate(fn) {
    const next = this.writing.then(fn);
    this.writing = next.catch(() => {});
    return next;
  }
  async savePublic({ publicOrigins, sessionDays, enabled }) {
    check(Array.isArray(publicOrigins) && publicOrigins.length >= 1 && publicOrigins.length <= MAX_ORIGINS, m('srvother.ext.originCount', MAX_ORIGINS));
    const parsed = publicOrigins.map(parseOrigin);
    check(new Set(parsed.map(o => o.host)).size === parsed.length, m('srvother.ext.originDuplicate'));
    const days = sessionDays === undefined ? (this.public.sessionDays || 30) : sessionDays;
    check(Number.isInteger(days) && days >= 1 && days <= 365, m('srvother.ext.sessionDays'));
    check(enabled === undefined || typeof enabled === 'boolean', m('srvother.common.enabledBool'));
    const on = enabled === undefined ? this.public.state !== 'disabled' : enabled;
    await this.mutate(async () => {
      await fs.mkdir(this.authDir, { recursive: true, mode: 0o700 });
      await checkPrivateDirectory(this.authDir);
      const origins = parsed.map(o => o.origin);
      // publicOrigin은 첫 주소로 함께 남겨 이전 버전과 호환한다. 켜져 있으면 enabled는 쓰지 않는다.
      const value = { publicOrigin: origins[0], publicOrigins: origins, sessionDays: days, ...(on ? {} : { enabled: false }) };
      await writePrivateFile(this.publicFile, value, { indent: 2 });
    });
    await this.refresh();
    this.store.event('external.public_changed', { origins: parsed.length, sessionDays: days, enabled: on }, this.now());
    return this.status({ local: true, probe: false });
  }
  async addUser(username, password) {
    checkUsername(username);
    checkPassword(password);
    const hashed = await hashPassword(password);
    await this.mutate(async () => {
      const users = await readUsers(this.loginFile);
      check(!users.some(u => u.username.toLowerCase() === username.toLowerCase()), m('srvother.ext.userExists'), 409);
      check(users.length < MAX_USERS, m('srvother.ext.userLimit', MAX_USERS), 409);
      await this.writeUsers([...users, { username, passwordHash: hashed, createdAt: this.now() }]);
    });
    await this.refresh();
    this.store.event('external.user_added', { users: this.cred.users.size }, this.now());
    return { users: this.cred.users.size };
  }
  // 비밀번호를 바꾸면 그 사용자의 공개 접속 세션을 모두 끊는다(지금 바꾸는 로컬 세션은 영향이 없다).
  async changePassword(username, password) {
    checkPassword(password);
    const hashed = await hashPassword(password);
    let name = null;
    await this.mutate(async () => {
      const users = await readUsers(this.loginFile), found = users.find(u => u.username.toLowerCase() === String(username).toLowerCase());
      check(found, m('srvother.ext.noUser'), 404);
      name = found.username;
      await this.writeUsers(users.map(u => u === found ? { ...u, passwordHash: hashed } : u));
    });
    await this.revokeAfterWrite(name, hashed);      // 해시가 바뀐 것을 loadLogin이 알아채고 세대를 올리고 세션을 끊는다
    this.store.event('external.password_changed', { users: this.cred.users.size }, this.now());
    return { users: this.cred.users.size };
  }
  // 마지막 사용자를 지우면 외부 로그인이 꺼진다. 확인(confirm: true)을 받아야 지운다.
  async deleteUser(username, { confirm = false } = {}) {
    let name = null;
    await this.mutate(async () => {
      const users = await readUsers(this.loginFile), found = users.find(u => u.username.toLowerCase() === String(username).toLowerCase());
      check(found, m('srvother.ext.noUser'), 404);
      if (users.length === 1 && confirm !== true)
        throw new Fault(m('srvother.ext.lastUser'), 409, { confirm: 'last-user' });
      name = found.username;
      await this.writeUsers(users.filter(u => u !== found));
    });
    await this.revokeAfterWrite(name, null);      // 사라진 사용자를 loadLogin이 알아채고 세대를 올리고 세션을 끊는다
    this.store.event('external.user_removed', { users: this.cred.users.size }, this.now());
    return { users: this.cred.users.size };
  }
  // 파일을 쓴 뒤 reload(감시 콜백이 먼저 돌았든 이 호출이 돌든)가 이 변화를 이미 기록했는지를 "세대가 올랐는가"가 아니라
  // "저장된 지문이 새 해시의 지문(삭제면 없음)과 같아졌는가"로 판단한다. 기록되지 않았다면(reload 실패·기록 실패) 여기서 한 번만 올리고 끊는다.
  async revokeAfterWrite(name, expectedHash) {
    await this.refresh().catch(() => {});
    const key = String(name).toLowerCase(), want = expectedHash === null ? undefined : this.fingerprintOf(expectedHash);
    const saved = this.store.get('meta', GENERATIONS);
    if (saved?.hashes && saved.hashes[key] === want) return;
    const doc = saved || { id: GENERATIONS, users: {} };
    doc.users = doc.users || {};
    doc.users[key] = (doc.users[key] || 0) + 1;
    doc.hashes = { ...(doc.hashes || {}) };
    if (want === undefined) delete doc.hashes[key];
    else doc.hashes[key] = want;
    this.store.put('meta', doc);
    this.onRevoke?.(key);
  }
  fingerprintOf(passwordHash) { return createHash('sha256').update(passwordHash).digest('hex').slice(0, 24); }
  // 화면에서 Access 설정을 바꾼다(로컬만, routes/external.js). 켜기 전에는 키 목록을 가져와 보고(실패하면 켜지 않는다) 공개 접속이 잠기는 것을 막는다.
  async saveAccess(input) {
    await this.refresh();      // 지금 켜져 있는지를 파일의 현재 상태로 본다
    check(input && typeof input === 'object' && !Array.isArray(input), m('srvother.http.jsonObject'));
    const current = await this.mutate(async () => (await readAccessFile(dataPaths(this.dataDir))) || {});
    // 결과가 켜짐이고 (새로 켜지거나 팀 도메인·AUD가 바뀌면) 공개 접속이 잠길 수 있으므로 키 목록을 가져와 보고, 실패하면 저장하지 않는다.
    let probe = null;
    try {
      probe = parseAccessConfig({ version: 1, enabled: false, ...current, ...input });
    } catch { /* 형식 오류는 아래 setAccess가 이유와 함께 거절한다 */ }
    const sameAud = probe && JSON.stringify(probe.aud) === JSON.stringify([].concat(current.aud ?? []));
    const changes = probe && (!this.access.enabled() || probe.teamDomain !== current.teamDomain || !sameAud);
    if (probe?.enabled && changes) {
      const keys = new AccessKeys({ teamDomain: probe.teamDomain, now: this.now, ...(this.accessFetch ? { fetch: this.accessFetch } : {}) });
      await keys.load().catch(error => {
        const what = this.access.enabled() ? m('srvother.ext.settingsNotSaved') : m('srvother.ext.accessNotEnabled');
        throw new Fault(m('srvother.ext.keysFailed', what, errorPart(error, 120)), 409);
      });
    }
    const summary = await this.mutate(() => setAccess(this.dataDir, input));
    await this.refresh();
    this.store.event('external.access_changed', { enabled: summary.enabled, emails: summary.emails.length }, this.now());
    return this.status({ local: true, probe: false });
  }
  // 키 목록을 지금 가져와 본다. 살아 있는 키 캐시를 쓰므로 결과가 설정 카드의 "키 목록" 줄에도 그대로 반영된다.
  async checkAccess() {
    await this.refresh();
    if (!this.access.keys) return checkAccessKeys(this.dataDir, this.accessFetch ? { fetch: this.accessFetch } : {});
    await this.access.keys.load().catch(() => {});
    const status = this.access.keys.status();
    return { ok: status.ok, keys: status.keys, error: status.ok ? null : status.error, ...(!status.ok && status.errorMsg ? { errorMsg: status.errorMsg } : {}) };
  }
  async writeUsers(users) {
    await fs.mkdir(this.authDir, { recursive: true, mode: 0o700 });
    await checkPrivateDirectory(this.authDir);
    if (!users.length) await fs.unlink(this.loginFile).catch(error => { if (error.code !== 'ENOENT') throw error; });
    else await writePrivateFile(this.loginFile, { version: 1, users: users.map(storedUser) }, { indent: 2 });
  }

  // ---- cloudflared 예시 파일. 만들기만 하고 설치·실행·수정하지 않는다. -------------------------------------
  async prepareFiles({ port = 4317, cloudflared = '/opt/homebrew/bin/cloudflared' } = {}) {
    await this.refresh();
    check(this.public.hosts, m('srvother.ext.needOrigin'), 409);
    const dir = dataPaths(this.dataDir).externalAccessDir, yml = path.join(dir, 'roundtable.yml');
    const label = tunnelLabel(this.dataDir), name = tunnelName(this.dataDir);
    const plist = path.join(dir, `${label}.plist`);
    await fs.mkdir(dir, { recursive: true, mode: 0o700 });
    const esc = value => String(value).replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
    const files = {
      [yml]: `# Example only. `
        + `Create the tunnel yourself, `
        + `then replace <tunnel-id> and check the paths.\n#   cloudflared tunnel create ${name}\n#   cloudflared tunnel route dns ${name} `
        + `${this.public.hosts[0]}\ntunnel: <tunnel-id>\ncredentials-file: ${path.join(os.homedir(), '.cloudflared', '<tunnel-id>.json')}\ningress:\n`
        + this.public.hosts.map(host => `  - hostname: ${host}\n    service: http://127.0.0.1:${port}\n    originRequest:\n`
          + `      httpHostHeader: ${host}\n`).join('')
        + `  - service: http_status:404\n`,
      [plist]: `<?xml version="1.0" encoding="UTF-8"?>\n<!-- Example only. Review it, copy it to ~/Library/LaunchAgents yourself, and load it with launchctl. `
        + `Roundtable never installs it. The label ends with a suffix of this data folder unless it is the operating one: `
        + `do not rename it to the operating label, or loading it would replace the operating tunnel's LaunchAgent. `
        + `-->\n<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">\n<plist version="1.0">\n<dict>\n `
        + ` <key>Label</key><string>${esc(label)}</string>\n  <key>ProgramArguments</key>\n `
        + ` <array><string>${esc(cloudflared)}</string><string>--config</string><string>${esc(yml)}`
        + `</string><string>tunnel</string><string>run</string></array>\n  <key>RunAtLoad</key><true/>\n  <key>KeepAlive</key><true/>\n `
        + ` <key>StandardOutPath</key><string>${esc(path.join(dir, 'cloudflared.log'))}</string>\n `
        + ` <key>StandardErrorPath</key><string>${esc(path.join(dir, 'cloudflared.log'))}</string>\n</dict>\n</plist>\n`
    };
    const written = [], skipped = [];
    for (const [file, content] of Object.entries(files)) {
      try {
        await fs.writeFile(file, content, { mode: 0o600, flag: 'wx' });
        written.push(file);
      }
      // never overwrite what the user already edited
      catch (error) {
        if (error.code === 'EEXIST') skipped.push(file);
        else throw error;
      }
    }
    // 화면은 이 명령을 실행하지 않는다. 사용자가 복사해서 직접 실행한다.
    const commands = [`cloudflared tunnel create ${name}`, ...this.public.hosts.map(host => `cloudflared tunnel route dns ${name} ${shellQuote(host)}`),
      `cloudflared --config ${shellQuote(yml)} tunnel run`];
    // 이전 버전이 만든 파일 등 이미 있는 파일은 덮어쓰지 않는다(사용자가 고쳤을 수 있다): 새 이름·내용으로 다시 만들려면 지우라고 알려 준다.
    const names = skipped.map(file => path.basename(file)).join(', ');
    const hintMsg = skipped.length ? m('srvother.ext.filesKept', names) : null;
    return { directory: dir, written, skipped, config: yml, plist, label, tunnel: name, commands, hint: hintMsg && String(hintMsg), ...(hintMsg ? { hintMsg } : {}) };
  }
}

// ---- 선택 CLI: roundtable auth set-user / remove-user -------------------------------------------------------
const storedUser = u => ({ username: u.username, passwordHash: u.passwordHash, createdAt: u.createdAt });
// login.json의 해시가 있는 사용자만 읽는다. 파일이 없으면 빈 목록. 형식 오류 문구에는 파일 내용을 넣지 않는다(JSON.parse의 원문 조각 포함).
async function readUsers(file) {
  let text;
  try {
    ({ text } = await readPrivateFile(file));
  } catch (error) {
    if (error.code === 'ENOENT') return [];
    throw error;
  }
  let data;
  try {
    data = JSON.parse(text);
  } catch {
    throw new Fault(m('srvother.ext.loginJson'), 409);
  }
  check(data?.version === 1 && Array.isArray(data.users), m('srvother.ext.loginShape'), 409);
  return data.users.filter(u => u && typeof u.username === 'string' && typeof u.passwordHash === 'string');
}
export async function setUser(dataDir, username, password) {
  checkUsername(username);
  checkPassword(password);
  const authDir = dataPaths(dataDir).authDir, file = dataPaths(dataDir).login;
  await fs.mkdir(authDir, { recursive: true, mode: 0o700 });
  await checkPrivateDirectory(authDir);
  let users = (await readUsers(file)).filter(u => u.username.toLowerCase() !== username.toLowerCase());
  users.push({ username, passwordHash: await hashPassword(password), createdAt: Date.now() });
  check(users.length <= MAX_USERS, m('srvother.ext.tooManyUsers'));
  await writePrivateFile(file, { version: 1, users }, { indent: 2 });
  return { users: users.length };
}
export async function removeUser(dataDir, username) {
  const file = dataPaths(dataDir).login, users = await readUsers(file);
  const rest = users.filter(u => u.username.toLowerCase() !== String(username).toLowerCase());
  check(rest.length < users.length, m('srvother.ext.noUser'), 404);
  if (!rest.length) {
    await fs.unlink(file);
    return { users: 0 };
  }
  await writePrivateFile(file, { version: 1, users: rest.map(storedUser) }, { indent: 2 });
  return { users: rest.length };
}

// ---- Cloudflare Access 설정 파일(auth/access.json) 쓰기: 화면·CLI·시험이 같은 함수를 쓴다. 서버는 reload로 알아채 회수한다. ------------------
const ACCESS_FIELDS = ['teamDomain', 'aud', 'emails', 'sessionSeconds', 'enabled'];
async function readAccessFile(files) {
  let text;
  try {
    ({ text } = await readPrivateFile(files.access));
  } catch (error) {
    if (error.code === 'ENOENT') return null;
    throw error;
  }
  try {
    return JSON.parse(text);
  } catch {
    throw new Fault(m('srvother.ext.accessJsonRepair'), 409);
  }
}
async function changeAccessFile(dataDir, change) {
  const files = dataPaths(dataDir);
  await fs.mkdir(files.authDir, { recursive: true, mode: 0o700 });
  await checkPrivateDirectory(files.authDir);
  const current = await readAccessFile(files);
  let next;
  try {
    next = parseAccessConfig(change(current));
  } catch (error) {
    throw error instanceof Fault ? error : new Fault(errorPart(error, 300), 400);
  }
  await writePrivateFile(files.access, next, { indent: 2 });
  return next;
}
// 공개 응답용 요약(AUD 값은 돌려주지 않는다).
const accessSummary = config => ({
  enabled: config.enabled, teamDomain: config.teamDomain, emails: config.emails, sessionSeconds: config.sessionSeconds, audSet: true
});
export async function setAccess(dataDir, input) {
  check(input && typeof input === 'object' && !Array.isArray(input), m('srvother.http.jsonObject'));
  for (const key of Object.keys(input)) check(ACCESS_FIELDS.includes(key), m('srvother.ext.unknownField', key.slice(0, 40)));
  return accessSummary(await changeAccessFile(dataDir, current => ({ version: 1, enabled: false, ...(current || {}), ...input })));
}
export async function addAccessEmail(dataDir, email) {
  return accessSummary(await changeAccessFile(dataDir, current => {
    check(current, m('srvother.ext.needAccess'), 409);
    return { ...current, emails: [...(current.emails || []), String(email)] };
  }));
}
export async function removeAccessEmail(dataDir, email) {
  const key = String(email).trim().toLowerCase();
  return accessSummary(await changeAccessFile(dataDir, current => {
    check(current, m('srvother.ext.needAccess'), 409);
    const rest = (current.emails || []).filter(value => String(value).toLowerCase() !== key);
    check(rest.length < (current.emails || []).length, m('srvother.ext.emailNotListed'), 404);
    check(rest.length >= 1, m('srvother.ext.lastEmail'), 409);
    return { ...current, emails: rest };
  }));
}
export async function enableAccess(dataDir, enabled) {
  check(typeof enabled === 'boolean', m('srvother.common.enabledBool'));
  return accessSummary(await changeAccessFile(dataDir, current => {
    check(current, m('srvother.ext.needAccess'), 409);
    return { ...current, enabled };
  }));
}
// 켜기: 키 목록을 가져와 보고 성공했을 때만 켠다(실패하면 공개 접속이 잠기므로 409로 거절한다). CLI와 시험이 같은 함수를 쓴다.
export async function enableAccessChecked(dataDir, { fetch = undefined } = {}) {
  const probe = await checkAccessKeys(dataDir, fetch ? { fetch } : {});
  check(probe.ok, m('srvother.ext.enableKeysFailed', probe.errorMsg ?? String(probe.error)), 409);
  return enableAccess(dataDir, true);
}
// 읽기 전용 상태(CLI show): access.json만 읽고 아무것도 쓰거나 변환하지 않는다. AUD 값은 돌려주지 않는다.
export async function readAccessStatus(dataDir) {
  const files = dataPaths(dataDir);
  try {
    const raw = await readAccessFile(files);
    if (!raw) return { state: 'absent', enabled: false, file: files.access, teamDomain: null, emails: [], sessionSeconds: null, audSet: false, reason: null };
    const config = parseAccessConfig(raw);
    return { state: config.enabled ? 'ready' : 'off', enabled: config.enabled, file: files.access, teamDomain: config.teamDomain, emails: config.emails,
      sessionSeconds: config.sessionSeconds, audSet: true, reason: null };
  } catch (error) {
    return { state: 'error', enabled: false, file: files.access, teamDomain: null, emails: [], sessionSeconds: null, audSet: false,
      reason: String(error.message).slice(0, 300), ...(isMsg(errorPart(error, 300)) ? { reasonMsg: error.msg } : {}) };
  }
}
// 키 목록을 지금 가져와 본다(켜기 전 확인). 설정이 없으면 409. AUD·토큰은 다루지 않는다.
export async function checkAccessKeys(dataDir, { fetch = undefined } = {}) {
  const current = await readAccessFile(dataPaths(dataDir));
  check(current, m('srvother.ext.needAccess'), 409);
  const config = parseAccessConfig(current), keys = new AccessKeys({ teamDomain: config.teamDomain, ...(fetch ? { fetch } : {}) });
  try {
    await keys.load();
    return { ok: true, keys: keys.status().keys, error: null };
  } catch (error) {
    return { ok: false, keys: 0, error: String(error?.message || error).slice(0, 200), ...(isMsg(errorPart(error, 200)) ? { errorMsg: error.msg } : {}) };
  }
}
