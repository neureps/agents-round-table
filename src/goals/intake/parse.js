// 접수 사양의 구조와 해석(순수 함수): 사양 칸, 한도, 요청문, 회신 읽기, 사양 문서, 실패 원인.
import { testsMentioned } from '../test-mentions.js';
import { titleRule } from '../plain-report.js';
import { inEnglish, projectText, storedText } from '../../core/reply-language.js';
import path from 'node:path';
import { hash, id, jsonReply, text } from '../../core/util.js';
import { READ_TOOLS } from '../../agents/providers/cli.js';
import { maskSecrets } from '../../core/diagnostics.js';
import { safeRunnerCommand } from '../spec-goal.js';
import { suggestionChoice } from '../plan-suggestions.js';
import { trimTo } from '../../core/text.js';
import { WORK_MODES, workModeEnglish, workModeKey } from './spec.js';
import { normalizeNeeds, NEEDS_VALUE_RULE, NEEDS_VALUE_RULE_EN } from '../quiet/needs.js';
import { workFolderFailure } from '../../../public/shared/work-folder-failure.js';
import { m, render, isMsg } from '../../../public/i18n/index.js';


// 사양 칸(WO-10 §2.1). folder·roles는 접수 때 사용자가 정하므로 총괄이 채우지 않는다.
export const SPEC_FIELDS = Object.freeze({
  outcome: '끝났을 때 사용자가 보는 결과 한 문장',
  scope_in: '할 것',
  scope_out: '하지 않을 것',
  done: '완료 조건(사용자 확인 / 검증 명령과 통과 기준 / 리뷰)',
  constraints: '건드리면 안 되는 폴더·파일·서비스, 비밀, 외부 호출 금지 등 제약',
  workMode: '작업 방식(혼자 / 실행 + 리뷰 / 총괄 + 실행 + 리뷰)',
  limits: '목표당 시간 상한(분)',
  hardware: '공유 하드웨어(GPU 등) 사용 여부',
  decisions: '총괄이 묻지 않고 정해도 되는 범위와 반드시 물을 것'
});

// 영어 프로젝트의 지시문에 쓰는 사양 칸 설명(SPEC_FIELDS와 같은 칸).
const SPEC_FIELDS_EN = Object.freeze({
  outcome: 'one sentence on the result the user sees when it is finished',
  scope_in: 'to do',
  scope_out: 'not to do',
  done: 'completion conditions (user confirmation / check command and pass criteria / review)',
  constraints: 'constraints such as folders, files and services that must not be touched, secrets, and no external calls',
  workMode: 'work mode (Solo / Worker + Reviewer / Coordinator + Worker + Reviewer)',
  limits: 'time limit per goal (minutes)',
  hardware: 'whether shared hardware (GPU and so on) is used',
  decisions: 'what the Coordinator may decide without asking, and what it must ask'
});
const NEED_KINDS = ['readFolder', 'writeFolder', 'safeCommand', 'allowedCommand', 'network', 'modelCopy'].join('|');
const specLabel = (project, key) => projectText(project, SPEC_FIELDS[key], SPEC_FIELDS_EN[key]);
// 지시문에 넣는 사양 값·답: 영어 프로젝트의 작업 방식 고정값만 영어 이름으로 바꾼다. 사용자·에이전트가 쓴 글은 그대로다.
const shownValue = (project, key, value) => (key === 'workMode' && inEnglish(project) ? workModeEnglish(value) : value);

// 모델 호출 수에는 상한이 없다(본인 구독·API를 쓰고 사용자가 매 회차 답을 보내야 다음으로 간다). questions는 프롬프트 안내이고 questionsMax는 비정상 회신을 막는 안전 상한이다.
// 사양 확정 전에 사람이 칸별로 봐야 하는 필수 칸.
export const REQUIRED_FIELDS = Object.freeze(['outcome', 'scope_in', 'done']);

export const INTAKE_LIMITS = Object.freeze({ questions: 3, questionsMax: 30, options: 6, goals: 6, value: 2000, retries: 1, timeoutMs: 600000, quote: 8,
  suggestChars: 1000, suggestKeep: 5, suggestTimeoutMs: 180000 });

// 작업 방식은 자유 문장이 아니라 이 셋 중 하나이고 사용자 답으로만 정한다(총괄이 원문에서 추론하지 않는다).
export const KEYWORD = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;

const squash = value => String(value ?? '').replace(/\s+/g, ' ').trim().toLowerCase();


// 파일 경로 정제: 작업 폴더 내 안전한 상대 경로만 통과시키고 부적합한 값은 건너뛴다.
export function cleanPlanFiles(files) {
  if (!Array.isArray(files)) return null;
  const result = [];
  for (const value of files) {
    if (typeof value !== 'string') continue;
    const trimmed = value.trim();
    if (!trimmed || trimmed.length > 1000) continue;
    const name = trimmed.replaceAll('\\', '/');
    if (path.posix.isAbsolute(name) || /^[A-Za-z]:/.test(name) || name.includes('\0')) continue;
    const parts = name.split('/');
    if (parts.some(part => !part || part.startsWith('.'))) continue;
    if (!result.includes(name)) result.push(name);
    if (result.length >= 28) break;
  }
  return result.length ? result : null;
}


// 검증 명령 후보: 이어 붙인(&&) 것은 낱낱으로 나눠 허용 목록에 맞는 것만. 앱이 스스로 넣지 않고 사용자가 눌러 넣는다.
export const runnerSuggestions = value => [...new Set(String(typeof value === 'string' ? value : '').split('&&').map(part => safeRunnerCommand(part)).filter(Boolean))].slice(0, 4);

