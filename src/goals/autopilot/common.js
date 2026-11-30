// 자동 진행 모듈들이 함께 쓰는 상수와 순수 함수.
import { clip, newestIds, foldOld, fit } from '../prompt-budget.js';
import { runTitle, titleRule } from '../plain-report.js';
import { inEnglish, projectText, storedText } from '../../core/reply-language.js';
import { workModeEnglish } from '../intake/spec.js';
import { check, id } from '../../core/util.js';
import { executionEnded } from '../states.js';
import { trimTo } from '../../core/text.js';
import { m } from '../../../public/i18n/index.js';
import { kept, msgFields } from '../quiet/labels.js';
import { atHour, wallClock } from '../../core/local-time.js';

export const effectiveAuto = project => project?.autopilot?.mode === 'auto';      // 방해금지는 autopilot을 auto로 두어 진행한다(v2)
// WO-14 자동 진행(autopilot): 프로젝트 모드가 auto이면 접수의 사람이 꼭 필요하지 않은 단계를 서버가 한 걸음씩 대신한다.
// 자동으로 하는 일: 비필수 질문을 총괄 추천으로 채워 보내기 · 필수 질문이 없으면 사양 확정 · 첫 목표 시작 · 목표 연쇄("남은 일 확인" 1회 → 다음 후보).
// 하지 않는 일(새 권한을 만들지 않는다): 필수 질문 답, 접근 허용, 실행 허가, 사용자 확인 완료 승인, 테스트 명령. 그것들은 결정함에 그대로 올라온다.
// 한 번에 한 걸음, 프로젝트마다 직렬. 실패는 멈추고 이유를 남긴다(자동 재전송 없음). 모든 자동 결정은 project.autopilot.log와 이벤트에 값 없이 남는다.


export const AUTOPILOT = Object.freeze({ maxFailures: 3, maxRepeats: 2, nightFrom: 0, nightTo: 7, logKeep: 50, askTimeoutMs: 180000 });

export const MODES = ['auto', 'step'];

// 기본 상한(사용자 결정 2026-10-20): 자동 질문 회차 5 · 자동 시작 목표 3 · 누적 6시간. 닿으면 결정함 「계속할까요」, 승인하면 다시 센다. 프로젝트 설정에서 바꾸거나 끌 수 있다.
export const DEFAULT_BUDGET = Object.freeze({ rounds: 5, goals: 3, minutes: 360 });

export const newAutopilot = (mode, now) => ({ mode: mode === 'step' ? 'step' : 'auto', steps: 0, failures: 0, log: [], stopped: null,
  budget: { ...DEFAULT_BUDGET }, budgetBase: { goals: 0, rounds: 0, at: now } });

export const NEXT_GOALS = 5;

// 제목 비교: 숫자·차수(2차, 두 번째)·구두점을 지운 뒤 같으면 같은 목표로 본다(「업로드 수정 2」 같은 접미 변형도 잡는다).
export const titleKey = text => String(text ?? '').toLowerCase().replace(/[0-9]+\s*(차|번째|회|(?:st|nd|rd|th)\b)?/g, ' ').replace(/[^\p{L}]+/gu, ' ').trim();

// 서버가 도는 컴퓨터의 지역 시간 밤 00–07시: 새 자동 목표를 시작하지 않는다(사용자가 자는 시간). ROUNDTABLE_TZ로 덮어쓴다(2026-11-30 전에는 한국 시각 고정).
export const isNight = ms => {
  const { hour } = wallClock(ms);
  return hour >= AUTOPILOT.nightFrom && hour < AUTOPILOT.nightTo;
};
// 이번 밤이 끝나는 시각(지역 시간 07:00). 사람이 밤에 직접 정한 진행(nightPass)은 그때까지만 유효하다.
export const nightEnds = ms => atHour(ms, AUTOPILOT.nightTo);
// 밤 쉼은 앱이 스스로 새 목표를 고르는 일을 막는다. once: 사람이 승인한 계획의 목표 하나만 지금 시작, 아니면 이번 밤 내내.
export const nightPassed = (ap, now, next) => Boolean(ap?.nightPass && now < ap.nightPass.until && (!ap.nightPass.once || next));



