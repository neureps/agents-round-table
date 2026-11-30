// 사용자에게 보이는 글을 「이 과정을 모르는 사람도 무엇을 묻는지 알 수 있게」 쓰는 규칙(사용자 요구 2026-11-25).
//  1) 총괄·리뷰에게 주는 프롬프트에 형식과 금지 규칙을 넣는다(PLAIN_REPORT_RULES).
//  2) 앱이 직접 만드는 결정함 카드 글에서 문서·절 번호·id 같은 모양을 지운다(plainText).
//  3) 접근 요청 카드는 「허용하면 무엇이 가능해지는지 / 허용하지 않으면 어떻게 되는지」로 풀어 쓴다(explainNeed).
import { SHELL_SCOPES } from './quiet/needs.js';
import { projectText } from '../core/reply-language.js';
import { m, isMsg, render } from '../../public/i18n/index.js';

// 목표 제목 규칙(목록·카드·알림에 그대로 보이는 사용자용 제목).
export const TITLE_RULE = '사용자가 목록에서 한눈에 알아보는 제목: 한국어, 약 20자 안, 무엇을 하는지 자연스러운 한국어 어순으로(명사를 거꾸로 쌓지 말 것. 예: 「오류 메시지 한·영 전환」, 「버전 표시 옵션 추가」, 「분류 모델 첫 실측 결과 분석」), 문서·절 번호·파일 이름·영문 약어 금지';
export const TITLE_RULE_EN = 'a title the user can recognize at a glance in a list: English, about 6 words or fewer, saying what the work does in natural word order (for example "Add version flag", "Translate error messages", "Analyze first classifier measurements"); no document or section numbers, file names or abbreviations';
export const titleRule = project => projectText(project, TITLE_RULE, TITLE_RULE_EN);
export const REPORT_FIELDS = Object.freeze(['작업', '목적', '진행 정도', '막힌 점', '결정 필요']);
export const PLAIN_REPORT_RULES = '\n[사용자에게 보이는 글 — 쉬운 말 규칙] 사용자에게 보이는 글(대화 답, 결정 요청, 요약, 아침 보고, 결과 확인 요청, 접근 요청 설명)은 이 과정을 전혀 모르는 사람도 무엇을 묻는지 알 수 있게 쓰세요. '
  + '아래 항목 순서로 쓰고, 해당 없는 항목은 빼세요. '
  + '「작업:」 지금 진행 중인 작업 / 「목적:」 이 작업을 무엇을 위해 하는지 1~2줄 / 「진행 정도:」 현재 단계 · 완료율 · 핵심 수치 / 「막힌 점:」 발견한 문제·병목과 그 원인, 이미 한 조치 / '
  + '「결정 필요:」 무엇을 정해야 하고 왜 필요한지, 당신의 제안과 그렇게 제안하는 이유. '
  + '쓰지 말 것: 문서·절 번호(예: prep/19 §5 #4), 목표·전달·기록 id, 해시, 내부 코드명이나 단계 약칭, 영어 약어·줄임말(꼭 필요하면 처음에 한국어 풀이를 붙이세요). '
  + '근거로 파일이나 번호가 필요하면 글 맨 끝의 「자세히 보기:」 한 줄 안에만 적으세요.';
export const PLAIN_REPORT_RULES_EN = '\n[Text the user reads — plain language rule] Write every text the user reads (chat replies, decision requests, summaries, the morning report, result confirmation requests, access request explanations) so that someone who knows nothing about this process understands what is being asked. '
  + 'Use the items below in this order and leave out those that do not apply. '
  + '"Task:" the work in progress / "Purpose:" what the work is for, in 1–2 lines / "Progress:" current stage, share done, key numbers / "Blocker:" the problem or bottleneck found, its cause and what was already done / '
  + '"Decision needed:" what has to be decided and why, your proposal and the reason for it. '
  + 'Do not use: document or section numbers (such as prep/19 §5 #4), goal, delivery or record ids, hashes, internal code names or stage shorthand, abbreviations (if one is unavoidable, spell it out the first time). '
  + 'If files or numbers are needed as evidence, put them only in one "Details:" line at the very end.';