// 개별 목표(Unit) 메타데이터 정제: title/description 외에 rationale, verifyCommand, files, autonomy, autonomyReason을 정제한다.
export function cleanGoalUnit(g) {
  if (!g || typeof g !== 'object') return null;
  const title = trimTo(g.title, 120);
  if (!title) return null;
  const description = trimTo(g.description, 4000);
  const result = { title, description };
  if (typeof g.rationale === 'string' && g.rationale.trim()) {
    result.rationale = maskSecrets(g.rationale).trim().slice(0, 300);
  }
  const verifyCommand = safeRunnerCommand(g.verifyCommand);
  if (verifyCommand) result.verifyCommand = verifyCommand;
  else if (runnerSuggestions(g.verifyCommand).length) result.verifySuggested = runnerSuggestions(g.verifyCommand);      // 이어 붙인 명령은 낱낱의 후보로 남긴다
  const needs = normalizeNeeds(g.needs);      // 이 목표가 필요로 하는 접근(읽기 폴더·안전 명령·네트워크·모델 복사): 계획 승인 때 정책과 대조해 부족분을 보여 준다
  if (needs.length) result.needs = needs;
  const files = cleanPlanFiles(g.files);
  if (files) result.files = files;
  if (g.autonomy === 'auto' || g.autonomy === 'confirm') {
    result.autonomy = g.autonomy;
  }
  if (typeof g.autonomyReason === 'string' && g.autonomyReason.trim()) {
    result.autonomyReason = maskSecrets(g.autonomyReason).trim().slice(0, 300);
  }
  return result;
}


// 코드베이스 파악 요약 정제: summary, verifyCommands, conventions 중 하나라도 유효하면 반환, 모두 비었으면 null.
export function cleanCodebaseProfile(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const summary = typeof raw.summary === 'string' && raw.summary.trim() ? maskSecrets(raw.summary).trim().slice(0, 400).trim() : null;
  const verifyCommands = [];
  if (Array.isArray(raw.verifyCommands)) {
    for (const cmd of raw.verifyCommands) {
      const verified = safeRunnerCommand(cmd);
      if (verified && !verifyCommands.includes(verified)) {
        verifyCommands.push(verified);
        if (verifyCommands.length >= 5) break;
      }
    }
  }
  const conventions = [];
  if (Array.isArray(raw.conventions)) {
    for (const conv of raw.conventions) {
      if (typeof conv === 'string') {
        const cleaned = maskSecrets(conv).trim().slice(0, 200).trim();
        if (cleaned && !conventions.includes(cleaned)) {
          conventions.push(cleaned);
          if (conventions.length >= 5) break;
        }
      }
    }
  }
  if (!summary && !verifyCommands.length && !conventions.length) return null;
  return {
    summary: summary || null,
    verifyCommands,
    conventions
  };
}


const CHECK_FILES = ['선택적 확인 파일은 경로가 확정된 소형 산출물만 지정하고 첨부 원문과 대형 파일은 제외합니다.',
  'For optional check files, name only small outputs whose path is settled; leave out attachment originals and large files.'];