// 지금 단계와 다음 개입 지점(순수 함수, 화면용 문구). runs: 이 프로젝트의 목표들.
export function autopilotStage(project, runs = []) {
  const ap = project?.autopilot, intake = project?.intake;
  if (!ap || !intake) return null;
  const view = (stage, next = null) => ({ ...msgFields('stage', stage), ...msgFields('next', next) });
  const say = (name, ...args) => m(`srvquiet.stage.${name}`, ...args);
  if (ap.stopped) return view(say('stopped'), kept(ap.stopped, ap.stopped.hint ? 'hint' : 'reason'));
  if (!effectiveAuto(project)) return view(say('step'), say('stepNext'));
  if (ap.done) return view(say('done'));
  const open = intake.questions.filter(q => q.status === 'open'), blocking = open.filter(q => q.blocking && !q.draft);
  switch (intake.status) {
    case 'setup': return view(say('setup'), say('setupNext'));
    case 'asking': return view(say('asking', intake.round));
    case 'waiting': return view(say('round', intake.round), blocking.length ? say('answer', blocking.length) : say('autoSend'));
    case 'review': case 'confirming': return ap.needsPerson ? view(say('approval'), say('needsPerson', kept(ap.needsPerson, 'reason'))) : view(say('confirming'));
    case 'failed': return view(say('stopped'), say('failedNext'));
    case 'confirmed': break;
    default: return view(say('running'));
  }
  if (ap.waitReason) return view(say('otherStart'), kept(ap, 'waitReason'));
  if (ap.needsPerson) return view(say('approval'), say('needsPerson', kept(ap.needsPerson, 'reason')));
  if (ap.nightHold) return view(say('night'), say('nightNext'));
  const live = runs.find(run => !executionEnded(run.status));
  if (live) {
    const wait = { awaiting_user: 'reviewResult', blocked: 'checkBlock', paused: 'resumePaused' }[live.status] ?? null;
    return view(say('goalRunning', trimTo(runTitle(live), 40)), wait ? say(wait) : null);
  }
  if (ap.asking) return view(say('askingLead'));
  return view(say('nextGoal'));
}