export const plainReportRules = project => projectText(project, PLAIN_REPORT_RULES, PLAIN_REPORT_RULES_EN);

const ID = /\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/gi;
const SECTION = /\(?\s*(?:prep\/\d+[\w./-]*\s*)?§\s*\d+(?:\.\d+)*(?:\s*[#＃]\s*\d+)?\s*\)?/gi;
const PREP = /\(?\s*\bprep\/\d+[\w./-]*\s*\)?/gi;
// 표시 전용: 문서·절 번호(prep/19 §5 #4)와 UUID 모양 id를 지운다. 저장된 값·id 필드는 건드리지 않는다.
export function plainText(value) {
  if (typeof value !== 'string' || !value) return value;
  return value.replace(/[(（][^)）]*(?:prep\/\d|§)[^)）]*[)）]/gi, ' ').replace(SECTION, ' ').replace(PREP, ' ').replace(ID, '')
    .replace(/\(\s*\)|（\s*）/g, '').replace(/([·—–])\s*(?=[·—–]|$)/gm, ' ')
    .replace(/[ \t]{2,}/g, ' ').replace(/[ \t]+\n/g, '\n').replace(/^[ \t·—–,]+|[ \t·—–,]+$/gm, '').trim();
}
const TEXT_FIELDS = ['title', 'summary', 'detail', 'question', 'why', 'reason', 'recommendation'];
export function plainItem(item) {
  for (const key of TEXT_FIELDS) if (typeof item?.[key] === 'string') {
    item[key] = plainText(item[key]);
    // 걷어 낸 것이 있으면 키 쪽도 같은 규칙을 거치게 감싼다(그래야 화면이 한국어 문장과 같다고 보고 자기 언어로 푼다).
    const msg = item[`${key}Msg`];
    if (isMsg(msg) && render(msg, 'ko') !== item[key] && plainText(render(msg, 'ko')) === item[key]) item[`${key}Msg`] = m('srvcards.plain', msg);
  }
  return item;
}

// 접근 한 건이 무엇을 가능하게 하는지 / 허용하지 않으면 어떻게 되는지(앱이 정한 문장, 에이전트 글이 아니다). 경로·명령 원문은 raw로 따로 줘서 카드의 「자세히 보기」에만 둔다.
// 문장은 「키 + 값」(…Msg 함수)으로 만들고, 같은 이름의 글자 함수는 그 한국어 문장을 돌려준다.
const NEED_WHAT = { readFolder: () => m('srvcards.need.readFolder'), writeFolder: () => m('srvcards.need.writeFolder'), safeCommand: () => m('srvcards.need.safeCommand'), allowedCommand: () => m('srvcards.need.allowedCommand'), network: () => m('srvcards.need.network'), shell: () => m('srvcards.need.shell'), modelCopy: () => m('srvcards.need.modelCopy') };
export const needWhatMsg = need => (NEED_WHAT[need?.kind] || (() => m('srvcards.need.other')))();
export const needWhat = need => String(needWhatMsg(need));
// 셸 범위는 정책의 내부 이름(workFolder 등) 대신 하는 일을 적는다.
const SHELL_NAMES = { workFolder: () => m('srvcards.need.shellWorkFolder'), network: () => m('srvcards.need.shellNetwork'), localServer: () => m('srvcards.need.shellLocalServer') };
export const shellValueMsg = need => (need?.kind === 'shell' ? SHELL_NAMES[need.value]?.() ?? m('srvcards.need.shellOther') : String(need?.value ?? ''));
export const shellValueName = need => String(shellValueMsg(need));
const EXPLAIN = {
  readFolder: () => [m('srvcards.need.allow.readFolder'), m('srvcards.need.deny.readFolder')],
  writeFolder: () => [m('srvcards.need.allow.writeFolder'), m('srvcards.need.deny.writeFolder')],
  safeCommand: () => [m('srvcards.need.allow.safeCommand'), m('srvcards.need.deny.command')],
  allowedCommand: () => [m('srvcards.need.allow.allowedCommand'), m('srvcards.need.deny.command')],
  network: () => [m('srvcards.need.allow.network'), m('srvcards.need.deny.network')],
  shell: value => [SHELL_SCOPES[value] ? m(`srvquiet.shell.${value}`) : m('srvcards.need.allow.shell'), m('srvcards.need.deny.shell')],
  modelCopy: () => [m('srvcards.need.allow.modelCopy'), m('srvcards.need.deny.modelCopy')]
};
function explainNeedMsg(need) {
  const value = String(need?.value ?? '');
  const raw = m('srvcards.need.raw', needWhatMsg(need), shellValueMsg(need), need?.note ? ` (${plainText(String(need.note))})` : '');
  const [allow, deny] = (Object.hasOwn(EXPLAIN, need?.kind) ? EXPLAIN[need.kind] : () => [m('srvcards.need.allow.other'), m('srvcards.need.deny.other')])(value);
  return { raw, allow, deny };
}
export function explainNeed(need) {
  const { raw, allow, deny } = explainNeedMsg(need);
  return { raw: String(raw), allow: String(allow), deny: String(deny) };
}
// 카드 본문: 필요한 권한 → 허용하면 → 허용하지 않으면. 경로·명령 원문과 에이전트가 쓴 이유는 맨 끝 「자세히 보기:」 한 줄에만 둔다.
// 원격 저장소를 바꾸거나 지우는 명령처럼 눈에 띄게 알릴 항목.
export const riskyNeed = need => ['allowedCommand', 'safeCommand'].includes(need?.kind) && /\bgit\s+(?:-\S+\s+)*(push|remote|reset|clean)\b|\brm\b|\bsudo\b|\bcurl\b|\bscp\b|\bssh\b/.test(String(need.value));
// 항목 한 줄: 「폴더 읽기: /경로」 · 위험하면 표시(결함 68: 여러 항목을 한 번에 허용하게 되므로 무엇이 열리는지 목록으로 보인다).
const needLineMsg = need => m('srvcards.need.line', needWhatMsg(need), String(need?.value ?? ''), riskyNeed(need) ? m('srvcards.need.riskyCommand') : '');
export const needLine = need => String(needLineMsg(need));
// 같은 문장은 한 번만(키의 한국어 문장으로 비교한다), 앞에 「· 」를 붙인다.
const bullets = messages => [...new Map(messages.map(x => [String(x), x])).values()].map(x => m('srvcards.need.bullet', x));
const kindNames = list => [...new Map(list.map(e => [needWhat(e.n), needWhatMsg(e.n)])).values()];
export function accessExplanationMsg(needs, reason = '', manual = [], { list: asList = false } = {}) {
  const list = (needs || []).map(n => ({ n, ...explainNeedMsg(n) })), why = plainText(String(reason || '')).trim();
  if (asList && (list.length > 1 || (list.length && manual.length))) {      // 여러 항목: 무엇이 열리는지 종류별 목록으로, 같은 설명은 한 번만
    const order = ['writeFolder', 'readFolder', 'network', 'allowedCommand', 'safeCommand', 'shell', 'modelCopy'], rank = e => (order.indexOf(e.n.kind) + 1 || 99);
    const sorted = [...list].sort((a, b) => rank(a) - rank(b));
    const uniq = key => bullets(sorted.map(e => e[key]));
    const lines = [m('srvcards.need.count', list.length + manual.length), ...sorted.map(e => m('srvcards.need.bullet', needLineMsg(e.n))),
      ...(manual.length ? [m('srvcards.need.manualHead'), ...manual.map(n => m('srvcards.need.bullet', needLineMsg(n)))] : []), m('srvcards.need.ifAllow'), ...uniq('allow'), m('srvcards.need.ifDeny'), ...uniq('deny')];
    if (why) lines.push(m('srvcards.need.detailWhy', why));
    return m('srvcards.lines', ...lines);
  }
  const lines = [m('srvcards.need.kinds', list.length ? m('srvcards.comma', ...kindNames(list)) : m('srvcards.need.other')), m('srvcards.need.ifAllow'), ...list.map(e => m('srvcards.need.bullet', e.allow)), m('srvcards.need.ifDeny'), ...list.map(e => m('srvcards.need.bullet', e.deny))];
  lines.push(m('srvcards.need.detail', m('srvcards.slash', ...list.map(e => e.raw), ...(why ? [m('srvcards.need.why', why)] : []))));
  return m('srvcards.lines', ...lines);
}
export const accessExplanation = (...args) => String(accessExplanationMsg(...args));
// 거절·멈춤 이유를 사용자 말 한 문장으로(명령·경로 원문은 자세히 보기로). 모르는 이유는 첫 구절만 쓰고 경로·명령 같은 부분은 걷어 낸다.
export function plainReasonMsg(reason) {
  const text = String(reason ?? '');
  const table = [[/반드시 멈출 일/, () => m('srvcards.reason.hardStop')], [/접근 부족|정책에 없는 접근|권한 부족|권한이 필요|도구가 거절/, () => m('srvcards.reason.noAccess')], [/같은 실패|연속|반복/, () => m('srvcards.reason.repeated')], [/사용자가 .*(중지|멈)/, () => m('srvcards.reason.userStopped')],
    [/형식/, () => m('srvcards.reason.format')], [/후보 목록에서 빠졌/, () => m('srvcards.reason.dropped')], [/시간|상한|한도/, () => m('srvcards.reason.limit')], [/연결|세션/, () => m('srvcards.reason.connection')]];
  for (const [re, sentence] of table) if (re.test(text)) return sentence();
  const first = plainText(text.split(/[:：]/)[0]).replace(/\S*\/\S*/g, ' ').replace(/[ \t]{2,}/g, ' ').trim();
  return first.length >= 4 ? first : m('srvcards.reason.none');
}
export const plainReason = reason => String(plainReasonMsg(reason));

// 사용자에게 보이는 짧은 제목: 총괄이 목표를 만들 때 준 쉬운 제목(run.title)이 먼저이고, 없으면 원문 첫 줄에서 문서·절 번호, 괄호 속 코드, 파일 이름·경로, 영문 약어와 코드(v4·C3·API-CONTRACT 같은 것)를 걷어 내고 자른다.
export function plainTitle(text, { plain = '', max = 48 } = {}) {
  const cut = value => (value.length > max ? `${value.slice(0, max - 1)}…` : value);
  const given = plainText(String(plain || '')).split('\n')[0].trim();
  if (given) return cut(given);
  const first = String(text ?? '').split('\n')[0];
  // 아래의 걷어 내기는 한국어 문장에 섞인 코드·약어를 위한 것이다. 한글이 없는 영어 제목에 쓰면 rate-limit·API 같은 보통 낱말이 사라진다: 앞 번호만 걷어 낸다.
  if (!/[가-힣]/.test(first)) return cut(plainText(first).replace(/^\s*\d+[.)]\s+/, '').trim() || '이름 없는 작업');
  const cleaned = plainText(first).replace(/[()（）「」『』\[\]]/g, ' ').replace(/\S*\/\S*/g, ' ').replace(/\S+\.(?:m?js|py|md|json|sh|ts|ya?ml|txt|toml|sqlite|log)\b/gi, ' ')
    .replace(/\b[A-Za-z0-9]+(?:-[A-Za-z0-9]+)+\b/g, ' ').replace(/\b[A-Za-z]{1,6}-?\d+[A-Za-z0-9.-]*\b/g, ' ').replace(/(?<![A-Za-z])[A-Za-z](?![A-Za-z가-힣])/g, ' ').replace(/\b[A-Z][A-Z0-9_-]{1,}\b/g, ' ').replace(/\bv\d+(?:\.\d+)*\b/gi, ' ').replace(/\b\d+(?=[을를은는과와이가의에도로]|\s|$)/g, ' ')
    .replace(/^(?:[\s.:)\-·/,]|\d+(?=[\s.:)\-·/,]|$))+/, '').replace(/^(?:[을를은는과와이가의에도로]\s+)+/, '').replace(/[ \t]{2,}/g, ' ').replace(/^[·—–,:\s]+|[·—–,:/\s]+$/g, '').trim();
  // 걷어 낸 뒤 조사만 남거나 4자 미만이면 깨진 문장보다 원문의 첫 구절(번호만 걷어 낸 것)이 낫다.
  const broken = value => value.replace(/\s/g, '').length < 4 || /(?:^|\s)[을를은는이가과와의에도로](?=\s|$)/.test(value);
  if (!cleaned || broken(cleaned)) return cut(firstPhrase(first).replace(/\b[A-Za-z]{1,4}\d+[A-Za-z0-9.-]*\b/g, ' ').replace(/[ \t]{2,}/g, ' ').trim() || '이름 없는 작업');
  return cut(cleaned);
}
// 원문 첫 구절: 문서·절 번호만 걷어 내고 쉼표·줄표·괄호 앞까지(자르지 않고 그대로).
export function firstPhrase(text) {
  const clean = plainText(String(text ?? '').split('\n')[0]);
  const head = clean.split(/\s[—–-]\s|[,，;；:：(（]/)[0].trim();
  return head.length >= 2 ? head : clean.trim();
}
// 목표의 사용자용 제목(어디서나 같은 규칙).
export const runTitle = run => plainTitle(run?.goal, { plain: run?.title });
// 사용자가 「7번 목표」처럼 부르는 번호가 붙은 제목(프로젝트 안에서 만든 순서, run.seq). 번호가 없으면 제목만.
export const numberedTitle = run => (run?.seq ? `${run.seq}. ` : '') + runTitle(run);

// 접근 카드 본문(결함 71): 앱이 더해 줄 수 있는 항목(체크해 고름)과 직접 처리할 항목, 참고 안내를 나눠 보인다. 계획은 access-card.js의 accessCardPlan이 만든다.
export function accessCardMsg(plan, reason = '') {      // reason: 글자 또는 m()
  const { pick, info, left } = plan, why = isMsg(reason) ? m('srvcards.plain', reason) : plainText(String(reason || '')).trim(), count = pick.length + left.length;
  const order = ['writeFolder', 'readFolder', 'shell', 'allowedCommand', 'safeCommand', 'network', 'modelCopy'], rank = p => (order.indexOf(p.kind) + 1 || 99);
  const sorted = [...pick].sort((a, b) => rank(a) - rank(b));
  const explained = sorted.flatMap(p => p.expands.map(explainNeedMsg));
  const uniq = key => bullets(explained.map(e => e[key]));
  const kept = (row, field) => (isMsg(row[`${field}Msg`]) && render(row[`${field}Msg`], 'ko') === row[field] ? row[`${field}Msg`] : row[field]);
  const what = p => (p.what === needWhat(p) ? needWhatMsg(p) : kept(p, 'what'));
  const lines = [m('srvcards.need.count', count), ...sorted.map(p => m('srvcards.need.pickLine', what(p), kept(p, 'value'), p.risky ? m('srvcards.need.riskyItem') : '')), ...left.map(l => m('srvcards.need.leftLine', needLineMsg(l.n)))];
  if (left.length) lines.push(m('srvcards.need.leftHead'), ...left.map(l => m('srvcards.need.bullet', m('srvcards.concat', `${l.n.value} — `, kept(l, 'why')))));
  if (info.length) lines.push(m('srvcards.need.noteHead'), ...info.map((x, i) => m('srvcards.need.bullet', isMsg(plan.infoMsgs?.[i]) && render(plan.infoMsgs[i], 'ko') === x ? plan.infoMsgs[i] : x)));
  if (pick.length) lines.push(m('srvcards.need.ifAllow'), ...uniq('allow'), m('srvcards.need.ifDeny'), ...uniq('deny'));
  if (left.length || info.length) lines.push(m('srvcards.need.policyHint'));
  if (String(why)) lines.push(m('srvcards.need.detailWhy', why));
  return m('srvcards.lines', ...lines);
}
export const accessCardText = (plan, reason = '') => String(accessCardMsg(plan, reason));
