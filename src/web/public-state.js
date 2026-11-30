// WO-10: 공개 주소(휴대폰)로 나가는 JSON에서 이 기기의 경로·home·앱 스레드 id 전체·내부 주소를 가린다(사용자 결정 "1-축소안").
// publicJson은 공개 요청의 모든 JSON 응답(상태·세션·목표·결정 답의 결과 등)이 지나는 한 곳이고, publicState는 /api/state의 구조에 따른 추가 정제다.
// 경로는 빠른 시작과 같은 folderToken(이 프로그램 실행 동안만 유효한 임시 ID)과 폴더 이름으로, 앱 스레드 id는 앞 8자리로 줄인다.
// 같은 폴더는 같은 토큰이라 화면의 "같은 폴더" 비교는 그대로 맞고, 보이는 글자는 cwdName·folderName(폴더 이름)을 쓴다. 로컬 응답은 바꾸지 않는다.
// 전달 기록·이벤트·저널의 본문(작업 요청·결과·인계 메모)은 그대로다: 공개 화면의 요청·결과 본문에는 작업 폴더 경로가 보일 수 있다(EXTERNAL_ACCESS에 적었다).
import { readFileSync } from 'node:fs';
import { terminalLanguage } from '../core/system-language.js';
// D32: /api/state의 공개 응답은 허용 목록이다. 화면 코드에 나오는 식별자만 남기고(scripts/dev/public-state-keys.mjs가 만든 public-state-keys.json), 아이디·해시 모양의 키(목표·세션 id로 만든 맵)는 그대로 둔다.
const KNOWN_KEYS = new Set(JSON.parse(readFileSync(new URL('./public-state-keys.json', import.meta.url), 'utf8')));
const ID_KEY = /^(?:[0-9a-f]{8}-[0-9a-f-]{27}|[a-z]-[0-9a-f]{16}|[0-9a-f]{8,}|\d+|[^\s]*[:/@.][^\s]*)$/i;
// 「<필드>Msg」(문장의 키와 값, docs/I18N.md)는 그 필드가 허용될 때만 함께 나간다. 안의 k·a도 화면 코드의 식별자다.
export const keyAllowed = key => KNOWN_KEYS.has(key) || ID_KEY.test(key) || (key.endsWith('Msg') && KNOWN_KEYS.has(key.slice(0, -3))) || (key.endsWith('Msgs') && KNOWN_KEYS.has(key.slice(0, -4)));
export function onlyKnownKeys(node) {
  if (Array.isArray(node)) return node.map(onlyKnownKeys);
  if (!node || typeof node !== 'object') return node;
  return Object.fromEntries(Object.entries(node).filter(([key]) => keyAllowed(key)).map(([key, item]) => [key, onlyKnownKeys(item)]));
}
const base = folder => String(folder ?? '').split(/[\\/]+/).filter(Boolean).at(-1) || '폴더';
const ABSOLUTE = /^(?:\/|[A-Za-z]:[\\/])/;
export const shortId = value => (typeof value === 'string' && value ? value.slice(0, 8) : value);
const SHORT_KEYS = new Set(['nativeId', 'workerNativeId', 'workerHostId']);
const DROP_KEYS = new Set(['appUrl', 'home', 'helperPath', 'defaultCwd', 'managedFolder', 'managedRoots','handoffManifest','memoryBaseBody','mailboxExposure']);
const FOLDER_KEYS = { cwd: 'cwdName', folder: 'folderName' };
// 그 밖의 경로 칸(historyDirectory·logFile·root 등): 키 이름이 위치를 뜻하고 값이 절대 경로이면 마지막 이름만 남긴다.
const PATH_KEY = /(?:directory|dir|file|path|home|root)$/i;

