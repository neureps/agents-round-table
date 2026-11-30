// WO-9b: Cloudflare Access 모드의 상태. auth/access.json을 읽고, 켜짐·꺼짐 전환과 허용 이메일 제거를 영속 기록과 비교해 회수하고,
// 요청에서 온 Access 토큰 검증을 access-jwt.js에 맡긴다. 세션과 쿠키는 서버가 만든다.
// 파일이 없으면 이 모듈은 아무 일도 하지 않는다(기본 꺼짐, 비밀번호 로그인 그대로). 파일이 있는데 깨졌으면 공개 접속을 닫는다(fail-closed).
import { readPrivateFile, checkPrivateDirectory } from '../core/private-files.js';
import { createHash } from 'node:crypto';
import { msgError, errorPart } from '../core/util.js';
import { m, isMsg } from '../../public/i18n/index.js';
import { AccessKeys, AccessDenied, parseAccessConfig, verifyAccessJwt } from './access-jwt.js';

const STATE = 'access-state';
export const accessKey = email => `access:${String(email).toLowerCase()}`;

export class AccessMode {
  // owner: ExternalAccess(저장소·시각·파일 서명·세대·회수 훅을 빌려 쓴다). fetch: JWKS를 가져오는 함수(시험이 가짜 서버로 바꾼다).
  constructor({ owner, file, authDir, fetch = undefined }) {
    Object.assign(this, { owner, file, authDir, fetch });
    this.state = 'absent';      // absent | off | ready | error
    this.config = null;
    this.reason = null;
    this.reasonMsg = null;
    this.keys = null;
    this.seen = null;
    this.denials = {};
  }
  // 모드 세대: 켜짐↔꺼짐이 바뀔 때마다 영속으로 올라간다. 공개 세션은 만들 때의 값을 적어 두고 다르면 거절·삭제된다(서버가 꺼진 동안의 전환도 같다).
  modeGeneration() { return this.owner.store.get('meta', STATE)?.modeGen || 0; }
  enabled() { return this.state === 'ready'; }
  closed() { return this.state === 'error'; }
  setState(state, config = null, reason = null) {
    this.state = state;
    this.config = config;
    this.reason = reason === null ? null : String(reason);
    this.reasonMsg = isMsg(reason) ? reason : null;
  }
  async load() {
    const signature = await this.owner.signature(this.file);
    if (signature === this.seen) return;
    this.seen = signature;
    if (signature === 'absent') {
      this.setState('absent');
      this.keys = null;
      this.record(false, []);
      return;
    }
    try {
      await checkPrivateDirectory(this.authDir);
      const { text } = await readPrivateFile(this.file);
      let data;
      try {
        data = JSON.parse(text);
      } catch {
        throw msgError(m('srvother.access.jsonFormat'));
      }
      const config = parseAccessConfig(data);
      if (!this.keys || this.keys.teamDomain !== config.teamDomain) {
        this.keys = new AccessKeys({ teamDomain: config.teamDomain, now: this.owner.now, ...(this.fetch ? { fetch: this.fetch } : {}) });
        this.keys.teamDomain = config.teamDomain;
      }
      this.setState(config.enabled ? 'ready' : 'off', config);
      this.record(config.enabled, config.emails);
    } catch (error) {
      this.setState('error', null, errorPart(error, 300));
    }
  }
  // 켜짐/꺼짐이 바뀌면 이전 모드의 공개 세션을 모두 끊고, 허용 목록에서 빠진 이메일은 세대를 올려 그 세션을 끊는다(영속 기록과 비교하므로
  // CLI·수동 편집·서버가 꺼진 동안의 변경도 같은 길을 지난다). 기록이 처음이면 기록만 한다. 기록에 실패하면 닫힌 채 다음 refresh에서 다시 한다.
  record(enabled, emails) {
    try {
      const saved = this.owner.store.get('meta', STATE);
      const removed = saved ? (saved.emails || []).filter(email => !emails.includes(email)) : [];
      const flipped = Boolean(saved) && saved.enabled !== enabled, modeGen = (saved?.modeGen || 0) + (flipped ? 1 : 0);
      // 세대를 먼저 올리고 기록은 마지막에 쓴다: 중간에 실패해도 다음 시도가 같은 변화를 다시 알아챈다(세대가 한 번 더 오를 뿐이다).
      for (const email of removed) this.owner.bumpGeneration(accessKey(email));
      const changed = !saved || flipped || JSON.stringify(saved.emails) !== JSON.stringify(emails);
      if (changed) this.owner.store.put('meta', { id: STATE, enabled, emails: [...emails], modeGen });
      for (const email of removed) this.owner.onRevoke?.(accessKey(email));
      if (flipped) this.owner.onRevokeMode?.(enabled ? 'password' : 'access');
    } catch {
      this.seen = null;
      this.setState('error', null, m('srvother.access.recordFailed'));
    }
  }
  // 요청의 토큰을 검증해 { email }을 돌려준다. 거부되면 AccessDenied(401)를 던지고 사유 종류만 센다(토큰·이메일은 기록하지 않는다).
  async verify(token) {
    try {
      check(this.enabled(), 'off');
      const who = await verifyAccessJwt(token, { config: this.config, keys: this.keys, now: this.owner.now });
      return { ...who, tokenHash: createHash('sha256').update(token).digest('hex').slice(0, 32) };
    } catch (error) {
      const reason = error instanceof AccessDenied ? error.reason : 'off';
      this.denials[reason] = (this.denials[reason] || 0) + 1;
      throw error instanceof AccessDenied ? error : new AccessDenied('off');
    }
  }
  // 검증 중에 허용 목록·모드·세대가 바뀌지 않았는지 다시 본다(세션을 만들기 직전에 부른다).
  stillAllowed(email) { return this.enabled() && Boolean(this.config?.emails.includes(email)); }
  denyCount(reason) { this.denials[reason] = (this.denials[reason] || 0) + 1; }
  sessionSeconds() { return this.config?.sessionSeconds || 0; }
  // 설정 화면용 상태. 공개 요청에는 켜짐 여부 외에 아무것도 내지 않는다.
  status({ local = false } = {}) {
    if (!local) return { enabled: this.enabled() };
    return {
      state: this.state, enabled: this.enabled(), reason: this.state === 'error' ? this.reason : null, file: this.file,
      ...(this.state === 'error' && this.reasonMsg ? { reasonMsg: this.reasonMsg } : {}),
      audSet: Boolean(this.config?.aud?.length), teamDomain: this.config?.teamDomain || null, emails: this.config?.emails || [],
      sessionSeconds: this.config?.sessionSeconds || null,
      jwks: this.keys ? this.keys.status() : null, denials: { ...this.denials }
    };
  }
}
function check(condition, reason) {
  if (!condition) throw new AccessDenied(reason);
}
