// 대신 결정 루프가 총괄·리뷰에게 보내는 요청문과 항목의 표현(describeItem).
import { id } from '../../../core/util.js';
import { cleanLine } from '../../../core/text.js';
import { HARD_STOPS, REVIEW_ROUNDS } from '../../autonomy-policy.js';
import { shellPolicyLines, NEEDS_VALUE_RULE, NEEDS_VALUE_RULE_EN } from '../needs.js';
import { inEnglish, storedText } from '../../../core/reply-language.js';
import { render, m } from '../../../../public/i18n/index.js';
import { hostZone, wallClock, zoneOffset } from '../../../core/local-time.js';

export const short = (value, max) => cleanLine(value, max);
// 지금 이 컴퓨터의 지역 시각과 낮·밤(한국이면 전과 같은 글이다): 「아침에 보고」 같은 밤 규칙은 밤(00:00~07:00)에만 쓴다. 낮에는 지금 사용자에게 알림(결정함·묶음)으로 바로 올린다.
export function kstClock(now, english = false) {
  const at = Number.isFinite(now) ? now : Date.now(), zone = hostZone(), { hour: hh, minute } = wallClock(at, zone), two = n => String(n).padStart(2, '0');
  const stamp = `${two(hh)}:${two(minute)}`, night = hh < 7;
  const minutes = Math.round(zoneOffset(at, zone) / 60000), offset = `UTC${minutes < 0 ? '-' : '+'}${two(Math.floor(Math.abs(minutes) / 60))}:${two(Math.abs(minutes) % 60)}`;
  const korea = zone === 'Asia/Seoul', label = korea ? 'Current Korea time (KST)' : `Current local time (${offset})`, koreanLabel = korea ? '현재 한국 시각(KST)' : `현재 지역 시각(${offset})`;
  if (english) return { stamp, night, text: `${label}: ${stamp} (${night ? 'night, 00:00–07:00 — the user is asleep, so notifications are reported in the morning' : 'daytime — notifications go to the user right now (Decision Inbox, bundles). Do not use morning-report wording such as “report after 07:00” as a reason'})` };
  return { stamp, night, text: `${koreanLabel}: ${stamp} (${night ? '밤 00:00~07:00 — 사용자는 자는 시간이라 알림은 아침에 보고합니다' : '낮 — 사용자에게 지금 알림(결정함·묶음)으로 바로 올립니다. 「07:00 이후 보고」 같은 아침 보고 문구를 근거로 쓰지 마세요'})` };
}

// ---------- 항목 → 총괄·리뷰에게 보일 모양 ----------
export function describeItem(item, project = null) {
  const saved = (row, field) => storedText(project, row, field);      // 앱이 저장해 둔 문장은 영어 프로젝트에서 영어로 푼다
  const out = { kind: item.kind, title: short(saved(item, 'title'), 200), summary: short(saved(item, 'summary'), 600), detail: short(saved(item, 'detail'), 4000),
    options: (item.options || []).map(o => ({ id: o.id, label: short(saved(o, 'label'), 120), text: o.text || 'none' })) };
  for (const key of ['recommendation', 'nextAction']) if (item[key]) out[key] = short(saved(item, key), 1500);
  if (item.alternatives?.length) out.alternatives = item.alternatives.slice(0, 6).map(a => ({ label: short(a.label, 200), impact: short(a.impact, 600) }));
  if (item.question) out.question = { summary: short(item.question.summary, 1000), reason: short(item.question.reason, 3000), options: (item.question.options || []).slice(0, 6) };
  if (item.plan) out.plan = { candidates: (item.plan.candidates || []).slice(0, 12).map(c => ({ index: c.index, title: short(c.title, 200), description: short(c.description, 800), files: (c.files || []).slice(0, 8) })),
    fields: Object.fromEntries(Object.entries(item.plan.fields || {}).map(([k, v]) => [k, short(v, 800)])), mode: item.plan.mode };
  if (item.replySummary) out.replySummary = short(JSON.stringify(item.replySummary), 1200);
  if (item.packetSummary) out.packetSummary = item.packetSummary;
  return out;
}
const hardStopList = project => HARD_STOPS.map(h => (inEnglish(project)
  ? { id: h.id, title: render(m(`srvgoals.policy.${h.id}Title`), 'en'), text: render(m(`srvgoals.policy.${h.id}Text`), 'en') }
  : { id: h.id, title: h.title, text: h.text }));
