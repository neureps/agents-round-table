// 방해금지 v2의 자율 정책(docs/design/QUIET-AUTONOMY-V2.md §3·§4). 프로젝트에 버전이 붙은 `autonomyPolicy` 하나로 저장한다.
// 방해금지의 동작(대신 결정, 도구 요청 판정, 발송 계획)이 이 정책을 읽는다. 켜져 있는 동안은 고칠 수 없다.
// 반드시 멈출 일(고정)(§4 1~4)은 코드 상수이고 정책에는 들어가지 않는다: 사용자가 끌 수 없다.
import { m, isMsg } from '../../public/i18n/index.js';
import { normalizeReadExclude } from './quiet/read-exclude.js';
import { realpath, stat } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { check, hash } from '../core/util.js';
import { maskSecrets } from '../core/diagnostics.js';
import { SAFE_ITEMS } from './safe-commands.js';
import { normalizeAllowedCommands, pinEntries } from './quiet/allowed-commands.js';
import { quietEnabled } from './quiet-v2.js';
import { editLocked } from './quiet/run-policy.js';
import { setQuietPolicyRevision } from './quiet/state.js';
import { isInside } from '../core/path-inside.js';
import { expandFolder } from '../core/util.js';

export const HARD_STOPS = Object.freeze([
  Object.freeze({ id: 'destroy', title: '되돌릴 수 없는 파괴', text: '작업 폴더 밖의 쓰기·삭제(컴퓨터 임시 폴더 안에 새로 만든 하위 항목을 쓰고 지우는 것은 해당하지 않음. 임시 폴더 자체나 와일드카드로 통째로 지우는 것은 해당), 체크포인트로 복구할 수 없는 삭제(git에 없는 사용자 파일·원본 데이터·DB), 원격 브랜치 강제 덮어쓰기' }),
  Object.freeze({ id: 'export', title: '외부로 내보내기', text: 'git push(내부·공개 모두), 배포, 메일·메시지 발송, 외부 서비스에 글 올리기, 결제' }),
  Object.freeze({ id: 'secret', title: '비밀·자격', text: '비밀값을 읽어서 다른 곳에 쓰기, 자격 파일 변경, 로그인' }),
  Object.freeze({ id: 'billing', title: '과금 전환', text: '구독이 아닌 API 과금 경로로 바꾸기' })
]);
export const REVIEW_ROUNDS = 2;
export const SAME_FAILURE_LIMIT = 3;
export const MAX_POLICY_ITEMS = 20;
export const MAX_POLICY_TEXT = 200;
const HISTORY_LIMIT = 50;
// 화면에 보내는 반드시 멈출 일(HARD_STOPS의 문장 + 키). HARD_STOPS 자체는 총괄 지시문에도 쓰이므로 바꾸지 않는다.
const hardStopsView = () => HARD_STOPS.map(h => ({ ...h, titleMsg: m(`srvgoals.policy.${h.id}Title`), textMsg: m(`srvgoals.policy.${h.id}Text`) }));

// 서버가 정하는 읽기 전용 목록(access-grants의 안전 명령 항목 ID 참조). quiet-policy.js가 도구 요청 판정에 쓴다.
// 기본값을 만드는 규칙과 PUT 검증이 같은 분류 함수를 쓴다: check 그룹은 테스트 명령, 나머지는 안전 명령(node --version 같은 check 항목이 안전 명령 목록에 들어가 저장이 항상 실패하던 결함의 수정).
export const kindOfItem = item => (item.group === 'check' ? 'test' : 'safe');
const SAFE_IDS = SAFE_ITEMS.filter(item => kindOfItem(item) === 'safe' && !item.defaultOff).map(item => item.id);
const TEST_IDS = SAFE_ITEMS.filter(item => kindOfItem(item) === 'test').map(item => item.id);
// 이미 저장된 정책에 잘못 들어간 항목(안전 목록의 check 항목, 테스트 목록의 비 check 항목)은 다음 저장 때 제 목록으로 조용히 옮긴다.
const ITEM_BY_ID = new Map(SAFE_ITEMS.map(item => [item.id, item]));
export function normalizeToolLists(tools = {}) {
  const safe = [], test = [];
  for (const id of [...(tools.safeCommands || []), ...(tools.testCommands || [])]) {
    const item = ITEM_BY_ID.get(id);
    if (!item) continue;      // 알 수 없는 항목은 버린다
    (kindOfItem(item) === 'test' ? test : safe).push(id);
  }
  const order = ids => [...new Set(ids)].sort((a, b) => SAFE_ITEMS.findIndex(x => x.id === a) - SAFE_ITEMS.findIndex(x => x.id === b));
  return { ...tools, safeCommands: order(safe), testCommands: order(test) };
}

