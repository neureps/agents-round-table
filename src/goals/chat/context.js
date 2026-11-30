// 대화 전용 총괄에게 매번 앱이 기록에서 만들어 주는 문맥(C4). 세션 기억에 기대지 않으므로 세션을 새로 시작해도 이어진다.
// 담는 것: 사양 요약, 목표 상태와 조건 근거, 열린 결정, 남은 계획(후보), 이어하기 항목, 최근 결정 기록과 방해금지 기록(KST), 최근 대화.
// 길이 상한(CHAT_CONTEXT_MAX)을 넘으면 중요도가 낮은 것부터 줄인다(TRIM_ORDER). 사용자 메시지·사양·목표 상태는 줄이지 않는다.
import path from 'node:path';
import { cleanLine, kstTime } from '../../core/text.js';
import { DECISION_LABELS, DECISION_LABELS_EN } from '../decision-ledger.js';
import { KIND_LABEL, kindMsg } from '../quiet-decisions.js';
import { PLAIN_REPORT_RULES, PLAIN_REPORT_RULES_EN, TITLE_RULE, TITLE_RULE_EN } from '../plain-report.js';
import { NEEDS_VALUE_RULE, NEEDS_VALUE_RULE_EN } from '../quiet/needs.js';
import { inEnglish, projectText, storedText } from '../../core/reply-language.js';
import { executionEnded } from '../states.js';
import { notStarted } from '../../../public/shared/run-status.js';
import { clipKeep } from '../../core/clip-msg.js';
import { render, isMsg } from '../../../public/i18n/index.js';

// 회신 형식(C5): 사용자의 말이 분명한 지시일 때만 actions를 낸다. 서버가 열린 항목과 맞춰 보고 적용한다(총괄의 말을 그대로 믿지 않는다).
export const REPLY_FORMAT = `\n${NEEDS_VALUE_RULE}` + '\n[회신 형식 — 이 목록이 지금 쓸 수 있는 동작의 전부이고, 앞선 대화에서 말한 동작 목록보다 우선합니다]\nJSON 하나만 답하세요: {"reply":"사용자에게 보일 답(쉬운 말 규칙을 따르고, 근거 파일·기록은 맨 끝 「자세히 보기:」 줄에만 적으세요)","actions":[{"id":"a1","type":"decision|fix_goal|pause_project|resume_project|request_access|start_goal","args":{},"summary":"한 줄 요약","needsClick":false}]}\n'
  + '사용자의 말이 분명한 지시일 때(「그렇게 해」「제안대로」「5번은 b」)만 actions에 넣고, 질문이거나 애매하면 actions는 빈 배열로 두고 reply에서 되물으세요. 번호별로 답한 경우 항목마다 action 하나씩 냅니다.\n'
  + 'type별 args: decision {itemId, option, text?}(위 열린 결정의 [id]와 선택지 id, 글 필요면 text), fix_goal {runId, text}, pause_project {}, resume_project {}, start_goal {title(' + TITLE_RULE + '), goal(목표 본문), completion?(command|both, 테스트 명령이 있을 때만), userConfirm?(사용자가 대화에서 「내가 확인하겠다」고 한 경우에만 true; 아니면 쓰지 않습니다. 기본 완료 조건은 앱이 계획 목표와 같게 정합니다), command?, needs?:[{kind,value,why}]}(사용자가 「새 목표로 진행해 주세요」라고 한 말이 있을 때 새 목표를 시작합니다. 진행 중인 목표가 있으면 끝난 뒤 시작합니다. needs를 함께 주면 접근 요청 카드가 따로 생깁니다), request_access {needs:[{kind:readFolder|safeCommand|allowedCommand|shell|writeFolder|network|modelCopy, value, why}]}(사용자가 맡긴 일에 필요한 접근을 미리 목록으로 올립니다. 항상 사용자 클릭이 필요하고, 클릭하면 정책에 더하고 방해금지를 다시 시작합니다. shell의 value는 workFolder(작업 폴더 셸)·network(인터넷: 패키지 설치·내려받기)·localServer(127.0.0.1 서버·백그라운드 프로세스) 중 하나, writeFolder의 value는 쓸 폴더의 절대 경로(아직 없어도 됩니다. 쓰기 폴더는 읽기도 포함합니다). network(웹 도구)·modelCopy는 정책에 더해지지 않고 사용자가 따로 허용합니다). 접근 허용·실기기·유료 GPU 사용·삭제처럼 권한을 넓히거나 되돌릴 수 없는 일은 needsClick을 true로 하세요(서버도 따로 판단합니다).';