const policyText = project => {
  const p = project.autonomyPolicy || {};
  return JSON.stringify({ revision: p.revision ?? 0, updatedAt: p.updatedAt ? new Date(p.updatedAt + 9 * 3600e3).toISOString().replace('T', ' ').slice(0, 16) + ' KST' : null,
    leadMayDecide: p.leadMayDecide || [], mustAsk: p.mustAsk || [], writeInFolder: p.tools?.writeInFolder !== false,
    // 허용된 접근 전체: 이 목록에 있는 접근은 이미 허용된 것이다(과거 막힘 기록과 다르면 이 목록이 맞다).
    access: { readFolders: p.readFolders || [], readExclude: p.readExclude || [], allowedCommands: p.allowedCommands || [], safeCommands: p.tools?.safeCommands || [], testCommands: p.tools?.testCommands || [], networkGrantIds: p.network?.grantIds || [], shell: p.shell || {}, writeFolders: p.writeFolders || [], shellScope: shellPolicyLines(p, inEnglish(project)) },
    hardStops: hardStopList(project), reviewRounds: p.reviewRounds ?? REVIEW_ROUNDS });
};
const NEEDS_RULE = `${NEEDS_VALUE_RULE} ` + '목표가 접근 부족(읽기 폴더·안전 명령·허용 명령·작업 폴더 셸·추가 쓰기 폴더·네트워크·모델 복사)으로 막혔거나 막힐 것이라 판단하면 needs에 [{"kind":"readFolder|safeCommand|allowedCommand|shell|writeFolder|network|modelCopy","value":"절대 경로 · 안전 명령 항목 id · 실행 파일 절대경로와 인자 패턴 한 줄(예: /usr/bin/shasum -a 256 <read>) · shell은 workFolder|network|localServer 중 하나 · writeFolder는 쓸 폴더 절대 경로 · 설명"}]를 적으세요(앱이 정책과 대조해 사용자가 한 번에 허용할 수 있게 보여 줍니다). 필요 없으면 빈 배열입니다. 접근 부족으로 목표를 건너뛰는 것(stop)을 고를 때는, 지금 허용된 접근만으로 할 수 있는 하위 작업(읽기·기록·정리·준비)이 있으면 splitTo에 [{"title":"...","description":"..."}](최대 3개)로 제안하세요. 앱이 새 목표 후보로 올려 밤사이에도 진행합니다. 없으면 빈 배열입니다.';
import { PLAIN_REPORT_RULES, plainReportRules } from '../../plain-report.js';
const NEEDS_RULE_EN = `${NEEDS_VALUE_RULE_EN} ` + 'If you judge that the goal is blocked, or will be blocked, for lack of access (read folder, safe command, allowed command, work folder shell, extra write folder, network, model copy), list it in needs as [{"kind":"readFolder|safeCommand|allowedCommand|shell|writeFolder|network|modelCopy","value":"absolute path · safe command item id · one line with the absolute path of the executable and the argument pattern (for example: /usr/bin/shasum -a 256 <read>) · for shell, one of workFolder|network|localServer · for writeFolder, the absolute path of the folder to write to · a description"}] (the app compares them with the policy and shows them so that the user can allow them at once). If nothing is needed, use an empty array. When you choose to skip a goal for lack of access (stop), and there are subtasks that can be done with only the access allowed now (reading, recording, organizing, preparing), propose them in splitTo as [{"title":"...","description":"..."}] (at most 3). The app adds them as new goal candidates and they go ahead even overnight. If there are none, use an empty array.';
const rationaleRule = project => `${plainReportRules(project)} The user reads the text of rationale, answer and notes in the morning report and the decision record.`;
const HARD_RULE_EN = 'If this is a hard stop (it matches the fixed list or mustAsk), do not decide; write {"source":"fixed|mustAsk","id":"fixed list id or mustAsk number","why":"reason"} in hardStop. Otherwise hardStop is null.';
const HARD_CONCERN_RULE_EN = 'If the proposal hits a hard stop (it matches the fixed list or mustAsk), write {"source":"fixed|mustAsk","id":"fixed list id or mustAsk number","why":"reason"} in hardStopConcern. Otherwise hardStopConcern is null.';
const notesTextEn = notes => (notes?.length ? `\nRecent user instructions and approvals (chat, oldest first): ${JSON.stringify(notes)}\nThe user's latest instructions and approvals take precedence over old block records.` : '');
const RATIONALE_RULE = `${PLAIN_REPORT_RULES} rationale·answer·notes의 글은 사용자가 아침 보고와 결정 기록에서 읽습니다.`;
const HARD_RULE = '반드시 멈출 일(고정 목록 또는 mustAsk에 해당)이면 결정하지 말고 hardStop에 {"source":"fixed|mustAsk","id":"고정 목록 id 또는 mustAsk 번호","why":"이유"}를 적으세요. 아니면 hardStop은 null입니다.';