// 총괄에게 보내는 회차 요청. 원문·지금까지의 사양·답을 주고 JSON 블록 하나로만 답하게 한다.
export function intakePrompt(intake, { attachments = '', project = null } = {}) {
  const say = (korean, english) => projectText(project, korean, english);
  // 출처가 사라진 값(요구사항을 고친 뒤 인용이 없어짐)은 정상 값으로 보내지 않는다: 확인되지 않았다고 알려 다시 근거를 찾거나 묻게 한다.
  const lost = key => intake.sources?.[key]?.lost === true;
  const fields = Object.keys(SPEC_FIELDS).map(key => `- ${key}: ${specLabel(project, key)}${intake.spec[key]
    ? (lost(key) ? say(' (이전 값은 출처가 사라져 확인되지 않았습니다: 근거가 있으면 다시 채우고 없으면 질문하세요)', ' (the previous value is unconfirmed because its source is gone: fill it again if there is evidence, otherwise ask)')
      : say(` (지금 값: ${intake.spec[key]})`, ` (current value: ${shownValue(project, key, intake.spec[key])})`)) : ''}`).join('\n');
  const asked = q => storedText(project, q, 'question');
  const answered = intake.questions.filter(q => q.status === 'answered')
    .map(q => `- [${q.field}] ${asked(q)}\n  ${say('사용자 답', 'User answer')}: ${shownValue(project, q.field, q.answer)}`).join('\n') || say('(아직 없음)', '(none yet)');
  const later = intake.questions.filter(q => q.status === 'later').map(q => `- [${q.field}] ${asked(q)}`).join('\n') || say('(없음)', '(none)');
  return [
    say('당신은 이 프로젝트의 총괄입니다. 아래 사용자 요구사항으로 프로젝트 사양을 채우는 중입니다. 지금은 작업하지 말고 사양만 다룹니다.',
      'You are the Coordinator of this project. You are filling in the project specification from the user requirements below. Do not do the work now; handle only the specification.'),
    say('규칙:', 'Rules:'),
    say('1. 원문이나 사용자 답에 근거가 있는 칸은 근거 문장을 원문·답에서 글자 그대로 quote에 넣어 채웁니다. 인용할 문장이 없는 칸은, 요청이 짧더라도 요청에 적힌 경로·첨부·작업 폴더의 파일을 읽어 근거를 찾아 value와 basis(근거: 읽은 파일 경로·첨부 이름·요청 문장)를 적어 제안할 수 있습니다(화면에 「총괄 제안 · 확인 필요」로 보이고 사용자가 맞음/고치기를 합니다). 확신이 없는 필수 칸(결과·할 것·완료 조건)은 제안하지 말고 질문으로 남기세요.',
      '1. For a field that has evidence in the original text or in a user answer, fill it by copying the evidence sentence from that text or answer into quote, character for character. For a field with no sentence to quote, even if the request is short, you may read the paths, attachments and work folder files named in the request to find evidence, and propose it with value and basis (the evidence: path of a file you read, attachment name or request sentence); the screen shows it as "Coordinator proposal · needs confirmation" and the user confirms or edits it. Do not propose a required field you are not sure about (result, to do, completion conditions); leave it as a question.'),
    say(...CHECK_FILES),
    say(`2. 질문은 이번에 0~${INTAKE_LIMITS.questions}개로 최소화합니다. 시스템 운영 칸(workMode, limits, hardware, decisions)은 사용자가 먼저 언급하거나 모순이 없으면 묻지 않습니다(기본값·세부 설정 사용).`,
      `2. Keep questions to a minimum: 0–${INTAKE_LIMITS.questions} this time. Do not ask about the system operation fields (workMode, limits, hardware, decisions) unless the user mentions them first or there is a contradiction (defaults and detailed settings are used).`),
    say('3. 작업 폴더 안의 파일(package.json, 설정 파일, 주요 디렉터리 등)을 읽기 전용으로 먼저 살펴보고, 코드를 읽어 확인할 수 있는 내용은 질문하지 않습니다. 코드를 읽어도 결과 동작·범위가 달라지는 핵심 질문만 묻습니다. 요구사항이 충분히 명확하면 질문 없이 첫 회차라도 complete를 true로 하고 firstGoals를 줍니다.',
      '3. First look read-only at the files in the work folder (package.json, config files, main directories and so on), and do not ask about anything you can confirm by reading the code. Ask only key questions where, even after reading the code, the behavior of the result or the scope would differ. If the requirements are clear enough, set complete to true and give firstGoals without questions, even in the first round.'),
    say('4. 질문마다 짧은 선택지(options, 최대 6개)와 추천(recommended)을 줄 수 있습니다. 추천에는 근거(recommended_source: 원문 인용 또는 "일반 기본값")를 적습니다.',
      '4. Each question may have short options (options, at most 6) and a recommendation (recommended). Give the basis of a recommendation (recommended_source: a quote from the original text or "common default").'),
    say('5. 작업 폴더의 파일은 읽어도 되지만 고치거나 실행하거나 외부에 접속하지 않습니다. 작업 폴더 밖 파일의 읽기 권한을 요청하는 선택지는 만들지 마세요(지원하지 않습니다): 읽지 못한 파일은 서버가 「문서 본문 붙여넣기 · 요약해서 전달 · 작업 폴더로 옮기기」를 안내합니다.',
      '5. You may read files in the work folder, but do not edit or run them and do not access anything external. Do not make options that ask for permission to read files outside the work folder (not supported): for a file you could not read, the server offers pasting the document text, sending a summary, or moving it into the work folder.'),
    say('5-1. 각 목표에 필요한 접근을 needs로 적습니다: 작업 폴더 밖에서 읽어야 하는 폴더(readFolder, 절대 경로), 작업 폴더 밖에 파일을 쓰거나 만들어야 하는 폴더(writeFolder, 절대 경로 — 읽기만이 아니라 쓰기가 필요하면 readFolder가 아니라 writeFolder로 적습니다), 실행해야 하는 안전·테스트 명령(safeCommand, 항목 id), 승인이 필요한 명령(allowedCommand, 「실행 파일 절대경로 인자…」 한 줄 — <read>·<write> 같은 자리표시 없이 실제로 쓸 정확한 한 줄로 적습니다), 네트워크(network), 외장에서 복사해야 하는 모델 파일(modelCopy). 필요 없으면 생략합니다. 사용자가 방해금지를 켜기 전에 한 번에 허용할 수 있게 하려는 것이라 빠뜨리면 밤사이 막힙니다. ' + NEEDS_VALUE_RULE,
      '5-1. Write the access each goal needs in needs: a folder to read outside the work folder (readFolder, absolute path), a folder outside the work folder where files must be written or created (writeFolder, absolute path — if writing is needed and not only reading, use writeFolder, not readFolder), a safe or test command that must be run (safeCommand, item id), a command that needs approval (allowedCommand, one line of the form "absolute path of the executable arguments…" — write the exact line that will really be used, with no placeholders such as <read> or <write>), network (network), and model files that must be copied from external storage (modelCopy). Leave it out if nothing is needed. This is so the user can allow everything at once before turning on Quiet Mode; anything you leave out blocks the work overnight. ' + NEEDS_VALUE_RULE_EN),
    say(`6. 목표 분할(Unit) 규칙: 한 번에 안전하게 수정·검증 가능한 작은 작업이면 억지로 쪼개지 말고 목표 1개로 구성합니다. 여러 항목이 있어도 밀접한 변경이면 하나로 묶고, 큰 작업이면 30~60분 내 구현·검증 가능한 완결된 단위(1~${INTAKE_LIMITS.goals}개)로 순서대로 분할합니다.`,
      `6. Goal splitting (Unit) rule: if the work is small enough to change and verify safely in one go, do not force a split; make it 1 goal. Even with several items, group closely related changes into one; for large work, split it in order into complete units (1–${INTAKE_LIMITS.goals}) that can each be implemented and verified within 30–60 minutes.`),
    say(`7. 더 물을 것이 없으면 complete를 true로 하고, 프로젝트 이름의 영어 요약 keyword(소문자-하이픈)와 첫 목표 1~${INTAKE_LIMITS.goals}개(firstGoals)를 반드시 줍니다. complete가 false여도 지금까지의 사양으로 만들 수 있는 첫 목표가 있으면 firstGoals를 함께 줄 수 있습니다.`,
      `7. When there is nothing more to ask, set complete to true, and you must give keyword, an English summary of the project name (lowercase-with-hyphens), and 1–${INTAKE_LIMITS.goals} first goals (firstGoals). Even when complete is false, you may include firstGoals if some first goals can already be made from the specification so far.`),
    say('8. 첫 회차에는 프로젝트 제목 초안 title도 함께 줍니다: 작업 내용을 한 줄로 요약한 20자 안팎의 이름이며 요구사항 문장을 그대로 옮기지 않습니다.',
      '8. In the first round also give title, a draft project title: a name of about 6 words and no more than 40 characters that sums up the work in one line; do not copy the requirement sentence as it is.'),
    say(`8-1. firstGoals의 각 title은 ${titleRule(project)}.`, `8-1. Each title in firstGoals is ${titleRule(project)}.`),
    say('9. 작업 방식(workMode)이 이미 정해져 있으면 다시 묻지 않습니다.',
      '9. If the work mode (workMode) is already set, do not ask again.'),
    say('10. 기존 코드가 있는 작업 폴더인 경우 선택적으로 codebaseProfile을 채울 수 있습니다.',
      '10. If the work folder already contains code, you may optionally fill in codebaseProfile.'),
    say('11. 답은 아래 형식의 JSON 블록 하나만 씁니다(설명 문장 없이).',
      '11. Answer with only one JSON block in the format below (no explanation text).'),
    '```json',
    say('{"fields":{"<칸>":{"value":"...","quote":"원문 그대로(없으면 생략)","basis":"제안의 근거(파일 경로 등, 인용이 없을 때)"}},"questions":[{"field":"<칸>","question":"...","why":"...","options":["..."],'
      + '"recommended":"..." ,"recommended_source":"...","blocking":true}],"keyword":"short-english-keyword","title":"20자 안팎 요약 제목",'
      + '"codebaseProfile":{"summary":"기존 코드 구조·핵심 모듈 요약","verifyCommands":["npm test"],"conventions":["기존 제약·규칙"]},'
      + '"firstGoals":[{"title":"...","description":"...","rationale":"분할·순서 이유","verifyCommand":"npm test","files":["src/example.js"],"needs":[{"kind":"readFolder|writeFolder|safeCommand|allowedCommand|network|modelCopy","value":"절대 경로 · 안전 명령 항목 id · 설명"}],"autonomy":"auto","autonomyReason":"자동 검증 통과 시 다음 단계 진행 가능"}],'
      + '"complete":false}',
      '{"fields":{"<field>":{"value":"...","quote":"exact original text (omit if none)","basis":"basis of the proposal (file path and so on, when there is no quote)"}},"questions":[{"field":"<field>","question":"...","why":"...","options":["..."],'
        + '"recommended":"..." ,"recommended_source":"...","blocking":true}],"keyword":"short-english-keyword","title":"short summary title",'
        + '"codebaseProfile":{"summary":"summary of the existing code structure and key modules","verifyCommands":["npm test"],"conventions":["existing constraints and rules"]},'
        + '"firstGoals":[{"title":"...","description":"...","rationale":"why split and ordered this way","verifyCommand":"npm test","files":["src/example.js"],"needs":[{"kind":"' + NEED_KINDS + '","value":"absolute path · safe command item id · description"}],"autonomy":"auto","autonomyReason":"the next step can proceed once the automatic check passes"}],'
        + '"complete":false}'),
    '```',
    say(`사양 칸:\n${fields}`, `Specification fields:\n${fields}`),
    say(`작업 폴더: ${intake.folder}`, `Work folder: ${intake.folder}`),
    say(`요구사항 원문:\n<<<\n${intake.requirement}\n>>>`, `Original requirements:\n<<<\n${intake.requirement}\n>>>`),
    ...(attachments ? [attachments] : []),
    say(`지금까지의 질문과 답:\n${answered}`, `Questions and answers so far:\n${answered}`),
    say(`사용자가 나중으로 미룬 질문(다시 묻지 말 것):\n${later}`, `Questions the user put off for later (do not ask again):\n${later}`),
    ...(intake.correction ? [say(`사용자가 방금 사양을 고쳐 달라고 했습니다: 「${intake.correction.text}」. 이 말에 해당하는 칸은 사용자 답으로 정해진 칸이라도 고친 뒤의 칸 전체 내용을 fields에 value와 basis로 다시 주세요(quote는 넣지 않습니다). 해당하지 않는 칸은 주지 마세요.`,
      `The user just asked for a correction to the specification: “${intake.correction.text}”. For each field this concerns, even one set by a user answer, give the whole corrected content of the field in fields with value and basis (no quote). Do not give fields it does not concern.`)] : []),
    ...(intake.requirementNote ? [say(`주의: ${intake.requirementNote}. 이번에는 형식을 정확히 지키세요.`, `Note: ${intake.requirementNote}. Follow the format exactly this time.`)] : [])
  ].join('\n');
}


