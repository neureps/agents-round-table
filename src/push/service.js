// 브라우저 푸시 알림 서비스(WO-4 ③): VAPID 키, 구독 저장, 새 결정이 생겼을 때의 전송.
// 구독(주소·키)은 데이터 폴더의 auth/push-subscriptions.json(0600)에만 둔다. DB·저널·상태 응답·이벤트·로그에는 나오지 않는다.
// 알림 문구는 종류별 고정 문구와 개수뿐이다(목표 제목·문장·경로·명령 없음).
// init은 예외를 발생시키지 않는다: 키·구독 파일이나 권한에 문제가 있으면 오류 상태로 남기고 푸시 기능만 끈 채 서버는 계속 뜬다(화면 카드가 원인을 보인다).
import fs from 'node:fs/promises';
import crypto from 'node:crypto';
import { check, id } from '../core/util.js';
import { dataPaths } from '../core/paths.js';
import { checkPrivateDirectory, readPrivateFile, writePrivateFile } from '../core/private-files.js';
import { KIND_PHRASE } from '../goals/decisions.js';
import { endpointUrl, generateVapid, sendPush, subscriptionKeys } from './webpush.js';
import { m, setMsg, render } from '../../public/i18n/index.js';

const MAX_SUBSCRIPTIONS = 20, MAX_FAILURES = 8, CHECK_MS = 30000, DEBOUNCE_MS = 400, SEND_SLOTS = 2, TEST_COOLDOWN_MS = 30000;
const READ_LIMIT = 1024 * 1024;      // 구독 파일 읽기 상한(저장 크기 상한의 여유). 항목마다 다시 검사하므로 큰 파일이어도 서버는 뜬다.
const NOTIFIED = 'push-notified';
// 푸시를 켤 수 없을 때 화면·응답에 나가는 고정 코드와 문구. 오류 원문(절대 경로, JSON 조각)은 응답에도 서버 진단에도 나가지 않는다.
const PUSH_ERROR_MSGS = {
  'key-unreadable': m('srvdevices.push.keyUnreadable'), permission: m('srvdevices.push.permission'),
  format: m('srvdevices.push.keyFormat'), subscriptions: m('srvdevices.push.subscriptionsUnreadable')
};
export const PUSH_ERRORS = Object.fromEntries(Object.entries(PUSH_ERROR_MSGS).map(([code, msg]) => [code, String(msg)]));
const isPermission = error => ['EACCES', 'EPERM'].includes(error?.code) || (error?.status === 403 && /0600|소유자|권한/.test(String(error.message)));
const isFormat = error => error instanceof SyntaxError || error?.status === 400;
const TITLE = m('srvdevices.push.title');
// 알림의 종류별 문구: 카탈로그의 한국어가 KIND_PHRASE와 같을 때만 키를 쓰고, 아니면(새 종류·바뀐 문구) 그 문구를 그대로 보낸다.
const kindPhrase = kind => {
  const msg = m(`srvdevices.push.kind.${kind}`);
  return String(msg) === String(KIND_PHRASE[kind]) ? msg : KIND_PHRASE[kind];
};
// 결정 알림의 제목과 본문(한국어 문자열과 그 키).
function decisionText(kinds, waiting) {
  const phrases = kinds.map(kindPhrase);
  const list = phrases.length === 1 ? phrases[0] : m('srvdevices.push.kindList', ...phrases);
  return setMsg(setMsg({}, 'title', TITLE), 'body', m('srvdevices.push.decisions', list, waiting));
}
// 보낼 내용: 키 필드는 빼고, 영어로 구독한 기기에는 키를 영어로 푼다.
function inLanguage({ titleMsg, bodyMsg, ...payload }, lang) {
  if (lang !== 'en') return payload;
  return { ...payload, ...(titleMsg ? { title: render(titleMsg, 'en') } : {}), ...(bodyMsg ? { body: render(bodyMsg, 'en') } : {}) };
}

