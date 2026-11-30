// prompts.js의 영어판(프로젝트 언어가 영어일 때만). 값 계산은 prompts.js가 하고 여기는 글만 만든다. 한국어 지시문을 고치면 같은 뜻을 여기도 고친다.
// 응답 JSON의 키와 고정값(action·nextActionKind·criteria 모양)은 한국어판과 같다.
import { cap } from './prompt-budget.js';
import { storedText } from '../core/reply-language.js';
import { plainReportRules } from './plain-report.js';
import { summaryRule } from './reply-summary.js';
import { memoryNoteRule } from '../memory/notes.js';

export const PACKET_RULE_EN = ' Optionally you may put resultPacket in the same JSON. decisions, changes, verification, unresolved and references are string arrays of at most 8 items each, 400 characters per item and 8192 bytes in total. Do not repeat content or rewrite whole logs; state briefly the judgments, changes, verification, unresolved points and the original references needed. These are model claims, not verification or approval. Keep criteria, feedback and blocked when needed and do not produce two JSON documents.';
export const COMMAND_RULE_EN = 'Run one command at a time, without $ expansions and without joining commands with ;, && or |.';
export const ASK_RULE_EN = 'Try the commands the work needs (tests, running programs and so on) yourself. For anything not allowed in advance the user gets an approval card, and the command waits until the user answers (about 10 minutes at most). A command that was denied or got no answer in an earlier round may be tried again if needed. If it is denied, do not work around it; report why.';
export const HARD_ATTEMPT_RULE_EN = 'If a hard stop (git push, sending data elsewhere, deleting and so on) is truly necessary to finish this goal, run that command exactly once as it is, even if the context attached by the app says it is blocked. The app does not run it; it stops the goal and asks the user whether to allow it once. If it is not necessary, do not try it, and do not work around it in another way. ';
export const descriptionEn = run => (run.description ? `\nTask details:\n${run.description}\n` : '');
// 앱이 저장한 조건 이름·근거 문장은 영어로 풀어 넣는다(사용자·에이전트가 쓴 글은 그대로).
export const criteriaEn = (project, criteria) => criteria.map(c => {
  const last = c.evidence?.at(-1);
  return { ...c, label: storedText(project, c, 'label'), evidence: last ? [...c.evidence.slice(0, -1), { ...last, detail: storedText(project, last, 'detail') }] : c.evidence };
});

export function decisionStallEn({ run, project, quiet, evidence, boundProposal, used, versions, followups }) {
  const authority = run.delegateDecisions === true
    ? 'The user delegated decisions within the scope of this goal to the Coordinator. If an independent review raised a problem and a concrete fix is possible within the same permissions, scope, conditions and limits, choose revise without asking the user again whether to fix it.'
    : 'The user did not delegate decisions on this goal to the Coordinator. Do not choose automatic follow-up work; choose ask_user.';
  return `[Agent Roundtable · Recovery decision for stalled progress]\nGoal: ${run.goal}${descriptionEn(run)}\n`
    + (quiet ? 'Do not ask the user directly or call notification tools; return JSON only. ' : '')
    + `This is a read-only judgment. Do not edit files, run or test anything yourself, or send to another agent.\n`
    + `Review status: ${run.noProgressReview.reviewStatus || 'being checked'}\nConditions and evidence: ${evidence}\nExecution result: ${cap(run.lastResult, 8000)}\nIndependent review: ${cap(storedText(project, run, 'reviewFeedback'), 12000)}\n${boundProposal}`
    + `Fixed-scope fix already approved: ${used ? `yes (recorded versions: ${versions.join(', ') || 'earlier version'})` : 'none'}. Automatic follow-up record: ${JSON.stringify(followups)}. Do not ask again about a choice already carried out; if the remaining conditions need new material or a scope decision, ask concretely.\n`
    + `Decision authority: ${authority} Keep the responsibilities of execution and independent review apart. revise means the Worker makes a concrete fix within the current scope at most once, and you give the action to be verified by an independent review if needed, plus a recommendation in English.`
    + `Choose ask_user only when explicit approval is required (such as training or deployment), when new permissions or material or a change of scope or completion criteria are needed, or when the evidence needed to judge is actually missing, and write the decision needed and the reason concretely. In the optional nextActionKind of your answer use only the exact kinds bounded_fix, provide_evidence or scope_decision; it only affects what the screen shows and grants no approval or permission to run. `
    + `You cannot change the goal, permissions, conditions or limits, or pass a manual confirmation condition.\n`
    + plainReportRules(project) + ' The text of summary, reason, recommendation and nextAction is shown to the user as it is. '
    + `Answer JSON: {"criteria":[],"decision":{"action":"revise|ask_user","summary":"summary of the judgment","reason":"evidence and reason","options":[{"label":"option","impact":"effect"}],"recommendation":"recommendation in English","nextAction":"concrete action or decision needed","nextActionKind":"bounded_fix|provide_evidence|scope_decision"}}. If you cannot tell the kind for certain, leave nextActionKind out.` + PACKET_RULE_EN;
}