// 첨부 자료 및 안전 규칙에 따른 목표 목록 정제: 첨부 유래 목표는 verifyCommand를 제거하고 autonomy를 confirm으로 강제한다.
export function sanitizeIntakeGoals(goals, intake, attached = [], project = null) {
  const base = squash([intake.requirement, ...(intake.questions || []).filter(q => q.answer).map(q => q.answer)].join('\n'));
  return goals.map(goal => {
    const found = attached.length ? (goalFromAttachment(goal.title, base, attached)
      ?? goalFromAttachment(goal.description, base, attached)
      ?? goalFromAttachment(`${goal.title} ${goal.description || ''}`, base, attached)) : null;
    if (found || goal.fromAttachment) {
      const item = { ...goal, ...(found ? { fromAttachment: { n: found.n, name: found.name, ...(found.host ? { host: found.host } : {}) } } : {}) };
      const suggested = [...new Set([...runnerSuggestions(item.verifyCommand), ...(item.verifySuggested || [])])];
      if (suggested.length) item.verifySuggested = suggested;
      delete item.verifyCommand;
      item.autonomy = 'confirm';
      item.autonomyReason = projectText(project, '첨부 자료 유래 목표는 사용자 확인 필요', 'A goal that comes from attached material needs the user’s confirmation');
      return item;
    }
    return goal;
  });
}


// 첫 목표 제목이 첨부 자료에서 나온 것인가: 요구사항·답에는 없고(완전 일치도, 낱말 80% 이상 일치도 아니고) 어느 첨부에 통째로 있거나 낱말의 80% 이상이 있을 때의 그 첨부.
// 낱말은 2자 이상, 세 낱말 이상일 때만 부분 일치를 본다(짧은 제목의 우연한 겹침은 보지 않는다).
export function goalFromAttachment(title, base, attached) {
  const text = squash(title), words = [...new Set(text.split(/[^\p{L}\p{N}]+/u).filter(word => word.length >= 2))];
  if (text.length < INTAKE_LIMITS.quote) return null;
  const share = haystack => (words.length >= 3 ? words.filter(word => haystack.includes(word)).length / words.length : 0);
  if (base.includes(text) || share(base) >= 0.8) return null;
  return attached.find(item => { const body = squash(item.text); return body.includes(text) || share(body) >= 0.8; }) ?? null;
}