// 영어 프로젝트의 회신 형식(같은 동작 목록·같은 고정값). 명령 칸 규칙은 quiet/needs.js의 두 언어를 쓴다.
export const REPLY_FORMAT_EN = `\n${NEEDS_VALUE_RULE_EN}` + '\n[Reply format — this list is every action you can use now, and it takes precedence over any action list mentioned earlier in the conversation]\nAnswer with a single JSON only: {"reply":"the answer shown to the user (follow the plain language rule and put evidence files and records only in the final \u201cDetails:\u201d line)","actions":[{"id":"a1","type":"decision|fix_goal|pause_project|resume_project|request_access|start_goal","args":{},"summary":"one-line summary","needsClick":false}]}\n'
  + 'Put something in actions only when the user\u2019s words are a clear instruction (\u201cdo that\u201d, \u201cas suggested\u201d, \u201cfor 5, b\u201d). If it is a question or unclear, leave actions an empty array and ask back in reply. If the user answered by number, give one action per item.\n'
  + 'args by type: decision {itemId, option, text?} (the [id] of an open decision above and an option id; text if text is needed), fix_goal {runId, text}, pause_project {}, resume_project {}, start_goal {title(' + TITLE_RULE_EN + '), goal(the body of the goal), completion?(command|both, only when there is a test command), userConfirm?(true only if the user said in the conversation \u201cI will check it myself\u201d; otherwise leave it out. By default the app sets the same completion conditions as for a planned goal), command?, needs?:[{kind,value,why}]} (starts a new goal when the user has said to go ahead with it as a new goal. If a goal is in progress, it starts after that one ends. If you give needs as well, a separate access request card is made), request_access {needs:[{kind:readFolder|safeCommand|allowedCommand|shell|writeFolder|network|modelCopy, value, why}]} (lists in advance the access needed for the work the user entrusted. It always needs a user click; on the click it is added to the policy and Quiet Mode is restarted. The value of shell is one of workFolder (work folder shell), network (internet: installing packages, downloading) or localServer (127.0.0.1 server, background process); the value of writeFolder is the absolute path of the folder to write to (it need not exist yet. A write folder includes reading). network (web tools) and modelCopy are not added to the policy; the user allows them separately). Set needsClick to true for anything that widens permissions or cannot be undone, such as granting access, using a real device or a paid GPU, or deleting (the server also judges this separately).';
// 기다리는 지시가 있을 때만 취소 동작을, 대기 중인 목표 후보가 있을 때만 빼는 동작을 알린다(없으면 요청문은 글자 그대로다).
const EXTRA_ACTIONS = [
  { key: 'cancel', type: 'cancel_instruction', ko: 'cancel_instruction {actionId}: 위 「기다리는 지시」의 [id]. 사용자가 그 지시를 취소하라고 한 경우에만 씁니다. 아직 적용하지 않은 지시는 적용되지 않습니다.',
    en: 'cancel_instruction {actionId}: the [id] of a waiting instruction above. Use it only when the user tells you to cancel that instruction. An instruction not yet applied will not be applied.' },
  { key: 'drop', type: 'drop_candidate', ko: 'drop_candidate {candidateId, reason}: candidateId는 위 「남은 계획」에서 proposed인 줄의 대괄호 번호. 사용자가 그 후보를 빼라고 한 경우에만 씁니다. 뺀 후보는 목표로 시작되지 않고 완료 범위에서 제외됩니다.',
    en: 'drop_candidate {candidateId, reason}: candidateId is the number in brackets on a proposed line of the remaining plan above. Use it only when the user tells you to remove that candidate. A removed candidate is never started as a goal and is excluded from the completion scope.' }];