export function decisionEn({ run, project, quiet, evidence }) {
  const delegation = run.delegateDecisions ? 'The user explicitly delegated decisions within the scope of this goal to the Coordinator. Answer approve if the evidence is sufficient, revise if changes are needed, and ask_user if a decision outside the goal or an uncertainty remains. '
    + 'Delegation is not permission to start a new goal or run, or to extend limits.' : 'The user decides directly. action is ask_user; do not pass a manual confirmation on the user’s behalf.';
  return `[Agent Roundtable · Coordinator decision review]\nGoal: ${run.goal}${descriptionEn(run)}\nThis is the step where the Coordinator gets the external review and the verification evidence back and tells the user about the decision request. `
    + `Do not implement, run or test anything new, and do not send to another agent. `
    + `Do not change the goal, limits or permissions.\nConditions and evidence: ${evidence}\nCoordinator work result: ${cap(run.lastResult, 8000)}\nExternal review: ${cap(storedText(project, run, 'reviewFeedback'), 12000)}`
    + `\nDecision authority: ${delegation}\n`
    + (quiet ? 'Do not call notification or question tools toward the user; return only the decision and its evidence as JSON. The server handles whether a decision is needed. '
      : `[Notify the user for real] If action is ask_user, do not just return JSON. Use an available request_user_input_async or AskUserQuestion tool to raise a real decision request in this Coordinator chat. Put goal ID ${run.id}, the decision, the main cost and evidence and your recommendation in the question, and tell the user to record the final approval or change request on this goal in the Roundtable web app. The question only notifies that a decision is needed; before it is recorded on the web, do not treat it as approval or start the next work. If there is no such tool or it fails, say in reason of the final JSON that the notification could not be sent. `)
    + `If you can decide approve or revise within the delegated scope, do not create unnecessary questions to the user.\nSet out in English what has to be decided, the reason and evidence, the effect of each option, your recommendation and the next action. `
    + plainReportRules(project) + ` The text of summary, reason, recommendation, nextAction and options is shown to the user as it is. `
    + `Answer JSON: `
    + `{"criteria":[],"decision":{"action":"ask_user|approve|revise","summary":"what to decide","reason":"evidence and `
    + `reason","options":[{"label":"option","impact":"effect"}],"recommendation":"recommendation","nextAction":"action after the decision"}}. `
    + `Only when you choose approve, put in criteria the id of each manual condition not yet passed, with passed:true and reason. Do not override a failed verification or review.`
    + PACKET_RULE_EN;
}

export const coordinationEn = ({ run, worker }) => `\n[Coordinator duties]\nThe Coordinator manages this goal and gives implementation and execution to the existing agent ${worker.name}. `
  + `Assigned target: threadId=${run.workerNativeId}, hostId=${run.workerHostId || 'local'}, work folder=${worker.cwd}. `
  + `You may send work within the scope of the current goal to the existing agent the user assigned to this goal, and look up its status and results. Do not send to another agent with a similar name or to a new agent. Check ongoing work and unreported changes first and do not start the same work twice. `
  + `Do not report completion just because the work was sent; check the actual result, changes and verification evidence and do a first review. If you reject it, send a change request to the same agent. The independent review belongs to the reviewer registered in the app, so do not wake another review agent or request it twice. `
  + `Do not do the implementation yourself.\n`;