// 확정된 사양에 첫 목표 후보가 없을 때 총괄에게 후보만 따로 요청한다(WO-10 후속). 후보는 사양의 값과 원문에서 정한다.
export function goalsPrompt(intake, project = null) {
  const say = (korean, english) => projectText(project, korean, english);
  const fields = Object.keys(SPEC_FIELDS).filter(key => intake.spec[key] && !intake.sources?.[key]?.lost)
    .map(key => `- ${specLabel(project, key)}: ${String(shownValue(project, key, intake.spec[key])).slice(0, 400)}`).join('\n') || say('(없음)', '(none)');
  return [
    say('당신은 이 프로젝트의 총괄입니다. 사양이 확정됐습니다. 지금은 작업하지 말고 첫 목표 후보만 제안합니다.',
      'You are the Coordinator of this project. The specification is confirmed. Do not do the work now; only propose the first goal candidates.'),
    say(...CHECK_FILES),
    say(`규칙: 1) 첫 목표 1~${INTAKE_LIMITS.goals}개, 각각 title(${titleRule(project)})과 description(구체적인 한두 문장). 한 번에 안전하게 수정·검증 가능한 작은 작업이면 1개로, 큰 작업이면 30~60분 내 구현·검증 가능한 완결된 단위(1~${INTAKE_LIMITS.goals}개)로 순서대로 분할합니다.`,
      `Rules: 1) 1–${INTAKE_LIMITS.goals} first goals, each with title (${titleRule(project)}) and description (one or two concrete sentences). If the work is small enough to change and verify safely in one go, make 1; for large work, split it in order into complete units (1–${INTAKE_LIMITS.goals}) that can each be implemented and verified within 30–60 minutes.`),
    say('2) 선택적으로 rationale(분할 이유), verifyCommand(검증 명령), files(수정 대상 상대 경로 배열), autonomy("auto" 또는 "confirm"), autonomyReason을 포함할 수 있습니다.',
      '2) You may optionally include rationale (why split this way), verifyCommand (check command), files (array of relative paths to change), autonomy ("auto" or "confirm") and autonomyReason.'),
    ...(testsMentioned(intake.spec?.done, intake.requirement) ? [say('2-1) 완료 조건에 자동 시험이 있으므로 verifyCommand를 반드시 적습니다: 이 프로젝트 언어에 맞는 한 줄(npm test, pytest -q처럼 위에서 받는 형태)이며 이어 붙이지 않습니다. 파이썬은 pytest -q를 씁니다(python -m 형태는 받지 않습니다).',
      '2-1) The completion conditions include automated tests, so you must give verifyCommand: one line that fits the language of this project (in an accepted form such as npm test or pytest -q), without chaining. For Python use pytest -q (the python -m form is not accepted).')] : []),
    say('3) 확정된 사양과 원문에 근거한 것만. 4) 작업 폴더의 파일은 읽어도 되지만 고치거나 실행하거나 외부에 접속하지 않습니다.',
      '3) Only what is grounded in the confirmed specification and the original text. 4) You may read files in the work folder, but do not edit or run them and do not access anything external.'),
    say('4-1) 각 목표에 필요한 접근을 needs로 적습니다(작업 폴더 밖 읽기 폴더 readFolder·작업 폴더 밖에 쓸 폴더 writeFolder(읽기가 아니라 쓰기가 필요하면 반드시 writeFolder)·안전 명령 항목 id safeCommand·승인 명령 한 줄 allowedCommand(자리표시 없이 실제로 쓸 정확한 한 줄)·네트워크 network·외장 모델 복사 modelCopy). 필요 없으면 생략합니다. ' + NEEDS_VALUE_RULE,
      '4-1) Write the access each goal needs in needs (readFolder for a folder to read outside the work folder, writeFolder for a folder to write outside the work folder (if writing is needed and not only reading, it must be writeFolder), safeCommand for a safe command item id, allowedCommand for one line of a command that needs approval (the exact line that will really be used, with no placeholders), network for network, modelCopy for copying a model from external storage). Leave it out if nothing is needed. ' + NEEDS_VALUE_RULE_EN),
    say('5) 답은 아래 형식의 JSON 블록 하나만 씁니다(설명 문장 없이).',
      '5) Answer with only one JSON block in the format below (no explanation text).'),
    '```json',
    '{"firstGoals":[{"title":"...","description":"...","rationale":"...","verifyCommand":"npm test","files":["src/example.js"],"needs":[{"kind":"readFolder|writeFolder|safeCommand|allowedCommand|network|modelCopy","value":"..."}],"autonomy":"auto","autonomyReason":"..."}]}',
    '```',
    say(`확정된 사양:\n${fields}`, `Confirmed specification:\n${fields}`),
    say(`작업 폴더: ${intake.folder}`, `Work folder: ${intake.folder}`),
    say(`요구사항 원문:\n<<<\n${intake.requirement}\n>>>`, `Original requirements:\n<<<\n${intake.requirement}\n>>>`)
  ].join('\n');
}


// 질문 하나에 대한 추가 설명·제안 요청(「제안해 줘」). 그 질문 범위만 묻고 일반 문장으로 답하게 한다. 제안은 근거가 아니라 참고다.
export function suggestPrompt(intake, q, project = null) {
  const say = (korean, english) => projectText(project, korean, english), shown = value => shownValue(project, q.field, value);
  const filled = Object.keys(SPEC_FIELDS).filter(key => intake.spec[key] && !intake.sources?.[key]?.lost)
    .map(key => `- ${specLabel(project, key)}: ${String(shownValue(project, key, intake.spec[key])).slice(0, 300)}`).join('\n') || say('(아직 없음)', '(none yet)');
  return [
    say('당신은 이 프로젝트의 총괄입니다. 지금은 작업하지 말고, 아래 질문 하나에 대한 추가 설명과 구체적인 제안만 씁니다.',
      'You are the Coordinator of this project. Do not do the work now; write only an additional explanation and a concrete suggestion for the one question below.'),
    say('규칙:', 'Rules:'),
    say('1. 이 질문 하나만 다룹니다. 다른 질문이나 사양 전체를 다시 정리하지 않습니다.',
      '1. Handle only this one question. Do not go over other questions or the whole specification again.'),
    say('2. 선택지가 있으면 각각 언제 고르면 좋은지 설명하고 하나를 추천합니다. 선택지가 없으면 구체적인 예시 답을 한두 가지 제안합니다.',
      '2. If there are options, explain when each is a good choice and recommend one. If there are no options, suggest one or two concrete example answers.'),
    say(`3. 일반 문장으로 ${INTAKE_LIMITS.suggestChars}자 이내로 씁니다(JSON·코드 블록 없이).`,
      `3. Write plain sentences within ${INTAKE_LIMITS.suggestChars} characters (no JSON or code blocks).`),
    say('4. 작업 폴더의 파일은 읽어도 되지만 고치거나 실행하거나 외부에 접속하지 않습니다.',
      '4. You may read files in the work folder, but do not edit or run them and do not access anything external.'),
    say(`질문: ${q.question}`, `Question: ${storedText(project, q, 'question')}`),
    ...(q.why ? [say(`이유: ${q.why}`, `Why: ${q.why}`)] : []),
    ...(q.options.length ? [say(`선택지: ${q.options.join(' / ')}`, `Options: ${q.options.map(shown).join(' / ')}`)] : []),
    ...(q.recommended ? [say(`지금 추천: ${q.recommended}`, `Current recommendation: ${shown(q.recommended)}`)] : []),
    say(`작업 폴더: ${intake.folder}`, `Work folder: ${intake.folder}`),
    say(`요구사항 원문:\n<<<\n${intake.requirement}\n>>>`, `Original requirements:\n<<<\n${intake.requirement}\n>>>`),
    say(`지금까지 정해진 사양:\n${filled}`, `Specification decided so far:\n${filled}`)
  ].join('\n');
}