// 키 이름으로 가리는 규칙: 절대 경로인 cwd·folder는 폴더 id+이름으로, 절대 경로인 directory·home·helperPath·defaultCwd·appUrl은 뺀다, 스레드 id는 8자리로.
export function publicJson(value, token) {
  const walk = node => {
    if (Array.isArray(node)) return node.map(walk);
    if (!node || typeof node !== 'object') return node;
    const out = {};
    for (const [key, item] of Object.entries(node)) {
      if(key==='sentBody'&&node.handoffManifest) continue;
      if (key === 'attachments' && Array.isArray(item)) {      // 첨부: 이름·크기·종류·호스트만(원문 주소·미리보기는 이 기기 화면에만)
        out[key] = item.map(({ url, preview, ...rest }) => walk(rest));
        continue;
      }
      if (DROP_KEYS.has(key) || (key === 'directory' && typeof item === 'string' && ABSOLUTE.test(item))) continue;
      if (!(key in FOLDER_KEYS) && PATH_KEY.test(key) && typeof item === 'string' && ABSOLUTE.test(item)) {
        out[key] = base(item);
        continue;
      }
      if (key in FOLDER_KEYS && typeof item === 'string' && ABSOLUTE.test(item)) {
        out[key] = token(item);
        out[FOLDER_KEYS[key]] = base(item);
      } else if (SHORT_KEYS.has(key)) {
        out[key] = shortId(item);
      } else {
        out[key] = walk(item);
      }
    }
    return out;
  };
  return walk(value);
}

// 상대 기기가 보낸 스냅샷은 키 이름을 믿을 수 없으므로 값 모양으로도 줄인다: 값 전체가 절대 경로(/… ~/… C:\…)면 마지막 이름만, URL이면 빼고,
// uuid 모양 36자는 앞 8자리로. 문장 속에 섞인 경로는 본문과 같은 부류라 그대로 둔다.
const PATH_VALUE = /^(?:\/|~\/|[A-Za-z]:[\\/])\S*$/, URL_VALUE = /^[a-z][a-z0-9+.-]*:\/\/\S+$/i;
const UUID_VALUE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
export function valueClean(node) {
  if (Array.isArray(node)) return node.map(valueClean);
  if (node && typeof node === 'object') return Object.fromEntries(Object.entries(node).map(([key, item]) => [key, valueClean(item)]));
  if (typeof node !== 'string') return node;
  if (URL_VALUE.test(node)) return terminalLanguage() === 'ko' ? '[주소 제외]' : '[address removed]';
  if (PATH_VALUE.test(node) && node.length > 1) return base(node.replace(/^~[\\/]?/, ''));
  if (UUID_VALUE.test(node)) return node.slice(0, 8);
  return node;
}

export function publicState(state, token) {
  const out = publicStateShaped(state, token);
  return onlyKnownKeys(out);
}
function publicStateShaped(state, token) {
  const out = publicJson(state, token);
  // 시간표 예약의 에이전트 id(앱 스레드 id 전체)도 같은 앞 8자리로 줄인다. 화면은 sameNative로 비교한다.
  const scheduler = out.resources?.scheduler;
  if (scheduler?.reservations) {
    const reservations = scheduler.reservations.map(r => ({ ...r, sessionId: shortId(r.sessionId) }));
    out.resources = { ...out.resources, scheduler: { ...scheduler, reservations } };
  }
  // 파일 저널 위치는 없애고 상태만 남긴다. 이 기기의 LAN 주소(수신 주소·상대 주소)와 인증서 지문도 공개 화면에는 필요 없다.
  if (out.journalStorage) out.journalStorage = { exists: Boolean(state.journalStorage?.directory), error: out.journalStorage.error ?? null };
  if (out.observation) {
    const { listener, peers = [], ...observation } = out.observation;
    const listed = peers.map(({ url, snapshot, ...peer }) => (snapshot === undefined ? peer : { ...peer, snapshot: valueClean(snapshot) }));
    out.observation = { ...observation, listener: { enabled: listener?.enabled === true }, peers: listed };
  }
  return out;
}
