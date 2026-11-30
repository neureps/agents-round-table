// 영어 용어와 대문자 규칙(docs/I18N.md 8절, 총괄 검토 2026-11-27). test/i18n-catalog.test.js가 en 카탈로그에 적용한다.
// 대문자로 고정: 역할 이름과 기능 이름만.
export const PROPER = Object.freeze(['Coordinator', 'Worker', 'Reviewer', 'Quiet Mode', 'Decision Inbox']);
// 일반 명사: 문장 안에서는 소문자. 문장·제목·버튼의 첫 글자만 영어 규칙대로 대문자.
// 자동 진행 기능의 이름은 「Auto-run」 하나다.
export const COMMON = Object.freeze(['goal', 'project', 'agent', 'work folder', 'read folder', 'excluded path', 'hard stop', 'allow once', 'provisionally complete']);
// 제품 이름처럼 대문자가 맞는 말(검사 전에 지운다).
// 마지막 두 개는 따옴표 안에 그대로 쓰는 버튼·카드 이름이다.
export const NAMES = Object.freeze(['Agents of the Round Table', 'Agents screen', 'Allow once and continue', 'Hard stop · waiting for your OK']);
// 예외 목록: 금지어가 꼭 필요한 키. FORBIDDEN 항목의 셋째 값으로 붙인다(그 규칙만 건너뛴다).
// 채팅에 붙여 넣는 등록 지시문: 에이전트가 JSON의 nativeId에 실제 UUID를 넣어야 하므로 기술 이름을 그대로 쓴다.
const REGISTER_PROMPT = Object.freeze(['agents.register.nativeIdSlot', 'agents.register.promptIntro', 'agents.register.promptOutro']);
// 비밀번호 로그인 설정: 평문 비밀번호를 해시로 바꿔 저장한다는 보안 설명이라 hash가 필요하다.
const PASSWORD_HASH = Object.freeze(['settings.login.users', 'settings.login.converted', 'srvother.ext.plaintextRemains']);
// 「이전 결정 목록」은 결정함(Decision Inbox)이 아니라 지난 결정의 실제 목록이다(검토 2026-11-27).
const EARLIER_DECISIONS = Object.freeze(['srvdevices.relay.checkPrevious']);
// 같은 뜻에 다른 낱말을 쓰지 않는다.
export const FORBIDDEN = Object.freeze([
  [/\bLead\b/i, 'Coordinator'], [/\bPlanner\b/i, 'Coordinator'], [/\bExecutor\b/i, 'Worker'], [/\bChecker\b/i, 'Reviewer'],
  [/do not disturb|\bDND\b/i, 'Quiet Mode'], [/decision (box|queue)/i, 'Decision Inbox'], [/allow one[- ]time/i, 'allow once'],
  [/working (directory|folder)|work directory/i, 'work folder'], [/\bbot\b/i, 'agent'],
  // 총괄 검토(2026-11-27): 같은 뜻에는 한 낱말. 서버 문구도 같은 말을 쓴다.
  [/handoff memo/i, 'handoff note'], [/auto-run( CLI)? agent|automatic agent/i, 'automated CLI agent'], [/\bdone conditions?\b/i, 'completion criterion / criteria'],
  [/verification command/i, 'check command'], [/\bID and password\b/i, 'username and password'], [/\bdecision list\b/i, 'Decision Inbox', EARLIER_DECISIONS], [/\bremote devices?\b/i, 'linked device'],
  [/\bowning device\b/i, 'the device that owns the work'], [/\bjoin (information|credentials)\b/i, 'join data'], [/\bat this device\b/i, 'on this device'], [/\bapproved booking|booking is (already )?approved/i, 'granted'], [/\bthe supervisor\b/i, 'Roundtable'], [/\bplanning side\b|\bplanner and WSL\b/i, 'no internal workflow wording'], [/(?<!\bgit |\bWeb )\bpush(es)?\b/i, 'notification (alone, "push" reads as git push; git push and Web Push are fine)'], [/auto[- ]?pilot|\bautorun\b|\bauto run\b|auto[- ]progress/i, 'Auto-run'],
  // 공개 전 검토(2026-11-27) 1: 개발 내부 정보는 사용자 글에 쓰지 않는다. 자세한 내용은 기록에 남기고 화면에는 쉬운 말로 쓴다.
  [/\bgeneration\b|\bepoch\b|\bcursor\b/i, 'plain words (period, earlier registration, earlier connection, list position)'],
  [/native ?ID\b|\bconversation ID\b/i, 'session ID', REGISTER_PROMPT], [/\bUUIDs?\b/i, 'session ID or conversation', REGISTER_PROMPT],
  [/\bmanifest\b/i, 'contents list'], [/\bhash(es|ed)?\b/i, 'plain words (changed, does not match)', PASSWORD_HASH], [/\brow count\b/i, 'contents list'],
  [/\btransaction\b|\bsynchronous\b/i, 'Internal error. See the server log.'], [/Quiet Mode v1\b/i, 'a Quiet Mode update'],
  [/\bdecision loop\b|\bcode checks\b|\bcheck token\b|\bapp-server\b/i, 'plain words (Roundtable checks, same session)'], [/\bdurationMs\b|access-grants\.json/i, 'no field names or data file paths'],
  // 검토 2: 사용자에게 delivery는 request다(동사는 send).
  [/\b(un)?deliver(y|ies|ed|s|ing)?\b/i, 'request / send'], [/\buncertain requests?\b/i, 'a request with an unknown result'],
  // 검토 4: 용어. 명령 이름(codex login, claude auth login)과 파일 이름(login.json)의 login은 그대로 쓴다.
  [/\bintakes?\b|\brequest (setup|Coordinator)\b/i, 'setup / setup Coordinator'],
  [/(?<!\bcodex |\bclaude auth )\blogins?\b(?!\.json)|\blogged[ -]?(in|out)\b|(?<!\bserver |\.)\blog(ging)? (in|out)\b/i, 'sign in / sign-in'],
  [/\bjoined devices?\b|\bdevices? that (already )?joined\b/i, 'linked device'], [/\bhandoff summar(y|ies)\b/i, 'handoff note'], [/\bwork mode\b|\bhow to work\b|\bway of working\b/i, 'team setup'],
  [/\bsuggested (first )?goals?\b|\bgoal (suggestions?|proposals?)\b|\bproposals? you skipped\b|\bnew proposals\b/i, 'goal candidate'],
  [/\brefused tools?\b|\btools? (was |were )?refused\b|\baccess refused\b|\bpermission requests? (are |were )?refused\b|\brefuse option\b|\brefusing failed\b/i, 'deny / denied'],
  [/\bmark(ed)? (it |this )?as stopped\b|\bcancel(ling)? the (request|delivery)\b/i, 'discard'], [/\bRedo\b/, 'the button name “Do it again”'],
  [/Stopped: needs you(” card|:| —)/, 'the card name “Hard stop · waiting for your OK”'], [/\b(program|app) is (waiting|shutting)\b|\bwaiting to exit\b/i, 'Roundtable is waiting to shut down.'],
  [/\b(answer|response) connections?\b/i, 'reply connection'], [/(?<!\breasoning )\befforts?\b/i, 'reasoning effort'],
]);
// 문장 중간에 대문자로 쓴 일반 명사를 찾는다. 첫 글자, 문장 끝(. ! ?)·구분 기호(: · | ⚠ — ()) 바로 뒤는 첫 글자로 본다.
export function capitalizedMidSentence(text) {
  const plain = NAMES.reduce((value, name) => value.split(name).join(''), String(text));
  const found = [];
  for (const term of COMMON) {
    const title = term[0].toUpperCase() + term.slice(1);
    for (const m of plain.matchAll(new RegExp(`\\b${title}s?\\b`, 'g'))) {
      const before = plain.slice(0, m.index).replace(/\s+$/, '');
      if (before && !/[.!?:·|⚠—←(\[\/]$/.test(before)) found.push(m[0]);
    }
  }
  return found;
}