// 총괄의 회신을 검사해 사양·질문으로 바꾼다. 형식이 틀리면 Error(재요청 사유)를 던진다.
// 인용이 원문·답에 없는 값은 버린다(추측 금지). 같은 칸에 이미 사용자 답이 있으면 새 질문을 받지 않는다.
// 총괄이 준 제목 초안: 한 줄(줄바꿈·제어 문자 제거, 공백 정리), 40자까지. 비었거나 문자열이 아니면 null. 화면은 이스케이프해서 보인다.
export function cleanTitle(value) {
  if (typeof value !== 'string') return null;
  const one = value.replace(/[\u200b-\u200f\u202a-\u202e\u2066-\u2069\ufeff]/g, '').replace(/[\u0000-\u001f\u007f\u2028\u2029]+/g, ' ')
    .replace(/\s+/g, ' ').trim().slice(0, 40).trim();
  return one || null;
}

// 문장 조각인 인용: 영어는 소문자 전치사·접속어로 시작하는 6낱말 이하, 한국어는 접속어로 시작하는 4어절 이하. 애매하면 조각으로 보지 않는다.
export function isFragment(quote) {
  const text = String(quote ?? '').trim(), words = text.split(/\s+/).filter(Boolean);
  if (/^(with|and|or|but|for|to|of|in|on|at|by|from|that|which|so|plus|including)\b/.test(text)) return words.length <= 6;
  return /^(및|그리고|또는|하지만|와|과)\s/.test(text) && words.length <= 4;
}
// 확인하지 않은 필수 칸 제안(사양 확정을 막는다).
export const requiredProposalsOpen = intake => Object.entries(intake.sources || {}).filter(([key, s]) => s?.kind === 'proposal' && s.confirmed !== true && REQUIRED_FIELDS.includes(key) && intake.spec?.[key]).map(([key]) => key);

// 사양 칸 이름의 키(SPEC_FIELDS와 같은 글자). 모르는 칸은 그 이름을 그대로 쓴다.
const SPEC_FIELD_MSG = { outcome: () => m('srvcards.spec.outcome'), scope_in: () => m('srvcards.spec.scopeIn'), scope_out: () => m('srvcards.spec.scopeOut'), done: () => m('srvcards.spec.done'), constraints: () => m('srvcards.spec.constraints'),
  workMode: () => m('srvcards.spec.workMode'), limits: () => m('srvcards.spec.limits'), hardware: () => m('srvcards.spec.hardware'), decisions: () => m('srvcards.spec.decisions') };
export const specFieldMsg = key => (Object.hasOwn(SPEC_FIELD_MSG, key) ? SPEC_FIELD_MSG[key]() : String(key));
// 회신 형식 오류: message는 한국어 문장(총괄에게 되돌려 보내는 글), msg는 화면용 키.
const broken = msg => Object.assign(new Error(String(msg)), { msg });