export const replyFormat = (project, flags = {}) => {
  const extra = EXTRA_ACTIONS.filter(action => flags[action.key]);
  const withExtra = (format, language) => (extra.length ? `${format.replace('|start_goal",', `|start_goal${extra.map(a => `|${a.type}`).join('')}",`)}\n${extra.map(a => a[language]).join('\n')}` : format);
  return projectText(project, withExtra(REPLY_FORMAT, 'ko'), withExtra(REPLY_FORMAT_EN, 'en'));
};
export const CHAT_CONTEXT_MAX = 24000;      // 문맥 전체(사용자 메시지 제외)의 글자 상한
// 줄이는 순서: 앞의 것부터 줄인다. 각 단계는 해당 목록의 길이를 절반으로 줄이고, 그래도 넘으면 다음 단계로 간다. 마지막에는 목록을 비운다.
export const TRIM_ORDER = Object.freeze(['continuation', 'history', 'decisionRecords', 'quietRecords', 'plan', 'openDecisions']);
const DEFAULT_COUNTS = Object.freeze({ continuation: 10, history: 6, decisionRecords: 12, quietRecords: 12, plan: 12, openDecisions: 10, bundle: 12, waiting: 10 });
const line = (value, max) => cleanLine(value, max);

// 결정 묶음의 항목 제목(영어 프로젝트): 묶음 행에 함께 저장한 키가 그 제목과 맞으면 영어로 푼다.
const bundleTitle = (engine, project, bundleId, item) => {
  if (!inEnglish(project)) return item.title;
  const msg = engine.store.get('meta', bundleId)?.partsMsg?.rows?.[item.n - 1]?.title, kept = clipKeep(item.title, msg);
  return isMsg(kept) ? render(kept, 'en') : item.title;
};
// 줄 목록(섹션)을 모은다. 섹션은 { key, title, lines } 이고 lines가 줄어든다.
export function collectChatContext(engine, { project, run }) {
  const say = (korean, english) => projectText(project, korean, english), stored = (row, field) => storedText(project, row, field);
  const quietRows = engine.store.where('meta', 'projectId', project.id).filter(m => m.kind === 'quiet-decision').sort((a, b) => b.at - a.at);
  const recordRows = engine.store.where('meta', 'projectId', project.id).filter(m => m.kind === 'decision-record').sort((a, b) => (b.at ?? 0) - (a.at ?? 0));
  const open = (() => { try { return engine.decisions().items.filter(i => i.projectId === project.id || (i.runId && engine.store.get('runs', i.runId)?.projectId === project.id)); } catch { return []; } })();      // 목표에 딸린 항목(결과 확인 등)은 runId만 있다
  const chats = engine.store.where('deliveries', 'projectId', project.id).filter(d => d.kind === 'user_chat' && d.userText).sort((a, b) => (b.createdAt ?? 0) - (a.createdAt ?? 0));
  const candidates = (project.intake?.goalChoices || []).map(choice => ({ choice, goal: project.intake.firstGoals?.[choice.index] })).filter(x => x.goal);
  const ledger = project.continuation?.items || [];
  const decisionLabel = kind => (inEnglish(project) ? DECISION_LABELS_EN : DECISION_LABELS)[kind] || kind;
  const quietLabel = kind => (inEnglish(project) && KIND_LABEL[kind] ? render(kindMsg(kind), 'en') : KIND_LABEL[kind] || kind);
  return {
    continuation: ledger.map(i => `- ${line(stored(i, 'title'), 100)} · ${i.status}${i.reason ? ` · ${line(stored(i, 'reason'), 120)}` : ''}`),
    history: chats.map(d => `- ${kstTime(d.createdAt)} ${say('사용자', 'User')}: ${line(d.userText, 200)}${d.result ? ` / ${say('답', 'Reply')}: ${line(d.result, 300)}` : ''}`),
    decisionRecords: recordRows.map(r => `- ${r.at ? kstTime(r.at) : say('시각 미상', 'time unknown')} · ${decisionLabel(r.decisionKind)}${r.action ? ` · ${r.action}` : ''} · ${r.actor?.role}/${r.actor?.channel}`),
    quietRecords: quietRows.map(r => `- ${kstTime(r.at)} · ${quietLabel(r.decisionKind)}${r.followUp && r.followUp !== 'none' ? say(`(후속: ${r.followUp === 'resume' ? '이어서 진행' : '확인'})`, ` (follow-up: ${r.followUp === 'resume' ? 'continue' : 'check'})`) : ''} · ${line(stored(r, 'summary'), 200)}`),
    waiting: engine.store.where('meta', 'kind', 'chat-action').filter(r => r.projectId === project.id && ['waiting', 'pending_click'].includes(r.status)).sort((a, b) => (b.at ?? 0) - (a.at ?? 0))
      .map(r => `- [${r.id}] ${line(stored(r, 'summary'), 160)} · ${r.status === 'waiting' ? say('적용을 기다림', 'waiting to be applied') : say('사용자의 누름을 기다림', 'waiting for the user to press a button')}`),
    bundle: (() => { const b = engine.chatBundlesOf?.(project.id).filter(x => x.status === 'open').at(-1);return b ? b.items.map(i => `- ${say(`${i.n}번`, `No. ${i.n}`)} = [${i.id}] ${line(bundleTitle(engine, project, b.id, i), 80)}${i.letters ? ` (${i.letters})` : ''}`) : []; })(),
    plan: candidates.map(({ choice, goal }) => `- [${choice.index}] ${line(goal.title, 100)} · ${choice.status}`),
    openDecisions: open.map(i => `- [${i.id}] ${i.kind} · ${line(stored(i, 'title') || stored(i, 'summary'), 120)}${i.recommendation ? ` · ${say('추천', 'Recommended')}: ${line(stored(i, 'recommendation'), 120)}` : ''} · ${say('선택지', 'Options')}: ${(i.options || []).map(o => `${o.id}(${line(stored(o, 'label'), 30)}${o.text === 'required' ? say(', 글 필요', ', text needed') : ''})`).join(' ')}`),
    run
  };
}

const SECTION_TITLE = { waiting: '기다리는 지시(아직 적용하지 않음)', continuation: '이어하기 항목(검증 상태)', history: '최근 대화', decisionRecords: '최근 결정 기록(KST)', quietRecords: '최근 방해금지 기록(KST)', plan: '남은 계획(후보 번호·상태)', openDecisions: '열린 결정', bundle: '직전에 보낸 결정 묶음의 번호(사용자가 「5번은 b」처럼 번호와 글자로 답하면 이 번호이고, 괄호의 대응표(a=선택지 id)로 글자를 정확한 option id로 바꿔 actions에 넣는다)' };
const SECTION_TITLE_EN = { waiting: 'Waiting instructions (not applied yet)', continuation: 'Continuation items (verification status)', history: 'Recent chat', decisionRecords: 'Recent decision records (KST)', quietRecords: 'Recent Quiet Mode records (KST)', plan: 'Remaining plan (candidate number and status)', openDecisions: 'Open decisions', bundle: 'Numbers of the last decision bundle sent (when the user answers with a number and letter such as “for 5, b”, it is this number; use the table in parentheses (a=option id) to turn the letter into the exact option id and put it in actions)' };
const ORDER = ['waiting', 'bundle', 'openDecisions', 'plan', 'quietRecords', 'decisionRecords', 'continuation', 'history'];

// 본문을 만든다. 줄 수는 DEFAULT_COUNTS에서 시작해 상한을 넘으면 TRIM_ORDER대로 절반씩 줄인다.
export function buildChatContext(engine, { project, run, message, recordsDir = null, max = CHAT_CONTEXT_MAX, withFormat = true }) {
  const data = collectChatContext(engine, { project, run });
  const say = (korean, english) => projectText(project, korean, english), stored = (row, field) => storedText(project, row, field);
  const counts = { ...DEFAULT_COUNTS };
  const head = [say('[Agent Roundtable · 사용자와 직접 대화 · 총괄(대화 전용)]', '[Agent Roundtable · Direct chat with the user · Coordinator (chat only)]'), `${say('프로젝트', 'Project')}: ${project.name || project.id}`];
  if (project.intake?.spec?.outcome) head.push(`${say('요구사항 사양', 'Requirement specification')}: ${line(project.intake.spec.outcome, 1500)}`);
  if (run) {
    head.push(`${say('현재 활성 목표', 'Current active goal')}: ${line(run.goal, 300)}`, `${say('목표 상태', 'Goal status')}: ${run.status} (${line(stored(run, 'reason') || say('진행 중', 'in progress'), 200)})`);
    const criteria = (run.criteria || []).map(c => {
      const last = c.evidence?.at(-1);
      return `- ${line(stored(c, 'label') || c.id, 80)} (${c.type}): ${c.status}${last ? ` [${say('근거', 'Evidence')}: ${last.passed ? say('통과', 'passed') : say('실패', 'failed')} - ${line(stored(last, 'detail'), 200)}]` : ''}`;
    }).join('\n');
    if (criteria) head.push(`${say('조건 및 검증 근거', 'Conditions and verification evidence')}:\n${criteria}`);
  } else head.push(say('현재 진행 중인 목표는 없습니다.', 'No goal is in progress.'));
  // 끝나지 않은 목표가 더 있으면 지시를 어느 목표에 줄지 알 수 있게 id와 함께 알린다(하나뿐이면 지금까지의 글 그대로).
  const others = engine.store.where('runs', 'projectId', project.id).filter(r => !executionEnded(r.status) && r.id !== run?.id);
  if (others.length) {
    if (run) head.push(`${say('현재 활성 목표의 id', 'Id of the current active goal')}: [${run.id}]`);
    head.push(`${say('다른 열린 목표', 'Other open goals')}:\n${others.slice(-10).map(r => `- [${r.id}] ${line(r.goal, 120)} · ${notStarted(r) ? say('시작 전', 'not started') : r.status}`).join('\n')}`);
  }
  const stopped = project.autopilot?.stopped;
  head.push(project.paused || stopped ? `${say('프로젝트 상태: 멈춤', 'Project status: stopped')}${stopped?.reason ? `(${line(stored(stopped, 'reason'), 160)})` : ''}` : say('프로젝트 상태: 진행 가능', 'Project status: can proceed'));
  const render = () => {
    const sections = ORDER.filter(key => data[key].length && counts[key] > 0).map(key => `${say(SECTION_TITLE[key], SECTION_TITLE_EN[key])}:\n${data[key].slice(0, counts[key]).join('\n')}`);
    return [...head, ...sections].join('\n');
  };
  let body = render(), trimmed = [];
  for (const key of TRIM_ORDER) {
    while (body.length > max && counts[key] > 0) { counts[key] = Math.floor(counts[key] / 2);body = render();if (!trimmed.includes(key)) trimmed.push(key); }
    if (body.length <= max) break;
  }
  if (body.length > max) body = `${body.slice(0, max - 20)}\n${say('(이하 생략)', '(rest omitted)')}`;
  const where = recordsDir ? say(`\n읽을 수 있는 곳: 작업 폴더, 읽기 폴더, 프로젝트 기록 폴더(${recordsDir}: decisions.md·사양·전달·산출물). 그 밖의 폴더와 비밀 파일은 열지 마세요.`,
    `\nPlaces you can read: the work folder, read folders and the project record folder (${recordsDir}: decisions.md, specification, requests, outputs). Do not open other folders or secret files.`) : '';
  const guide = say('\n[안내]\n사용자와 지금 직접 대화합니다. 기록과 파일을 읽을 수 있으면 직접 읽고 한국어로 답하세요(근거 파일·기록은 맨 끝 「자세히 보기:」 줄에만 적습니다). 읽기 전용입니다: 파일을 고치거나 명령을 실행하지 않습니다.',
    '\n[Guide]\nYou are talking with the user directly now. If you can read records and files, read them yourself and answer in English (put evidence files and records only in the final “Details:” line). This is read-only: do not edit files or run commands.')
    + say(PLAIN_REPORT_RULES, PLAIN_REPORT_RULES_EN) + where + (withFormat ? replyFormat(project, { cancel: data.waiting.length > 0, drop: engine.droppableCandidates?.(project).length > 0 }) : '');
  return { text: `${body}\n\n${say('[사용자 메시지]', '[User message]')}\n${message}${guide}`, trimmed, length: body.length };
}

export const recordsDirOf = (engine, projectId) => (engine.dataDir ? path.join(engine.dataDir, 'projects', projectId) : null);