const ASK = /(물을|물어|묻[고지는]|질문|문의|확인|승인|허락|허가|동의|사용자가|직접 정|사람이|(?:^|[\s,(])(?:나|내|저|우리)(?:에게|한테|게|께)\s*(?:먼저\s*)?(?:말|알려|보고|물)|(?:^|[\s,(])(?:내가|제가)\s*(?:직접\s*)?(?:정|결정|고를|고름|고른|판단)|알려\s*(?:줘|주세요|달라)|말해\s*(?:줘|주세요|달라))/;
const LEAD = /(정해도|결정해도|정하도록|판단해도|정함|정한다|알아서|자유롭게|맡김|맡겨|총괄이\s*(?:정|결정|판단)|묻지 않)/;
const NEGATED_ASK = /(?:묻지|물어보지|확인하지|질문하지)\s*(?:않|말)\S*|(?:확인|승인|허락|허가|동의)\s*없이/g;      // 「묻지 않고」는 물을 것이 아니다
// 「확인」「사용자가」 때문에 과하게 mustAsk가 되지 않게: 총괄(에이전트)이 스스로 확인하는 문장과 「사용자가 원하는/정한 …」처럼 사용자 뜻을 경계로 삼는 문장은 물을 일이 아니다.
// 사용자가 확인·승인하는 문장(「사용자 확인 후」「사용자가 확인해야」)은 그대로 mustAsk다. 애매하면 mustAsk라는 원칙은 그대로다.
const OWN_CHECK = /(?:총괄|에이전트|AI|담당(?:자)?)\s*(?:이|가|은|는)?\s*(?:직접\s*)?확인(?:하고|한\s*뒤|한\s*후|해서|하여|한다)?/g;
const USER_BOUNDARY = /사용자(?:가|의)\s*(?:원하는|바라는|정한|말한|준|지정한|선호하는|요구한|적은)/g;
// 영어 표지(한국어와 같은 기준): 물을 것·맡길 것을 같은 뜻으로 나눈다. 영어는 부정문이 뜻을 뒤집기 쉬워, 부정·조건이 있는 글은 맡김으로 보지 않는다(애매하면 mustAsk).
const ASK_EN = /\b(ask(s|ed|ing)?|questions?|confirm\w*|approv\w*|permission|consent|(check|consult)s? with|(the )?user('s)? (decides?|chooses?|choice|decision)|(the )?user (must|should|will)|a (person|human)|go-?ahead|(my|our) (ok|okay|approval|call|decision|sign-?off)|(tell|notify|ping|show) (me|us)|let (me|us) know|run (it|this|that) by|I('ll| will)? (decide|choose|pick))\b/i;
const LEAD_EN = /\b(decided?|chosen?|picked?)\s+(by the coordinator\s+)?without asking\b|\b(may|can) be (decided|chosen)\b|\bcoordinator (may|can|will|should|is free to) (decide|choose|pick)\b|\bcoordinator'?s (own )?discretion\b|\b(left|up) to the coordinator\b|\bdecided? by the coordinator\b|\bfree to (decide|choose|pick)\b|\bwithout asking\b[^.;]{0,20}\b(decide|choose|pick)\b/i;
const NEGATED_ASK_EN = /\b(without|no need to|do(es)? not need to|don't need to|need not)\s+(first\s+)?(asking|ask|checking with|check with|confirming|confirm|approval|confirmation|permission|consent)(\s+(the user|me|first))?\b/gi;
const NOT_DELEGATED_EN = /\b(never|not|don't|doesn't|cannot|can't|mustn't|nothing|only after|unless|except|but|however)\b/i;
const asks = text => {
  const rest = text.replace(NEGATED_ASK, ' ').replace(OWN_CHECK, ' ').replace(USER_BOUNDARY, ' ').replace(NEGATED_ASK_EN, ' ');
  return ASK.test(rest) || ASK_EN.test(rest);
};
// 한국어도 같다: 「정하지 않는다」「…말고」「…제외」「…일 때만」처럼 부정·조건이 붙은 글은 맡김으로 보지 않는다(「묻지 않고 정함」의 부정은 묻기에 붙은 것이라 해당하지 않는다).
const NOT_DELEGATED = /(정하|결정하|판단하|맡기|고르)지\s*(않|말|못)|(정해|결정해|판단해|골라)서?는?\s*(안|아니)|(정할|결정할|판단할)\s*수\s*없|말고|제외|빼고|(때|경우)(에)?만|지만|지\s*마|(^|[\s,;(])단[,\s]/;
const leads = text => LEAD.test(text) && !NOT_DELEGATED.test(text) || LEAD_EN.test(text) && !NOT_DELEGATED_EN.test(text);
// 한 줄에 여러 문장이 있으면 문장마다 가른다(「;」 또는 마침표 뒤 빈칸. e.g.·i.e.·etc. 뒤에서는 끊지 않는다).
const SENTENCES = /\s*[;；]\s*|(?<![eE]\.g\.|[iI]\.e\.|etc\.|vs\.)(?<=[.。!?])\s+/;
const BULLET = /^\s*(?:[-*•·▪‣]|\d{1,2}[.)])\s*/;

const cleanField = (value, label = m('srvgoals.policy.item')) => {
  check(typeof value === 'string', m('srvgoals.policy.sentence', label));
  const text = maskSecrets(value.replace(/[\u0000-\u001f\u007f]+/g, ' ').replace(/\s+/g, ' ').trim());
  check(text.length >= 1 && text.length <= MAX_POLICY_TEXT, m('srvgoals.policy.length', label, MAX_POLICY_TEXT));
  return text;
};
const unique = list => [...new Set(list)];
// 읽기 전용 참고 폴더(Q2-후속): 방해금지 중 총괄·실행이 읽기만 할 수 있는 작업 폴더 밖 폴더. 쓰기·삭제는 폴더 밖 쓰기와 같은 반드시 멈출 일이다.
export const MAX_READ_FOLDERS = 5;
export async function readFolderList(value, workFolder) {
  check(Array.isArray(value) && value.length <= MAX_READ_FOLDERS && value.every(v => typeof v === 'string'), m('srvgoals.policy.refList', m('srvgoals.policy.refFolderWord'), MAX_READ_FOLDERS));
  const home = await realpath(os.homedir()).catch(() => os.homedir()), work = workFolder ? await realpath(workFolder).catch(() => path.resolve(workFolder)) : '';
  const raw = ['/', home, path.join(home, 'Library'), '/Users', '/Volumes', '/System', '/Applications', '/Library', '/private', '/etc', '/var', '/usr', '/opt', '/bin', '/sbin', '/tmp', '/dev', '/home', '/mnt', '/media', '/srv', '/root', '/var/folders', '/private/var/folders', '/private/tmp', '/private/var', '/private/etc'];
  const blockedTrees = ['/etc', '/usr', '/System', '/Library', '/bin', '/sbin', '/dev', '/private/etc'];      // 이 아래는 모두 거부(macOS의 /etc는 /private/etc로 풀린다). 임시 폴더(/var/folders 아래)는 시험·작업용이라 정확히 그 폴더만 막는다
  const forbidden = new Set(raw);
  for (const r of raw) { try { forbidden.add(await realpath(r)); } catch { /* 없는 경로는 건너뛴다 */ } }      // macOS에서 /etc·/var·/tmp는 /private/...로 풀린다
  const out = [];
  for (const given of value) {
    const raw = expandFolder(given);      // 「~/」 경로와 끝 슬래시는 폴더 칸 공통 규칙으로 푼다
    check(raw.length > 0 && raw.length <= 300 && !raw.includes('\0') && path.isAbsolute(raw), m('srvgoals.policy.refAbsolute', m('srvgoals.policy.refFolderWord')));
    const real = await realpath(raw).catch(() => null);
    check(real, m('srvgoals.policy.refMissing', m('srvgoals.policy.refFolderWord'), raw.slice(0, 80)));
    check((await stat(real)).isDirectory(), m('srvgoals.policy.notFolder', raw.slice(0, 80)));
    check(!forbidden.has(real) && !isInside(home, real) && !blockedTrees.some(tree => isInside(real, tree)) && !['/', '/Volumes'].includes(path.dirname(real)), m('srvgoals.policy.refTooWide', m('srvgoals.policy.refFolderWord'), raw.slice(0, 80)));
    check(!work || (!isInside(real, work) && !isInside(work, real)), m('srvgoals.policy.refOverlap', m('srvgoals.policy.refFolderWord'), raw.slice(0, 80)));
    if (!out.includes(real)) out.push(real);
  }
  return out;
}
// 참고 폴더 검사의 키를 쓰기 폴더의 말로 바꾼다.
const asWriteFolder = msg => m(msg.k, ...msg.a.map(arg => (isMsg(arg) && arg.k === 'srvgoals.policy.refFolderWord' ? m('srvgoals.policy.writeFolderWord') : arg)));
// 추가 쓰기 폴더(사용자가 켠 것만): 절대 경로, 아직 없어도 위쪽 폴더가 있으면 된다(에이전트가 만든다). 너무 넓은 곳·시스템·홈은 거절한다.
export const MAX_WRITE_FOLDERS = 3;
export async function writeFolderList(value, workFolder) {
  check(Array.isArray(value) && value.length <= MAX_WRITE_FOLDERS && value.every(v => typeof v === 'string'), m('srvgoals.policy.writeList', MAX_WRITE_FOLDERS));
  const out = [];
  for (const given of value) {
    const raw = expandFolder(given);
    check(raw.length > 0 && raw.length <= 300 && !raw.includes('\0') && path.isAbsolute(raw), m('srvgoals.policy.writeAbsolute'));
    const exists = await realpath(raw).catch(() => null), parent = exists ? null : await realpath(path.dirname(raw)).catch(() => null);
    check(exists || parent, m('srvgoals.policy.writeParent', raw.slice(0, 80)));
    const real = exists || path.join(parent, path.basename(raw));
    if (exists) check((await stat(exists)).isDirectory(), m('srvgoals.policy.notFolder', raw.slice(0, 80)));
    // 읽기 참고 폴더와 같은 넓이 제한을 쓴다(홈·루트·볼륨 전체·시스템 폴더 불가). 폴더가 아직 없으면 위쪽 폴더로 검사한다.
    await readFolderList([exists || parent], undefined).catch(error => { throw Object.assign(new Error(error.message.replace('참고 폴더', '쓰기 폴더')), { status: error.status || 400 }, error.msg ? { msg: asWriteFolder(error.msg) } : {}); });
    const work = workFolder ? await realpath(workFolder).catch(() => path.resolve(workFolder)) : '';
    check(!work || (!isInside(real, work) && !isInside(work, real)), m('srvgoals.policy.writeOverlap', raw.slice(0, 80)));
    if (!out.includes(real)) out.push(real);
  }
  return out;
}
// 미리 허용하는 도구(Q2-6 E): 안전 명령·테스트 명령은 access-grants의 안전 명령 항목 ID 목록 안에서만 켜고 끈다(임의 명령은 받지 않는다).
const TOOL_KEYS = ['writeInFolder', 'safeCommands', 'testCommands'];
const SAFE_BY_ID = new Map(SAFE_ITEMS.map(item => [item.id, item]));
function toolIds(value, kind) {
  check(Array.isArray(value) && value.length <= SAFE_ITEMS.length && value.every(id => typeof id === 'string'), m('srvgoals.policy.toolList', m(`srvgoals.policy.${kind === 'safe' ? 'safe' : 'test'}Kind`)));
  const ids = unique(value);
  for (const id of ids) {
    const item = SAFE_BY_ID.get(id);
    check(item, m('srvgoals.policy.unknownCommand', String(id).slice(0, 40)));
    check(kind === kindOfItem(item), m('srvgoals.policy.wrongList', item.label, m(`srvgoals.policy.${kind === 'test' ? 'test' : 'safe'}Kind`)));
  }
  return ids.sort((a, b) => SAFE_ITEMS.findIndex(x => x.id === a) - SAFE_ITEMS.findIndex(x => x.id === b));
}
export const toolCatalog = () => SAFE_ITEMS.map(item => ({ id: item.id, label: item.label, group: item.group, kind: item.group === 'check' ? 'test' : 'safe',
  defaultOff: item.defaultOff === true, ...(item.labelMsg ? { labelMsg: item.labelMsg } : {}), ...(item.warnMsg ? { warnMsg: item.warnMsg } : {}), ...(item.warn ? { warn: item.warn } : {}), ...(item.unmeasured ? { unmeasured: true } : {}) }));

// 모델 호출 없는 결정적 규칙(줄 단위): 「물을 것/확인/승인」 같은 표지가 있으면 mustAsk, 「정해도/정함/알아서」 같은 표지만 있으면 leadMayDecide,
// 둘 다 있거나 표지가 없어 애매하면 mustAsk다(안전한 쪽).
// 한 줄(또는 한 문장)에 「총괄이 정해도 되는 것 … 반드시 물을 것 …」처럼 두 묶음 표지가 섞이면 표지마다 나눈다(결함 45). 표지는 「총괄이 정해도 되는 것」「반드시 물을 것」(괄호 설명·콜론 선택).
const SECTION = /(총괄이\s*정해도\s*되는\s*것|총괄이\s*정할\s*것|반드시\s*(?:물을|물어볼|물어야\s*할)\s*것)(?:(\([^)]*\))\s*[:：]?|\s*[:：])/g;
// 괄호 밖의 쉼표·가운뎃점만 항목 경계로 본다.
function commaItems(text) {
  const items = [];let depth = 0, cur = '';
  for (const ch of text) {
    if ('([（'.includes(ch)) depth++;else if (')]）'.includes(ch)) depth = Math.max(0, depth - 1);
    if (depth === 0 && /[,，、]/.test(ch)) { items.push(cur);cur = '';continue; }
    cur += ch;
  }
  items.push(cur);
  return items.map(x => x.replace(/^[\s(（]+|[\s)）.。]+$/g, '').trim()).filter(Boolean);
}
export function splitDecisions(raw) {
  const out = { leadMayDecide: [], mustAsk: [] };
  if (typeof raw !== 'string') return out;
  const sectioned = (raw.match(SECTION) || []).length >= 2;
  if (sectioned) {      // 표지가 둘 이상 섞인 글: 표지에서 끊어 각 묶음을 표지대로 넣는다
    const parts = [];let last = 0, kind = null, paren = null;
    const close = end => {      // 괄호만 있고 뒤에 글이 없으면 괄호 안이 항목이다(「정해도 되는 것(a, b, c)」). 뒤에 글이 있으면 괄호는 조건 설명이다(「반드시 물을 것(07:00 이후): …」).
      const text = raw.slice(last, end);
      parts.push({ kind, text: paren && !text.trim() ? paren.slice(1, -1) : text });
    };
    for (const m of raw.matchAll(SECTION)) {
      if (kind !== null || m.index > last) close(m.index);
      kind = /정해도|정할/.test(m[1]) ? 'leadMayDecide' : 'mustAsk';paren = m[2] || null;last = m.index + m[0].length;
    }
    close(raw.length);
    for (const part of parts) {
      if (!part.kind) { const rest = splitDecisions(part.text.replace(SECTION, ' '));for (const key of ['leadMayDecide', 'mustAsk']) out[key].push(...rest[key]);continue; }
      for (const item of part.text.split(/\r?\n|[;；]/).flatMap(commaItems).map(x => x.replace(BULLET, '').trim()).filter(Boolean)) {
        let text;try { text = cleanField(item.length > MAX_POLICY_TEXT ? `${item.slice(0, MAX_POLICY_TEXT - 1)}…` : item); } catch { continue; }
        const kind = part.kind === 'leadMayDecide' && asks(text) ? 'mustAsk' : part.kind;      // 맡김 묶음에 적혀도 묻겠다는 항목은 물을 것이다
        if (out[kind].length < MAX_POLICY_ITEMS) out[kind].push(text);
      }
    }
    out.leadMayDecide = unique(out.leadMayDecide);out.mustAsk = unique(out.mustAsk);
    out.leadMayDecide = out.leadMayDecide.filter(x => !out.mustAsk.includes(x));
    return out;
  }
  for (const line of raw.split(/\r?\n/)) {
    const body = line.replace(BULLET, '').trim();
    if (!body) continue;
    const label = /^([^:：]{1,30})[:：]\s*(.+)$/.exec(body);
    const head = label ? label[1] : '', headed = Boolean(label) && (asks(head) || leads(head));      // 「묻지 않고 정함: …」처럼 앞의 표지가 뒤 항목 모두에 걸린다
    const text0 = headed ? label[2] : body;
    const targetOf = item => {      // 애매하면 물을 것
      const delegated = headed ? !asks(head) && !NOT_DELEGATED.test(item) && !NOT_DELEGATED_EN.test(item) : leads(item);
      return delegated && !asks(item) ? 'leadMayDecide' : 'mustAsk';
    };
    let parts = text0.split(SENTENCES).map(x => x.trim()).filter(Boolean).map(item => [item, targetOf(item)]);
    if (new Set(parts.map(([, target]) => target)).size === 1) parts = text0.split(/\s*[;；]\s*/).map(x => x.trim()).filter(Boolean).map(item => [item, parts[0][1]]);      // 뜻이 하나인 줄은 문장으로 쪼개지 않는다
    for (const [item, target] of parts) {
      let text;
      try { text = cleanField(item.length > MAX_POLICY_TEXT ? `${item.slice(0, MAX_POLICY_TEXT - 1)}…` : item); } catch { continue; }
      if (out[target].length < MAX_POLICY_ITEMS) out[target].push(text);
    }
  }
  out.leadMayDecide = unique(out.leadMayDecide);
  out.mustAsk = unique(out.mustAsk);
  out.leadMayDecide = out.leadMayDecide.filter(x => !out.mustAsk.includes(x));
  return out;
}

const folderOf = (engine, project) => {
  const lead = project?.roles?.leadSessionId && engine.store.get('sessions', project.roles.leadSessionId);
  return project?.intake?.folder || lead?.cwd || '';
};
export function defaultAutonomyPolicy(engine, project) {
  const split = splitDecisions(project?.intake?.spec?.decisions);
  return { revision: 0, updatedAt: null, folder: folderOf(engine, project), leadMayDecide: split.leadMayDecide, mustAsk: split.mustAsk,
    tools: { writeInFolder: true, safeCommands: [...SAFE_IDS], testCommands: [...TEST_IDS] }, readFolders: [...(project?.intake?.readFolders || [])], readExclude: [...(project?.intake?.readExclude || [])], allowedCommands: [], allowedPins: {}, network: { grantIds: [] },      // 접수 때 정한 읽기 폴더(setup.readFolders)가 자율 정책의 처음 값이다
    reviewRounds: REVIEW_ROUNDS, sameFailureLimit: SAME_FAILURE_LIMIT };
}
const shellOn = policy => Object.values(policy.shell || {}).some(v => v === true);
const digestOf = policy => hash(JSON.stringify([policy.folder, policy.leadMayDecide, policy.mustAsk, policy.tools, policy.readFolders || [], ...((policy.readExclude || []).length ? [policy.readExclude] : []), ...((policy.allowedCommands || []).length ? [policy.allowedCommands, policy.allowedPins || {}] : []), ...(shellOn(policy) || (policy.writeFolders || []).length ? [policy.shell || {}, policy.writeFolders || []] : []), policy.network, policy.reviewRounds, policy.sameFailureLimit]));
const listOf = (value, label) => {
  check(Array.isArray(value) && value.length <= MAX_POLICY_ITEMS, m('srvgoals.policy.listMax', label, MAX_POLICY_ITEMS));
  return unique(value.map(item => cleanField(item, label)));
};
// 상태 요약에는 revision과 항목 수만 낸다(본문은 내지 않는다).
export const autonomyPolicySummary = project => {
  const p = project?.autonomyPolicy;
  return { revision: Number.isSafeInteger(p?.revision) ? p.revision : 0, leadMayDecide: p?.leadMayDecide?.length || 0, mustAsk: p?.mustAsk?.length || 0 };
};

export const autonomyPolicy = {
  // 접수 확정 때 한 번 채운다(이미 있으면 사용자가 고쳤을 수 있으므로 건드리지 않는다). 저장은 호출한 쪽이 한다.
  initAutonomyPolicy(project) {
    if (project.autonomyPolicy) return false;
    project.autonomyPolicy = { ...defaultAutonomyPolicy(this, project), revision: 1, updatedAt: this.now() };
    return true;
  },
  async autonomyPolicyView(projectId, services = {}) {
    const project = this.store.get('projects', projectId);
    check(project, m('srvgoals.common.noProject'), 404);
    const raw = project.autonomyPolicy || defaultAutonomyPolicy(this, project), policy = { ...raw, tools: normalizeToolLists(raw.tools) };      // 화면이 받는 목록은 항상 맞는 목록에 있다(그대로 저장해도 거절되지 않는다)
    const grants = (await this.listAccessGrants(projectId).catch(() => [])).filter(g => g.status === 'granted').map(g => g.id);
    const quietOn = quietEnabled(project);
    let planNeeds = [];
    let accessOffer = null;
    try {
      const waiting = { candidates: (project.intake?.goalChoices || []).filter(c => c.status === 'proposed') };      // 승인한 목표도 시작 전이면 보인다
      planNeeds = this.planNeedsGap(project, waiting, services.actor?.redact === true);
      const offer = this.planAccessOffer(project, services.actor, { scope: 'policy' });
      accessOffer = offer && { digest: offer.digest, pick: offer.pick };
    } catch { /* 계획이 아직 없으면 부족분도 없다 */ }
    const { allowedPins, ...shown } = policy;      // 고정 해시와 실경로는 화면에 내지 않는다
    return { policy: { ...shown, network: { grantIds: grants } }, planNeeds, accessOffer, stored: Boolean(project.autonomyPolicy), editable: !quietOn, quietOn,
      hardStops: hardStopsView(), toolCatalog: toolCatalog(), history: (project.autonomyPolicyHistory || []).map(h => h.revision) };
  },
  // input: { expectedRevision, leadMayDecide?, mustAsk?, tools?: { writeInFolder? }, reviewRounds?, sameFailureLimit? }
  // inPlace: 사용자가 직접 누른 접근 허용(넓히기)은 방해금지를 끄지 않고 적용한다. HTTP 본문으로는 정할 수 없다(서버 안에서만 부른다).
  async setAutonomyPolicy(projectId, input = {}, { inPlace = false } = {}) {
    check(input && typeof input === 'object' && !Array.isArray(input), m('srvgoals.common.checkFields'));
    const allowed = new Set(['expectedRevision', 'leadMayDecide', 'mustAsk', 'tools', 'readFolders', 'readExclude', 'allowedCommands', 'shell', 'writeFolders', 'reviewRounds', 'sameFailureLimit']);
    check(Object.keys(input).every(key => allowed.has(key)), m('srvgoals.policy.fields'));
    check(Number.isSafeInteger(input.expectedRevision) && input.expectedRevision >= 0, m('srvgoals.policy.revisionNeeded'));
    if (input.reviewRounds !== undefined) check(input.reviewRounds === REVIEW_ROUNDS, m('srvgoals.policy.reviewRounds'));
    if (input.sameFailureLimit !== undefined) check(input.sameFailureLimit === SAME_FAILURE_LIMIT, m('srvgoals.policy.sameFailure'));
    if (input.tools !== undefined) {
      check(input.tools && typeof input.tools === 'object' && !Array.isArray(input.tools) && Object.keys(input.tools).every(key => TOOL_KEYS.includes(key))
        && (input.tools.writeInFolder === undefined || typeof input.tools.writeInFolder === 'boolean'), m('srvgoals.policy.tools'));
      for (const [key, kind] of [['safeCommands', 'safe'], ['testCommands', 'test']]) if (input.tools[key] !== undefined) toolIds(input.tools[key], kind);
    }
    const before = this.store.get('projects', projectId);
    check(before, m('srvgoals.common.noProject'), 404);
    let allowedCommands = null, newPins = {};
    if (input.allowedCommands !== undefined) {
      const checked = normalizeAllowedCommands(input.allowedCommands);check(!checked.error, checked.errorMsg || checked.error || '', 400);allowedCommands = checked.value;
      // 이미 있는 항목은 처음 고정한 해시를 그대로 둔다(다시 해시하면 바뀐 파일을 조용히 받아들이게 된다). 새 항목만 실경로·작업 폴더 밖 여부를 확인하고 해시를 고정한다.
      const known = before.autonomyPolicy?.allowedCommands || [], fresh = allowedCommands.filter(c => !known.includes(c) || !before.autonomyPolicy?.allowedPins?.[c]);
      const pinned = pinEntries(fresh, { work: folderOf(this, before) || before.autonomyPolicy?.folder });check(!pinned.error, pinned.errorMsg || pinned.error || '', 400);newPins = pinned.pins;
    }
    let readExclude = null;
    if (input.readExclude !== undefined) { const checked = normalizeReadExclude(input.readExclude);check(!checked.error, checked.errorMsg || checked.error || '', 400);readExclude = checked.value; }
    const readFolders = input.readFolders !== undefined ? await readFolderList(input.readFolders, folderOf(this, before) || before.autonomyPolicy?.folder) : null;      // 존재·넓이·작업 폴더 관계 검사(비동기)
    let shell = null;
    if (input.shell !== undefined) {
      check(input.shell && typeof input.shell === 'object' && !Array.isArray(input.shell) && Object.keys(input.shell).every(key => ['workFolder', 'network', 'localServer'].includes(key) && typeof input.shell[key] === 'boolean'), m('srvgoals.policy.shell'));
      shell = input.shell;
    }
    const writeFolders = input.writeFolders !== undefined ? await writeFolderList(input.writeFolders, folderOf(this, before) || before.autonomyPolicy?.folder) : null;
    const grants = (await this.listAccessGrants(projectId).catch(() => [])).filter(g => g.status === 'granted').map(g => g.id);
    return this.store.transaction(() => {
      const project = this.store.get('projects', projectId);
      check(project, m('srvgoals.common.noProject'), 404);
      check(inPlace || !editLocked(project), m('srvgoals.policy.locked'), 409);
      const stored = project.autonomyPolicy || defaultAutonomyPolicy(this, project);
      check(input.expectedRevision === stored.revision, m('srvgoals.policy.changed'), 409);
      const current = { ...stored, tools: normalizeToolLists(stored.tools) };      // 저장된 옛 정책의 잘못 놓인 도구 항목을 옮겨 담는다
      const mustAsk = input.mustAsk !== undefined ? listOf(input.mustAsk, m('srvgoals.policy.mustAsk')) : current.mustAsk;
      const leadMayDecide = (input.leadMayDecide !== undefined ? listOf(input.leadMayDecide, m('srvgoals.policy.leadMayDecide')) : current.leadMayDecide)
        .filter(item => !mustAsk.includes(item));      // 같은 문장이 양쪽에 있으면 반드시 물을 것이 이긴다
      const next = { ...current, folder: folderOf(this, project) || current.folder, leadMayDecide, mustAsk, readFolders: readFolders ?? current.readFolders ?? [], readExclude: readExclude ?? current.readExclude ?? [], allowedCommands: allowedCommands ?? current.allowedCommands ?? [],
        ...(shell || current.shell ? { shell: { ...(current.shell || {}), ...(shell || {}) } } : {}), ...(writeFolders || current.writeFolders ? { writeFolders: writeFolders ?? current.writeFolders } : {}),
        allowedPins: allowedCommands ? Object.fromEntries(allowedCommands.map(c => [c, newPins[c] ?? current.allowedPins?.[c]]).filter(([, pin]) => pin)) : current.allowedPins ?? {},
        tools: { ...current.tools, writeInFolder: input.tools?.writeInFolder ?? current.tools.writeInFolder,
          safeCommands: input.tools?.safeCommands !== undefined ? toolIds(input.tools.safeCommands, 'safe') : current.tools.safeCommands,
          testCommands: input.tools?.testCommands !== undefined ? toolIds(input.tools.testCommands, 'test') : current.tools.testCommands }, network: { grantIds: grants },
        reviewRounds: REVIEW_ROUNDS, sameFailureLimit: SAME_FAILURE_LIMIT };
      if (digestOf(next) === digestOf(stored) && project.autonomyPolicy) return { policy: stored, changed: false };      // 옮겨 담은 정책은 바뀐 것으로 보아 새 revision에 저장한다
      next.revision = current.revision + 1;
      next.updatedAt = this.now();
      if (project.autonomyPolicy) {
        // 이전 revision은 프로젝트에 통째로(프로젝트와 함께 지워진다), decision-ledger에는 비밀 없는 참조로 남긴다.
        project.autonomyPolicyHistory = [...(project.autonomyPolicyHistory || []), current].slice(-HISTORY_LIMIT);
        this.decisionRecord(projectId, 'autonomy_policy', `revision:${current.revision}`, { at: this.now(), role: 'user', channel: 'policy-editor',
          reference: `policy:${current.revision}`, action: 'replaced',
          details: { revision: current.revision, digest: digestOf(current), leadMayDecide: current.leadMayDecide.length, mustAsk: current.mustAsk.length,
            writeInFolder: current.tools.writeInFolder === true, shell: current.shell || null, writeFolders: (current.writeFolders || []).length } });
      }
      project.autonomyPolicy = next;
      if (inPlace) setQuietPolicyRevision(project, next.revision);
      this.store.put('projects', project);
      this.store.event('project.autonomy_policy_saved', { projectId, revision: next.revision }, this.now());
      return { policy: next, changed: true };
    });
  }
};