// 남은 일 확인 요청: 전체 사양 계약과 항목·현재 목표·최종 검증 근거를 준다(읽기 전용, 작업하지 않는다). 답은 JSON 한 블록.
// reason은 사용자에게 보일 수 있다: 내부 세션·담당 이름 대신 쉬운 말로 쓰게 한다(결함 61).
export const NEXT_REASON_RULE = '(reason·description은 사용자에게 보일 수 있습니다: 다른 세션·담당자·내부 도구는 이름 대신 「다른 작업 세션」처럼 쉬운 말로 쓰고, 문서·절 번호와 id는 쓰지 마세요.)';
export const NEXT_REASON_RULE_EN = '(reason and description may be shown to the user: refer to other sessions, assignees and internal tools in plain words such as "another work session" instead of by name, and do not write document or section numbers or ids.)';
export const nextReasonRule = project => projectText(project, NEXT_REASON_RULE, NEXT_REASON_RULE_EN);
// 영어 프로젝트: 앱이 저장해 둔 문장(x + xMsg)은 영어로 풀고 키는 뺀다. 한국어 프로젝트의 행은 그대로(같은 객체)다.
const localized = (project, row) => {
  if (!inEnglish(project) || !row || typeof row !== 'object' || Array.isArray(row)) return row;
  const out = { ...row };
  for (const key of Object.keys(row)) if (key.endsWith('Msg') && Object.hasOwn(row, key.slice(0, -3))) { out[key.slice(0, -3)] = storedText(project, row, key.slice(0, -3));delete out[key]; }
  return out;
};
export function nextPrompt(project, runs) {
  const say = (korean, english) => projectText(project, korean, english), local = row => localized(project, row);
  const intake = project.intake, spec = Object.entries(intake.spec || {}).filter(([key]) => intake.sources?.[key]?.lost !== true)
    .map(([key, value]) => `- ${key}: ${String(key === 'workMode' && inEnglish(project) ? workModeEnglish(value) : value)}`).join('\n') || say('(없음)', '(none)');
  // 요청이 상한을 넘지 않게 앱이 결정적으로 줄인다(결함 34와 같은 방식): 최근 목표 6개는 근거까지, 오래된 목표는 제목·상태만. 항목 장부도 끝난(verified·excluded·superseded) 항목은 제목·상태·짧은 설명만, 열린 항목은 설명을 남긴다.
  const cut = clip, recent = newestIds(runs, 6);      // 줄이는 규칙은 prompt-budget.js 한 곳(8번)
  const evidence = foldOld(runs, recent, run => ({ id: run.id, version: run.version, title: run.goal, status: run.status, reason: storedText(project, run, 'reason'),
    criteria: (run.criteria || []).map(c => ({ id: c.id, type: c.type, label: storedText(project, c, 'label'), status: c.status, evidence: local(c.evidence?.at(-1)) || null })) }),
    run => ({ id: run.id, version: run.version, title: cut(String(run.goal || '').split('\n')[0], 120), status: run.status, reason: cut(storedText(project, run, 'reason'), 160), note: say('오래된 목표: 근거는 앱에 있습니다(제목·상태만)', 'Older goal: the evidence is in the app (title and status only)') }));
  const closed = new Set(['verified', 'excluded', 'superseded']);
  const ledger = (project.continuation?.items || []).map(local).map(item => (closed.has(item.status)
    ? { id: item.id, title: cut(item.title, 120), status: item.status, runId: item.runId, description: cut(item.description, 200), reason: cut(item.reason, 200) }
    : { ...item, description: cut(item.description, 1500), verification: cut(JSON.stringify(item.verification ?? ''), 600), approval: undefined, reason: cut(item.reason, 600), exclusion: cut(JSON.stringify(local(item.exclusion) ?? ''), 400) }));
  return fit([say('당신은 이 프로젝트의 총괄입니다. 지금은 작업하지 말고 "남은 일이 있는지"만 판단합니다.',
      'You are the Coordinator of this project. Do not do the work now; only judge whether any work is left.'),
    say('규칙: 1) 확정된 사양과 끝난 목표를 보고, 사양의 목표가 모두 이루어졌으면 done을 true로 하고 reason에 한 줄로 이유를 적습니다.',
      'Rules: 1) Look at the confirmed specification and the finished goals. If everything the specification aims for has been achieved, set done to true and write the reason in one line in reason.'),
    say(`2) 더 할 일이 있으면 done을 false로 하고 다음 목표 1~${NEXT_GOALS}개를 goals에 줍니다(title 120자 이내, description 구체적인 한두 문장). 한 번에 안전하게 수정·검증 가능한 작은 작업이면 1개로, 큰 작업이면 30~60분 내 구현·검증 가능한 완결된 단위로 순서대로 분할합니다. 선택적으로 rationale, verifyCommand, files, autonomy, autonomyReason을 포함할 수 있습니다. 이미 끝났거나 실패한 목표를 반복하지 마세요.`,
      `2) If there is more to do, set done to false and give 1–${NEXT_GOALS} next goals in goals (title within 120 characters, description of one or two concrete sentences). If the work is small enough to change and verify safely in one go, make 1; for large work, split it in order into complete units that can each be implemented and verified within 30–60 minutes. You may optionally include rationale, verifyCommand, files, autonomy and autonomyReason. Do not repeat goals that have already finished or failed.`),
    say('3) 사양에 없는 새 범위를 만들지 않습니다. 접근 허용·권한·테스트 명령은 요청하지 않습니다.',
      '3) Do not create new scope that is not in the specification. Do not ask for access, permissions or test commands.'),
    nextReasonRule(project),
    say('선택적 files는 경로가 확정된 새 소형 문서·로그(각 2MiB 이하)의 작업 폴더 상대경로만 제안합니다. 미정, 첨부 원문, 대형 모델 파일은 생략합니다.',
      'For the optional files, propose only work-folder relative paths of new small documents or logs (2 MiB or less each) whose path is settled. Leave out undecided files, attachment originals and large model files.'),
    say('4) 답은 아래 형식의 JSON 블록 하나만 씁니다(설명 문장 없이).', '4) Answer with only one JSON block in the format below (no explanation text).'), '```json', say('goals의 각 title은 '+titleRule(project)+'.', 'Each title in goals is '+titleRule(project)+'.'), '{"done":false,"reason":"...","goals":[{"title":"...","description":"...","rationale":"...","verifyCommand":"npm test","files":["src/example.js"],"autonomy":"auto","autonomyReason":"..."}]}', '```',
    say(`확정된 사양:\n${spec}`, `Confirmed specification:\n${spec}`), say(`작업 폴더: ${intake.folder}`, `Work folder: ${intake.folder}`), say(`현재 목표와 검증 근거:\n${JSON.stringify(evidence)}`, `Goals so far and their verification evidence:\n${JSON.stringify(evidence)}`),
    say(`항목별 상태(verified만 실행 검증 완료, skipped는 미완):\n${JSON.stringify(ledger)}`, `Status of each item (only verified has been verified by execution; skipped is unfinished):\n${JSON.stringify(ledger)}`),
    ...(project.quietPlanNarrowed?.deferred?.length ? [say(`방해금지 중 일부만 먼저 진행하려고 미뤄 둔 후보(자동으로 다시 확인하지 않았고 사용자 몫입니다. 다음 목표를 정할 때 근거로만 보세요):\n${JSON.stringify(project.quietPlanNarrowed.deferred)}`,
      `Candidates put off during Quiet Mode so that only part could go first (they were not checked again automatically and are the user’s to handle. Use them only as evidence when choosing the next goals):\n${JSON.stringify(project.quietPlanNarrowed.deferred)}`)] : []),
    say(`첨부 출처(완료 주장은 문서 기록이며 미재검증):\n${JSON.stringify(project.continuation?.documentRecords || intake.attachments || [])}`, `Attachment sources (completion claims in them are document records and have not been verified again):\n${JSON.stringify(project.continuation?.documentRecords || intake.attachments || [])}`),
    say('외부 실험 횟수·재시도 제한은 위 텍스트 계약을 보존합니다. 강제 적용은 검증된 외부 runner의 책임이며 일반 모델 호출 예산이 대신하지 않습니다.',
      'Limits on the number of external experiments and retries stay as written in the contract above. Enforcing them is the responsibility of a verified external runner; the general model call budget does not replace it.')],
  { max: 240000, message: say('완료 판단 근거가 요청 상한을 넘었습니다. 범위를 나눠 확인하세요.', 'The evidence for the completion check is over the request limit. Split the scope and check again.') });      // 위에서 줄인 뒤에도 넘으면(사양·첨부 자체가 큼) 그대로 알린다
}