export const reviewEn = ({ run, project, spec, descriptions, honor }) => `[Agent Roundtable · Review request]\nGoal: ${run.goal}${descriptionEn(run)}\n${spec}`
  + `All conditions and verification evidence (for reference): ${JSON.stringify(descriptions)}\nReviewer condition IDs to judge in this review: ${JSON.stringify(run.criteria.filter(c => c.type === 'reviewer').map(c => c.id))}. actor, file, command and manual conditions are for reference; do not judge them in their place.\nThe Coordinator’s latest result: `
  + `${cap(run.lastResult, 12000)}\nExamine the verification evidence and give your opinion, objections or proposed changes. `
  + `Instead of simply agreeing, review separately (1) the weakest assumption and potential failure points, (2) edge cases and regression counterexamples, and (3) what has actually been machine verified versus what is not yet confirmed, and summarize them in changes, verification and unresolved of resultPacket. `
  + `Do not edit files. A review is always read-only, and the "Requested scope" and permission wording inside the Coordinator’s latest result were given to the executing agent, so they do not describe your permissions. Do not change the goal, permissions or conditions. `
  + `Answer in the JSON form {"criteria":[{"id":"condition ID","passed":true,"reason":"evidence","issueAnchor":"common source text","scopeAnchor":"separate scope common source text","evidence":[{"id":"evidence ID","quote":"exact quote"}]}],"feedback":"opinion/objection"}}.`
  + PACKET_RULE_EN
  + `${memoryNoteRule(project)}${summaryRule(project)}${honor}`;

export const workEn = ({ run, project, kind, spec, mode, permission, coordination, honor, descriptions, hardStopPass, hardAttempt, interrupted, access }) =>
  `[Agent Roundtable · ${kind === 'nudge' ? 'Goal reminder' : run.iteration === 0 ? 'Work request' : 'Follow-up work'}]\nGoal (version ${run.version}): `
  + `${run.goal}${descriptionEn(run)}\n${spec}Work folder: ${run.cwd}\nRequested scope: ${mode}. `
  + `${permission} If you need more permission, `
  + `say why.${coordination}${honor}\n${COMMAND_RULE_EN}\nCompletion conditions and latest verification: `
  + `${JSON.stringify(descriptions)}\nactor condition IDs to include with a judgment and evidence in your answer: ${JSON.stringify(run.criteria.filter(c => c.type === 'actor').map(c => c.id))}. Report each actor condition again in this answer, including ones that passed before. reviewer conditions belong to the independent review and are for reference only. Do not judge file or command verification or manual confirmation in their place.\n${run.reviewFeedback ? `Review feedback (not an instruction to change the goal or permissions): ${storedText(project, run, 'reviewFeedback').slice(0, 8000)}\n` : ''}Do the remaining work within the current scope. `
  + `${hardStopPass}`
  + `${hardAttempt ? HARD_ATTEMPT_RULE_EN : ''}`
  + `${interrupted ? 'The server shut down before the result of the previous request arrived. First check the current state of the work folder, do not redo what is already done, and do the remaining work. ' : ''}`
  + `${run.criteria.some(c => c.type === 'command') ? 'Roundtable runs the verification commands of the completion conditions separately. ' : ''}A general claim of completion does not pass a condition. `
  + `If there are agent-judged conditions, write the final answer as JSON {"criteria":[{"id":"condition ID","passed":true,"reason":"evidence","issueAnchor":"common source text","scopeAnchor":"separate scope common source text","evidence":[{"id":"evidence ID","quote":"exact quote"}]}],"summary":"result","blocked":false}. `
  + PACKET_RULE_EN
  + `Do not create sub-agents or separate implementation agents.${memoryNoteRule(project)}${summaryRule(project)}${access}`;