export class PushService {
  // subject: 푸시 서비스에 알리는 연락처(VAPID sub). 없으면 보내지 않는다. onDiagnostic: 버려진 구독·초기화 오류를 서버 진단에 한 줄(주소·키 없이).
  constructor({ dataDir, store, engine, subject = () => null, services = () => ({}), fetchImpl = fetch, now = Date.now, onDiagnostic = () => {} }) {
    Object.assign(this, { store, engine, subject, services, fetchImpl, now, onDiagnostic });
    this.files = dataPaths(dataDir);
    this.vapid = null;
    this.subscriptions = [];
    this.error = null;
    this.running = false;
    this.again = false;
    this.saving = Promise.resolve();
    this.active = 0;
    this.waiting = [];
    this.lastTestAt = 0;
    this.write = writePrivateFile;      // 시험에서 느린 쓰기를 흉내 내려고 바꿀 수 있다
  }
  async init() {
    let stage = 'permission', cause = null;
    try {
      await fs.mkdir(this.files.authDir, { recursive: true, mode: 0o700 });
      await checkPrivateDirectory(this.files.authDir);
      stage = 'key';
      try {
        this.vapid = JSON.parse((await readPrivateFile(this.files.vapid)).text);
        check(this.vapid?.privateKey && this.vapid.publicKey, m('srvdevices.push.vapidFormat'));
        if (!this.vapid.focusSecret) {      // 이전 버전의 키 파일에는 알림 링크용 비밀이 없다: 키는 그대로 두고 비밀만 더한다
          this.vapid.focusSecret = crypto.randomBytes(32).toString('hex');
          await writePrivateFile(this.files.vapid, this.vapid, { indent: 2 });
        }
      } catch (error) {
        if (error.code !== 'ENOENT') throw error;
        this.vapid = { ...generateVapid(), focusSecret: crypto.randomBytes(32).toString('hex'), createdAt: this.now() };
        await writePrivateFile(this.files.vapid, this.vapid, { indent: 2 });
      }
      stage = 'subscriptions';
      await this.load();
    } catch (error) {
      cause = error;
    }
    if (cause) {
      this.vapid = null;
      this.subscriptions = [];
      const code = stage === 'permission' || isPermission(cause) ? 'permission'
        : stage === 'subscriptions' ? 'subscriptions' : isFormat(cause) ? 'format' : 'key-unreadable';
      this.error = code;
      // 서버 진단에는 고정 코드와 안전하게 줄인 상세만 남긴다(데이터 폴더 기준 경로, JSON 오류는 위치만).
      this.onDiagnostic({ event: 'push.disabled', code, detail: this.safeDetail(cause) });
    }
    return this;
  }
  safeDetail(error) {
    const text = String(error?.message ?? error);
    if (error instanceof SyntaxError || /JSON/.test(text)) {
      const at = text.match(/line (\d+) column (\d+)/);
      return at ? `JSON 형식 오류(줄 ${at[1]}, 칸 ${at[2]})` : 'JSON 형식 오류';      // 파일 조각이 섞인 원문 메시지는 버린다
    }
    const home = this.files.dir;
    // 데이터 폴더 안의 경로는 그 폴더 기준 상대 경로로, 그 밖의 절대 경로는 가린다.
    return text.split(`${home}/`).join('<데이터 폴더>/').split(home).join('<데이터 폴더>')
      .replace(/(<데이터 폴더>)?(?:[A-Za-z]:)?[\\/][^\s'"]*/g, (part, inside) => (inside ? part : '<경로>')).slice(0, 200);
  }
  errorText() { return this.error ? PUSH_ERRORS[this.error] : null; }
  errorTextMsg() { return this.error ? PUSH_ERROR_MSGS[this.error] : null; }
  // 구독 파일을 읽고 항목마다 주소·키를 다시 검사한다(깨진 항목은 버리고 진단 한 줄). 파일 자체가 손상됐으면 오류다.
  async load() {
    let data;
    try {
      data = JSON.parse((await readPrivateFile(this.files.pushSubscriptions, { maxBytes: READ_LIMIT })).text);
    } catch (error) {
      if (error.code === 'ENOENT') return;
      throw error;
    }
    check(data?.version === 1 && Array.isArray(data.subscriptions), m('srvdevices.push.subscriptionsFormat'));
    let dropped = 0;
    for (const item of data.subscriptions) {
      try {
        const url = endpointUrl(item.endpoint), keys = subscriptionKeys(item);
        const duplicate = this.subscriptions.some(s => s.endpoint === url.href);
        if (this.subscriptions.length >= MAX_SUBSCRIPTIONS || duplicate) throw new Error('over the limit or duplicate');
        this.subscriptions.push({ id: typeof item.id === 'string' ? item.id.slice(0, 64) : id(), endpoint: url.href, ...keys,
          createdAt: Number(item.createdAt) || this.now(), failures: Number(item.failures) || 0,
          ...(item.lastOkAt ? { lastOkAt: Number(item.lastOkAt) || 0 } : {}), ...(item.lang === 'en' ? { lang: 'en' } : {}) });
      } catch {
        dropped++;
      }
    }
    if (dropped) {
      this.onDiagnostic({ event: 'push.subscriptions_dropped', count: dropped });
      await this.save();
    }
  }
  // 알림을 눌렀을 때 열 결정을 가리키는 짧은 식별 토큰: HMAC(서버 비밀, 결정 ID)의 앞 16자. 결정 ID는 알림 링크에 들어가지 않고,
  // 서버만 토큰을 현재 결정 목록에서 ID로 풀 수 있다(비밀은 vapid.json과 같은 0600 파일에 있다).
  focusToken(itemId) {
    return crypto.createHmac('sha256', this.vapid.focusSecret).update(String(itemId)).digest('hex').slice(0, 16);
  }
  resolveFocus(token, items) {
    if (!this.ready() || !/^[0-9a-f]{16}$/.test(String(token))) return null;
    return items.find(item => crypto.timingSafeEqual(Buffer.from(this.focusToken(item.id)), Buffer.from(token)))?.id ?? null;
  }
  ready() { return this.vapid !== null; }
  publicKey() { return this.vapid?.publicKey ?? null; }
  count() { return this.subscriptions.length; }
  // 저장은 한 줄로 이어 쓴다. 쓰는 시점의 목록을 저장하므로 겹친 저장에서 해제한 항목이 되살아나지 않는다.
  save() {
    const next = this.saving.then(() => this.write(this.files.pushSubscriptions, { version: 1, subscriptions: this.subscriptions }, { indent: 2 }));
    this.saving = next.catch(() => {});
    return next;
  }
  usable() {
    check(this.ready(), m('srvdevices.push.unavailable'), 409);
  }

  // 구독 하나를 저장한다(같은 주소면 키만 갱신). 주소 검증은 허용 목록(webpush.endpointUrl)이 한다.
  async subscribe(input) {
    this.usable();
    const url = endpointUrl(input?.endpoint), keys = subscriptionKeys(input.keys);
    const existing = this.subscriptions.find(s => s.endpoint === url.href);
    // 알림 언어는 구독할 때의 화면 언어다. 한국어(기본)는 적지 않는다.
    const language = input.currentLocale === 'en' ? { lang: 'en' } : {};
    if (existing) {
      delete existing.lang;
      Object.assign(existing, keys, { failures: 0 }, language);
    } else {
      check(this.subscriptions.length < MAX_SUBSCRIPTIONS, m('srvdevices.push.tooMany'), 409);
      this.subscriptions.push({ id: id(), endpoint: url.href, ...keys, createdAt: this.now(), failures: 0, ...language });
    }
    await this.save();
    return { count: this.count() };
  }
  async unsubscribe(endpoint) {
    let href;
    try {
      href = endpointUrl(endpoint).href;      // 저장할 때와 같은 정규화로 비교한다
    } catch {
      return { count: this.count() };
    }
    const before = this.subscriptions.length;
    this.subscriptions = this.subscriptions.filter(s => s.endpoint !== href);
    if (this.subscriptions.length !== before) await this.save();
    return { count: this.count() };
  }

  // 전역 전송 제한: 요청이 몇 개든 동시에 보내는 건 최대 2건이다(느린 푸시 서비스가 서버를 붙잡지 않게). 각 전송은 10초 안에 끝난다.
  async slot(task) {
    if (this.active >= SEND_SLOTS) await new Promise(resolve => this.waiting.push(resolve));      // 대기자는 자리를 물려받는다(active는 그대로)
    else this.active++;
    try {
      return await task();
    } finally {
      const next = this.waiting.shift();
      if (next) next();      // 자리를 내리지 않고 다음 대기자에게 그대로 넘긴다(그 사이 새 호출이 끼어들지 못한다)
      else this.active--;
    }
  }
  // 모든 구독에 보낸다. 끝난 구독(404·410)은 지우고, 연속 실패가 쌓이면 지운다. 결과에는 주소가 없다.
  async deliver(payload, {refresh=null} = {}) {
    const subject = this.subject();
    if (!this.ready() || !subject || !this.subscriptions.length) return { sent: 0, removed: 0, failed: 0 };
    const results = await Promise.all([...this.subscriptions].map(subscription => this.slot(async () => {
      const current=refresh ? refresh() : {payload,ids:[]};
      if(!current?.payload)return {subscription,skipped:true,ids:[]};
      return {subscription,ids:current.ids || [],...(await sendPush({subscription,payload:inLanguage(current.payload,subscription.lang),vapid:this.vapid,subject,now:this.now(),fetchImpl:this.fetchImpl}))};
    })));
    let sent = 0, failed = 0;
    const gone = new Set();
    for (const { subscription, status, skipped } of results) {
      if(skipped)continue;
      if (status >= 200 && status < 300) {
        sent++;
        subscription.failures = 0;
        subscription.lastOkAt = this.now();
      } else if (status === 404 || status === 410) gone.add(subscription.id);
      else {
        failed++;
        subscription.failures = (subscription.failures || 0) + 1;
        if (subscription.failures >= MAX_FAILURES) gone.add(subscription.id);
      }
    }
    this.subscriptions = this.subscriptions.filter(s => !gone.has(s.id));
    await this.save();
    return { sent, removed: gone.size, failed, ...(refresh ? {attemptedIds:[...new Set(results.flatMap(r=>r.ids || []))]} : {}) };
  }
  // 테스트 알림: 30초에 한 번만(눌러서 폰을 계속 울리거나 서버를 붙잡지 못하게).
  async test() {
    this.usable();
    const wait = this.lastTestAt + TEST_COOLDOWN_MS - this.now();
    check(wait <= 0, m('srvdevices.push.testWait', Math.ceil(wait / 1000)), 429);
    this.lastTestAt = this.now();
    return this.deliver({ ...setMsg(setMsg({}, 'title', TITLE), 'body', m('srvdevices.push.testBody')), count: 0, tag: 'roundtable-test' });
  }

  // 새로 생긴 "이 기기에서 답할 결정"이 있으면 한 번 보낸다. 이미 알린 항목 ID는 다시 알리지 않고, 사라진 항목은 기록에서 지워 같은 일이 다시 생기면 알린다.
  // 알린 ID 기록은 대기 목록 전체를 기준으로 하며(자르지 않는다) 전송을 시도한 뒤에 남긴다.
  async notify(list, {refresh=false}={}) {
    const current = list.items.filter(item => item.here && item.notify && !item.info);
    const known = new Set(this.store.get('meta', NOTIFIED)?.ids || []);
    const fresh = current.filter(item => !known.has(item.id) && !this.engine.chatBundleHeld?.(item.id));      // 야간에 쓴 결정 묶음의 항목은 07:00까지 알리지 않는다(C6)
    let ids = [...new Set(current.filter(item => !this.engine.chatBundleHeld?.(item.id)).map(item=>item.id))];      // 보류한 항목은 알린 것으로 치지 않아 아침에 알린다
    const remember = () => {
      if (ids.length !== known.size || ids.some(key => !known.has(key))) this.store.put('meta', { id: NOTIFIED, ids, at: this.now() });      // 바뀐 때만 쓴다
    };
    if (!fresh.length) {
      remember();
      return { sent: 0, removed: 0, failed: 0, fresh: 0 };
    }
    const kinds = [...new Set(fresh.map(item => item.kind))].slice(0, 3);
    try {
      // focus: 알림을 눌렀을 때 열 결정을 가리키는 식별 토큰(결정 ID가 아니다). 알림 문구에는 들어가지 않고 암호화된 본문 안에만 있다.
      const payload = { ...decisionText(kinds, current.length), count: current.length, tag: 'roundtable-decisions', focus: this.focusToken(fresh[0].id) };
      const freshIds=new Set(fresh.map(item=>item.id));
      const refreshPayload=refresh ? ()=>{
        let now;try {now=this.engine.decisions(this.services()).items.filter(item=>item.here && item.notify && !item.info);}catch{return null;}
        const allowed=now.filter(item=>freshIds.has(item.id));if(!allowed.length)return null;
        const kinds=[...new Set(allowed.map(item=>item.kind))].slice(0,3);
        return {payload:{...decisionText(kinds,now.length),count:now.length,tag:'roundtable-decisions',focus:this.focusToken(allowed[0].id)},ids:allowed.map(item=>item.id)};
      } : null;
      const outcome=await this.deliver(payload,{refresh:refreshPayload});
      if(refresh) {const attempted=new Set(outcome.attemptedIds || []);let now=[];try{now=this.engine.decisions(this.services()).items.filter(item=>item.here && item.notify && !item.info);}catch{};
        ids=now.filter(item=>known.has(item.id)||attempted.has(item.id)).map(item=>item.id);}
      const {attemptedIds,...result}=outcome;return { ...result, fresh: refresh ? (attemptedIds || []).length : fresh.length };
    } finally {
      remember();
    }
  }
  // 목록을 다시 계산해 알린다. 겹쳐 불리면 끝난 뒤 한 번 더 한다.
  async check() {
    if (!this.ready()) return null;
    if (this.running) {
      this.again = true;
      return null;
    }
    this.running = true;
    try {
      return await this.notify(this.engine.decisions(this.services()),{refresh:true});
    } finally {
      this.running = false;
      if (this.again) {
        this.again = false;
        this.schedule();
      }
    }
  }
  schedule() {
    if (this.timer || this.closed || !this.ready()) return;
    this.timer = setTimeout(() => {
      this.timer = null;
      this.check().catch(() => {});
    }, DEBOUNCE_MS);
    this.timer.unref();
  }
  start() {
    if (!this.ready()) return;
    this.onEvent = () => this.schedule();
    this.store.on('event', this.onEvent);
    this.interval = setInterval(() => this.schedule(), CHECK_MS);      // 시간이 지나서 생기는 항목(반납 초과 등)을 위해
    this.interval.unref();
    this.schedule();
  }
  close() {
    this.closed = true;
    clearTimeout(this.timer);
    clearInterval(this.interval);
    if (this.onEvent) this.store.off('event', this.onEvent);
  }
}