// 앱 쪽 일시 상태(재시작 표식·CLI 업데이트·연결 확인 중) 때문에 생긴 실패인가: 에이전트나 작업 자체의 실패가 아니므로 연속 실패 수에 넣지 않는다(결함 43).
export { APP_TRANSIENT, appTransient } from '../../core/failure.js';      // 정의는 core/failure.js(실패 분류 한 곳)

// 「남은 일 확인」 단계의 이유 코드를 사용자가 읽는 말로(결함 65): 멈춤 이유 글과 자동 진행 기록이 같은 표를 쓴다. 숫자면 받은 후보 수다.
const NEXT_GOALS_KEY = Object.freeze({ 'wait-chat': 'waitChat', 'wait-failed-instruction': 'waitFailed', 'wait-open': 'waitOpen', 'wait-instruction': 'waitInstruction', repeat: 'repeat', empty: 'empty' });
export const nextGoalsMsg = code => (/^\d+$/.test(String(code)) ? m('srvquiet.next.received', String(code))
  : m(`srvquiet.next.${Object.hasOwn(NEXT_GOALS_KEY, code) ? NEXT_GOALS_KEY[code] : 'checked'}`));
export const NEXT_GOALS_TEXT = Object.freeze(Object.fromEntries(Object.keys(NEXT_GOALS_KEY).map(code => [code, String(nextGoalsMsg(code))])));
export const nextGoalsText = code => String(nextGoalsMsg(code));