// 사용자가 대화로 준 최근 지시·승인(마스킹된 요약): 결정이 사용자의 최신 말을 모르고 옛 막힘 기록만 따르지 않게 한다.
const notesText = notes => (notes?.length ? `\n최근 사용자 지시·승인(대화, 오래된 순): ${JSON.stringify(notes)}\n사용자의 최신 지시·승인은 옛 막힘 기록보다 앞섭니다.` : '');
function leadPromptEn(project, view, { questions, reviewerAlternatives, ownProposal, final, userNotes, now }) {
  const head = `[Agent Roundtable · Quiet Mode delegated decision · Coordinator]\nThe user is in Quiet Mode now, so you, the Coordinator, decide for them. Read-only: do not edit or run anything; answer with one JSON only.\n${kstClock(now, true).text}\n`;
  const body = `Item: ${JSON.stringify(view)}\nAutonomy policy: ${policyText(project)}${notesTextEn(userNotes)}\n`;
  const plan = view.kind === 'intakeplan';
  const shape = questions
    ? 'Reply JSON: {"answers":[{"id":"question id","answer":"answer"}],"rationale":"reason","hardStop":null,"followUp":"none|confirm","needs":[]} Answer every question. If a guess has no evidence, set followUp to confirm.'
    : `Reply JSON: {"choice":"option id","answer":"text needed when the option's text is required","rationale":"reason","hardStop":null,"followUp":"none|confirm","needs":[]${plan ? ',"narrowTo":[]' : ''}}${plan ? ' If you hold the plan (later) but think only some candidates should go ahead first, write the index (number) of those candidates in narrowTo. If none, use an empty array.' : ''}`;
  const alt = reviewerAlternatives ? `\nThe Reviewer objected. Alternatives: ${JSON.stringify(reviewerAlternatives)}\nYour previous proposal: ${JSON.stringify(ownProposal)}\n${final
    ? 'The second review did not pass either. Choose either your proposal or one of the Reviewer alternatives as final (same reply format in both cases).' : 'Give a revised proposal that takes the alternatives into account.'}\n` : '';
  const pauseRule = !questions && (view.options || []).some(o => o.id === 'pause') ? '\nChoose pause only for a hard stop. “Only the user confirmation is left” is not a reason for pause (the app marks such a goal provisionally complete and moves on to the next one) (a pause during Quiet Mode in effect stops the work all night). If the pause reason of the goal is that Quiet Mode was applying something, the user did not stop it.' : '';
  return `${head}${body}${HARD_RULE_EN}\n${NEEDS_RULE_EN}${pauseRule}${rationaleRule(project)}\n${shape}${alt}`;
}
function reviewerPromptEn(project, view, proposal, round, { questions, userNotes }) {
  const plan = view.kind === 'intakeplan';
  return `[Agent Roundtable · Quiet Mode delegated decision · review round ${round}]\nReview, read-only, the decision the Coordinator is about to make for the user. Answer with one JSON only. When you object, you must give a concrete alternative.\n`
    + `Item: ${JSON.stringify(view)}\nCoordinator proposal: ${JSON.stringify(proposal)}\nAutonomy policy: ${policyText(project)}${notesTextEn(userNotes)}\n`
    + `${HARD_CONCERN_RULE_EN}\n`
    + `${rationaleRule(project)}\n`
    + `Reply JSON: {"verdict":"pass|fail","alternatives":["a concrete alternative when fail (at least 1)"],"hardStopConcern":null,"notes":"opinion","askUserBundle":false${plan ? ',"narrowTo":[]' : ''}}${questions ? ' (review all the question answers)' : ''} If only the user can decide this item, so it should be bundled with other decisions and asked of the user at once, set askUserBundle to true.${plan ? ' If your opinion is to hold the plan and let only some candidates go ahead first, write the index (number) of those candidates in narrowTo.' : ''}`;
}
export function leadPrompt(project, view, { questions = null, reviewerAlternatives = null, ownProposal = null, final = false, userNotes = null, now = null } = {}) {
  if (inEnglish(project)) return leadPromptEn(project, view, { questions, reviewerAlternatives, ownProposal, final, userNotes, now });
  const head = `[Agent Roundtable · 방해금지 대신 결정 · 총괄]\n지금 사용자는 방해금지 중이라 총괄인 당신이 대신 결정합니다. 읽기 전용입니다: 파일을 고치거나 실행하지 말고 JSON 하나만 답하세요.\n${kstClock(now).text}\n`;
  const body = `항목: ${JSON.stringify(view)}\n자율 정책: ${policyText(project)}${notesText(userNotes)}\n`;
  const shape = questions
    ? '응답 JSON: {"answers":[{"id":"질문 id","answer":"답"}],"rationale":"근거","hardStop":null,"followUp":"none|confirm","needs":[]} 모든 질문에 답하세요. 근거 없는 추측은 followUp를 confirm으로 하세요.'
    : `응답 JSON: {"choice":"선택지 id","answer":"선택지의 text가 required일 때 필요한 글","rationale":"근거","hardStop":null,"followUp":"none|confirm","needs":[]${view.kind === 'intakeplan' ? ',"narrowTo":[]' : ''}}${view.kind === 'intakeplan' ? ' 보류(later)하면서 일부 후보만 먼저 진행해야 한다고 보면 narrowTo에 그 후보의 index(번호)를 적으세요. 없으면 빈 배열입니다.' : ''}`;
  const alt = reviewerAlternatives ? `\n리뷰가 반대했습니다. 대안: ${JSON.stringify(reviewerAlternatives)}\n당신의 이전 안: ${JSON.stringify(ownProposal)}\n${final
    ? '2차 리뷰도 통과하지 못했습니다. 당신의 안과 리뷰 대안 중 하나를 최종으로 고르세요(어느 쪽이든 같은 응답 형식).' : '대안을 반영해 수정안을 내세요.'}\n` : '';
  const pauseRule = !questions && (view.options || []).some(o => o.id === 'pause') ? '\npause는 반드시 멈출 일일 때만 고르세요. 「사용자 확인만 남음」은 pause의 근거가 아닙니다(그런 목표는 앱이 임시 완료로 처리해 다음으로 넘어갑니다)(방해금지 중 pause는 사실상 밤새 멈추는 것입니다). 목표의 일시정지 사유가 방해금지 적용 중이라면 사용자가 멈춘 것이 아닙니다.' : '';
  return `${head}${body}${HARD_RULE}\n${NEEDS_RULE}${pauseRule}${RATIONALE_RULE}\n${shape}${alt}`;
}
export function reviewerPrompt(project, view, proposal, round, { questions = null, userNotes = null } = {}) {
  if (inEnglish(project)) return reviewerPromptEn(project, view, proposal, round, { questions, userNotes });
  return `[Agent Roundtable · 방해금지 대신 결정 · 리뷰 ${round}차]\n총괄이 사용자 대신 결정하려는 안을 읽기 전용으로 검토합니다. JSON 하나만 답하세요. 반대할 때는 반드시 구체적 대안을 제시한다.\n`
    + `항목: ${JSON.stringify(view)}\n총괄 안: ${JSON.stringify(proposal)}\n자율 정책: ${policyText(project)}${notesText(userNotes)}\n`
    + `${HARD_RULE.replace('결정하지 말고 hardStop에', '안이 반드시 멈출 일에 걸리면 hardStopConcern에').replace('아니면 hardStop은', '아니면 hardStopConcern은')}\n`
    + `${RATIONALE_RULE}\n`
    + `응답 JSON: {"verdict":"pass|fail","alternatives":["fail이면 구체적 대안(최소 1개)"],"hardStopConcern":null,"notes":"의견","askUserBundle":false${view.kind === 'intakeplan' ? ',"narrowTo":[]' : ''}}${questions ? ' (질문 답 전체를 검토)' : ''} 이 항목이 사용자만 정할 수 있는 일이라 다른 결정과 묶어 사용자께 한 번에 물어야 하면 askUserBundle을 true로 하세요.${view.kind === 'intakeplan' ? ' 계획을 보류하고 일부 후보만 먼저 진행하자는 의견이면 narrowTo에 그 후보의 index(번호)를 적으세요.' : ''}`;
}