export function parseIntakeReply(body, intake, { attachments = [] } = {}) {
  const data = jsonReply(body);
  if (!data) throw broken(m('srvcards.parse.noJson'));
  const unknown = Object.keys(data).filter(k => !['fields', 'questions', 'keyword', 'firstGoals', 'complete', 'title', 'codebaseProfile'].includes(k));
  if (unknown.length) throw broken(m('srvcards.parse.unknownItems', unknown.join(', ')));
  const fields = data.fields ?? {}, questions = data.questions ?? [], goals = data.firstGoals ?? [];
  if (typeof fields !== 'object' || Array.isArray(fields)) throw broken(m('srvcards.parse.fields'));
  if (!Array.isArray(questions) || !Array.isArray(goals)) throw broken(m('srvcards.parse.arrays'));
  const bad = Object.keys(fields).filter(k => !Object.hasOwn(SPEC_FIELDS, k));
  if (bad.length) throw broken(m('srvcards.parse.unknownFields', bad.join(', ')));
  // 근거는 요구사항 원문과 사용자가 직접 입력한 답뿐이다. 모델이 만든 선택지·추천을 사용자가 골랐을 뿐인 답은 값으로는 쓰지만(사용자가 확인했다)
  // 다음 회차의 인용 근거로는 쓰지 않는다(모델이 쓴 문장이 근거로 돌아오지 않게).
  const evidence = squash([intake.requirement, ...intake.questions.filter(q => q.answer && q.answeredBy === 'typed').map(q => q.answer)].join('\n'));
  const attachedText = attachments.map(item => ({ item, text: squash(item.text) }));      // 인용은 요구사항 → 사용자 답 → 첨부 순으로 찾고 처음 맞는 곳이 출처다
  // 값은 언제나 인용 원문이다: 모델의 value 필드는 읽지 않는다(부정문의 앞부분만 잘라 반대 뜻을 만드는 일을 막는다).
  // 인용(8자 이상)이 원문·답에 실제로 있어야 하고, 작업 방식은 원문에서 채우지 않는다(사용자 답만). 값의 공백은 한 칸으로 정리해 보인다.
  const filled = {}, dropped = [], fragments = {};
  for (const [key, entry] of Object.entries(fields)) {
    const quote = squash(entry?.quote);
    if (!entry || typeof entry !== 'object') continue;
    const inEvidence = evidence.includes(quote), fromAttachment = inEvidence ? null
      : attachedText.find(entryText => entryText.text.includes(quote))?.item ?? null;
    if (key === 'workMode' || quote.length < INTAKE_LIMITS.quote || (!inEvidence && !fromAttachment)) {
      dropped.push(key);
      continue;
    }
    const original = trimTo(entry.quote, INTAKE_LIMITS.value);
    // 인용이 문장 조각이면(전치사·접속어로 시작하는 몇 낱말) 값으로 보이면 요청이 잘린 것처럼 읽힌다: 총괄이 쓴 문장을 「총괄 제안 · 확인 필요」로 보이고 조각은 근거로만 둔다.
    const written = typeof entry.value === 'string' ? trimTo(entry.value, INTAKE_LIMITS.value).replace(/\s+/g, ' ').trim() : '';
    if (isFragment(original) && written.length > original.trim().length) {
      fragments[key] = { value: written, basis: original.replace(/\s+/g, ' ').trim().slice(0, 300), required: REQUIRED_FIELDS.includes(key) };
      continue;
    }
    filled[key] = { value: original.replace(/\s+/g, ' '), quote: original, ...(written ? { written } : {}),
      ...(fromAttachment ? { attachment: fromAttachment.n, attachmentName: fromAttachment.name, ...(fromAttachment.host ? { host: fromAttachment.host }
        : {}) } : {}) };
  }
  // 총괄 제안(2026-11-21): 인용 근거가 없는 칸이라도 총괄이 value와 근거(basis: 읽은 파일 경로·첨부 이름·요청 문장)를 주면 「총괄 제안 · 확인 필요」로 보인다. 사용자 인용·사용자 답이 항상 우선하고, 작업 방식은 제안하지 않는다.
  // 제안 값은 인용 검사 대상이 아니다(부정문 보호는 「사용자 요청」 출처에만 적용된다).
  // 규칙: (a) quote를 냈는데 검사에 실패한 칸은 제안으로 바꾸지 않는다(버린 사유 기록). (b) basis(파일 경로·첨부 이름 등)가 비어 있지 않을 때만 받는다.
  // (c) 필수 칸(결과·할 것·완료 조건)의 제안은 받되 일괄 확정에서 빠지고 칸별 「맞음」을 눌러야 확정된다.
  const proposals = { ...fragments }, droppedFields = [];
  for (const [key, entry] of Object.entries(fields)) {
    if (filled[key] || fragments[key] || key === 'workMode' || !entry || typeof entry !== 'object' || typeof entry.value !== 'string') continue;
    if (squash(entry.quote)) { droppedFields.push({ field: key, reason: 'quote' });continue; }
    const value = trimTo(entry.value, INTAKE_LIMITS.value).replace(/\s+/g, ' ').trim(), basis = typeof entry.basis === 'string' ? trimTo(entry.basis, 300).trim() : '';
    if (!value) continue;
    if (!basis) { droppedFields.push({ field: key, reason: 'no-basis' });continue; }
    proposals[key] = { value, basis, required: REQUIRED_FIELDS.includes(key) };
  }
  // 이미 답했거나 사용자가 미룬 칸은 문구를 바꿔도 다시 묻지 않는다.
  const answeredFields = new Set(intake.questions.filter(q => ['answered', 'later'].includes(q.status)).map(q => q.field));
  const known = new Set(intake.questions.map(q => q.id)), asked = [], droppedQuestions = [];
  for (const q of questions) {
    if (!q || typeof q !== 'object' || !Object.hasOwn(SPEC_FIELDS, q.field)) throw broken(m('srvcards.parse.questionField'));
    if (q.field === 'workMode' && intake.sources?.workMode?.kind === 'setup') continue;      // 접수 setup에서 이미 정했다
    const question = trimTo(q.question, 500);
    if (!question) throw broken(m('srvcards.parse.emptyQuestion'));
    const options = q.field === 'workMode' ? Object.keys(WORK_MODES) : q.options === undefined || q.options === null ? [] : q.options;
    if (!Array.isArray(options) || options.length > INTAKE_LIMITS.options || options.some(o => typeof o !== 'string' || !o.trim() || o.length > 200))
      throw broken(m('srvcards.parse.options', INTAKE_LIMITS.options));
    if (q.blocking !== undefined && typeof q.blocking !== 'boolean') throw broken(m('srvcards.parse.blocking'));
    const qid = `spec:${q.field}:${hash(squash(question)).slice(0, 8)}`;
    if (known.has(qid) || asked.some(a => a.id === qid)) continue;      // 같은 질문(같은 칸·같은 문구)은 한 번만
    if (answeredFields.has(q.field)) {      // 사용자가 이미 답했거나 미룬 칸: 꼭 필요한 질문을 버릴 때는 사유를 남겨 화면 「참고」에 보인다
      if (q.blocking === true) droppedQuestions.push({ field: q.field, question, reason: 'answered' });
      continue;
    }
    if (filled[q.field] && q.blocking !== true) continue;      // 꼭 필요한 질문은 총괄이 같은 칸을 인용으로 채웠어도 버리지 않는다(채운 값은 임시값이고 사용자 답이 이긴다)
    let recommended = typeof q.recommended === 'string' && q.recommended.trim() ? trimTo(q.recommended, 300) : null;
    if (q.field === 'workMode') recommended = workModeKey(recommended);      // 영어 이름으로 온 추천도 저장 값(한국어 고정값)으로 받는다
    asked.push({ id: qid, field: q.field, question, why: trimTo(q.why, 500), options: options.map(o => o.trim()), recommended,
      recommendedSource: recommended ? trimTo(q.recommended_source, 300) || '일반 기본값' : null, ...(recommended && !trimTo(q.recommended_source, 300) ? { recommendedSourceMsg: m('srvcards.parse.defaultSource') } : {}), blocking: q.blocking === true,
      status: 'open', answer: null });
  }
  asked.sort((a, b) => Number(b.blocking) - Number(a.blocking));
  const keyword = typeof data.keyword === 'string' && KEYWORD.test(data.keyword) && data.keyword.length <= 40 ? data.keyword : null;
  const codebaseProfile = cleanCodebaseProfile(data.codebaseProfile);
  const firstGoals = goals.slice(0, INTAKE_LIMITS.goals).map(cleanGoalUnit).filter(Boolean).map(goal => {
    if (intake.planApprovalRequired === undefined) return goal;
    const {files, ...rest} = goal;
    return {...rest, ...suggestionChoice({files}, {...intake, attachments:[...(intake.attachments || []), ...attachments]})};
  });
  return { filled, proposals, droppedFields, dropped, droppedQuestions, questions: asked.slice(0, INTAKE_LIMITS.questionsMax), keyword, firstGoals, complete: data.complete === true,
    title: cleanTitle(data.title), codebaseProfile };
}


// 확정 사양을 사람이 읽는 문서로. 칸마다 값과 출처(원문 인용 / 사용자 답 / 미결)를 적는다.
export function specMarkdown(project, intake, at) {
  const rows = Object.entries(SPEC_FIELDS).map(([key, label]) => {
    const value = intake.spec[key], source = intake.sources[key];
    const place = source?.attachment ? `첨부 인용(${source.attachmentName || source.attachment}${source.host ? ` · 외부 링크 ${source.host}` : ''})` : '원문 인용';
    const from = !value ? '미결' : source?.lost ? `출처 사라짐(다시 확인 필요): "${source?.quote || ''}"`
      : source?.kind === 'proposal' ? `총괄 제안(${source.confirmed ? (source.confirmedBy === 'bulk' ? '사양 확정으로 일괄 수락' : '사용자가 맞음으로 확인') : '확인 필요'}) · ${source.basis ? `근거: ${source.basis}` : '근거 없음'}`
      : source?.kind === 'answer' ? `사용자 답(${source.questionId})${source.edited ? ' · 제안을 고침' : ''}` : `${place}: "${source?.quote || ''}"`;
    return `| ${label} | ${String(value || '—').replace(/\|/g, '\\|').replace(/\n/g, ' ')} | ${from.replace(/\|/g, '\\|').replace(/\n/g, ' ')} |`;
  });
  const codebaseLines = [];
  if (intake.codebaseProfile) {
    const cp = intake.codebaseProfile;
    codebaseLines.push('## 코드베이스 파악 요약 (총괄 탐색 참고)', '');
    if (cp.summary) codebaseLines.push(`- 요약: ${cp.summary}`);
    if (cp.verifyCommands?.length) codebaseLines.push(`- 검증 명령 후보: ${cp.verifyCommands.map(c => `\`${c}\``).join(', ')}`);
    if (cp.conventions?.length) codebaseLines.push(`- 규칙 및 제약: ${cp.conventions.join(' / ')}`);
    codebaseLines.push('');
  }
  const goals = intake.firstGoals.map((g,
    i) => `${i + 1}. **${g.title}** — ${g.description || ''}${g.fromAttachment ? ` (첨부 자료에서 나옴: ${g.fromAttachment.name})` : ''}`)
    .join('\n') || '(없음)';
  const open = intake.questions.filter(q => q.status !== 'answered').map(q => `- [${q.field}] ${q.question} (${q.status})`).join('\n') || '(없음)';
  return [`# ${project.name} — 사양 ${at}`, '', `키워드: \`${intake.keyword}\` · 사양 revision ${intake.revision} · 총괄 ${intake.lead.provider}/${intake.lead.model}`,
    '', '이 문서는 이 프로젝트 접수 시점의 사양 기록이다. 정본은 데이터 폴더의 spec.json이며 프로젝트의 유일한 사양 문서가 아니다.', '',
    '## 요구사항 원문', '', '```text', intake.requirement, '```', '', '## 사양', '', '| 칸 | 값 | 출처 |', '|---|---|---|', ...rows, '',
    '## 작업 폴더', '', `\`${intake.folder}\``, '',
    ...codebaseLines,
    '## 첫 목표 후보', '', goals, '', '## 남은 미결', '', open, ''].join('\n');
}


// 접수 회차 결과가 쓸 수 없을 때 화면에 보일 실제 이유와 다음 할 일. 회신 앞부분(excerpt)은 비밀을 가려 600자까지만 남긴다.
// 요약(denials)은 5개까지만 남으므로 읽기 전용 판정은 공급자가 자르기 전 전체 목록으로 정한 readOnlyDenials를 쓴다(옛 기록은 요약으로 본다).
export const readOnlyOf = result => (typeof result?.readOnlyDenials === 'boolean' ? result.readOnlyDenials
  : (result?.denials || []).every(d => READ_TOOLS.has(d.tool)));

export const excerptOf = value => maskSecrets(String(value ?? '')).trim().slice(0, 600);

export const denialList = denials => [...new Set((denials || []).map(d => `${d.tool}${d.target ? ` ${d.target}` : ''}`))].join(', ');

export function intakeProblem(result, options = {}) {
  const problem = intakeProblemBase(result, options);
  return result?.deniedMore ? { ...problem, deniedMore: result.deniedMore } : problem;      // 요약에 못 담은 거절 개수
}

const pick = (value, msg) => (isMsg(msg) && render(msg, 'ko') === value ? msg : String(value ?? ''));
const said = (reason, hint) => ({ reason: String(reason), reasonMsg: reason, hint: String(hint), hintMsg: hint });
function intakeProblemBase(result, { timeoutMs = INTAKE_LIMITS.timeoutMs } = {}) {
  const denials = result?.denials || [], more = result?.deniedMore || 0, names = more ? m('srvcards.problem.andMore', denialList(denials), more) : denialList(denials);
  if (result?.status === 'refused' && result.code === 'model_not_found')
    return { code: 'model_not_found', ...said(m('srvcards.problem.modelMissing'), m('srvcards.problem.modelHint')), denials };
  if (result?.status === 'not_sent') {
    if (result.code === 'work_folder_invalid' || workFolderFailure(result.reason))
      return { code: 'work_folder_invalid', ...said(m('srvcards.problem.notSent', result.reason ? pick(result.reason, result.reasonMsg) : m('srvcards.problem.folderCheck')), m('srvcards.problem.folderHint')), denials };
    return { ...said(m('srvcards.problem.notSent', result.reason ? pick(result.reason, result.reasonMsg) : m('srvcards.problem.unknownCause')), m('srvcards.problem.connectHint')), denials };
  }
  if (result?.status === 'refused' && denials.length && !result.providerFailed) {
    const readOnly = readOnlyOf(result);
    return readOnly
      ? { ...said(m('srvcards.problem.readDenied', names), m('srvcards.problem.readDeniedHint')), denials }
      : { ...said(m('srvcards.problem.toolDenied', names), m('srvcards.problem.toolDeniedHint')), denials };
  }
  if (result?.status === 'refused') {
    const detail = excerptOf(result.result).slice(0, 200);
    return { ...said(m('srvcards.problem.providerFailed', detail ? `: ${detail}` : ''), m('srvcards.problem.providerHint')), denials };
  }
  const timeout = result?.reason === 'timeout';
  const why = timeout ? m('srvcards.problem.timeout', Math.round(timeoutMs / 1000))
    : m('srvcards.problem.unconfirmed', result?.reason ? pick(result.reason, result.reasonMsg) : m('srvcards.problem.noDone'));
  const stderr = maskSecrets(String(result?.diagnostic || '')).trim().split('\n').filter(Boolean).slice(-2).join(' / ').slice(0, 200);
  return { ...said(m('srvcards.concat', why, stderr ? m('srvcards.problem.cli', stderr) : ''), m('srvcards.problem.retryHint')), denials };
}

