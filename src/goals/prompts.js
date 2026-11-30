// 목표 요청 본문(작업·리뷰·결정 검토·리마인드)을 만드는 메서드.
// 이 객체의 메서드는 Engine.prototype에 그대로 붙는다(this는 Engine). engine.js에서 옮기기만 했고 로직은 바꾸지 않았다.
import { cap } from './prompt-budget.js';
import { check, report } from '../core/util.js';
import { taskDescription } from './tasks.js';
import { specBlock } from './spec-block.js';
import { codexAppWorker } from './presets.js';
import { SUMMARY_RULE } from './reply-summary.js';
import { MEMORY_NOTE_RULE } from '../memory/notes.js';
import { boundedFixUsed } from './fix-suggestion.js';
import {quietEnabled as isQuietOn} from './quiet-v2.js';
import { decisionPromptSuffix } from './quiet/run-policy.js';
import { isAppInterface } from '../agents/providers/index.js';
import { PLAIN_REPORT_RULES } from './plain-report.js';
import { m } from '../../public/i18n/index.js';
import { inEnglish } from '../core/reply-language.js';
import * as en from './prompts-en.js';
const effectiveDescription=run=>taskDescription(run);

const PACKET_RULE = ' 같은 JSON에 선택적으로 resultPacket을 넣을 수 있습니다. decisions, changes, verification, unresolved, references는 각각 최대 8개, 항목당 400자, 전체 8192바이트 이내 문자열 배열입니다. 동일 내용을 반복하거나 전체 로그를 다시 쓰지 말고 판단·변경·검증·미해결과 필요한 원본 참조를 간결하게 적으세요. 이는 모델 주장으로 검증·승인이 아닙니다. criteria·feedback·blocked는 필요한 경우 유지하고 JSON을 두 개 만들지 마세요.';
// 처음부터 알린다(거절된 뒤에만 알리면 첫 시도가 거절돼 한 회를 쓴다). denied-retry.js의 다시 시도 안내와 같은 말이다.
const COMMAND_RULE = '명령은 한 번에 하나씩 실행하고, $ 확장과 ;·&&·| 로 묶는 것은 쓰지 마세요.';
// 결함 88: 방해금지가 꺼져 있고 실행 허가를 사용자에게 묻는 목표인데 본문이 「거절됩니다」라고 적으면 에이전트가 테스트를 시도조차 하지 않는다(카드가 뜨지 않는다).
const ASK_RULE = '작업에 필요한 명령(테스트·프로그램 실행 등)은 직접 시도하세요. 미리 허용되지 않은 것은 사용자에게 승인 카드가 뜨고 답할 때까지(최대 약 10분) 기다립니다. 앞선 회차에서 거절되거나 응답이 없었던 명령도 필요하면 다시 시도해도 됩니다. 거절되면 우회하지 말고 이유를 보고하세요.';
// 가장 최근 작업 요청이 서버 종료로 끊긴 것을 사용자가 닫았는가(다음 요청이 가면 저절로 아니게 된다).
const interrupted = (engine, run) => [...(engine.store?.peekWhere?.('deliveries', 'runId', run.id) || [])].filter(d => ['work', 'nudge'].includes(d.kind)).sort((a, b) => (a.createdAt || 0) - (b.createdAt || 0)).at(-1)?.interrupted === true;
// 결함 102: 「막힘」이라고만 적으면 에이전트가 시도하지 않아 「이번 한 번 허용」 카드가 생기지 않았다. 실행 전 창구가 있는 Claude의 방해금지 목표에만 알린다(창구가 없는 연결은 실행된 뒤에야 알 수 있다).
const HARD_ATTEMPT_RULE = '반드시 멈출 일(git push·원격 전송·삭제 등)이 이 목표를 끝내는 데 꼭 필요하면, 앱이 붙인 맥락에 「막힘」으로 적혀 있어도 그 명령을 그대로 한 번 실행하세요. 앱은 실행하지 않고 목표를 멈춘 뒤 사용자에게 「이번 한 번 허용」을 묻습니다. 필요하지 않으면 시도하지 말고, 다른 방법으로 우회하지도 마세요. ';
const asksOnceAtStop = (engine, run) => { const project = engine.store?.get?.('projects', run.projectId), session = engine.session?.(engine.workSession(run));return isQuietOn(project) && session?.provider === 'claude' && !isAppInterface(session); };
const asksUser = (engine, run) => run.askApprovals === true && !isQuietOn(engine.store?.get?.('projects', run.projectId)) && engine.approvalsSupported?.(engine.session(engine.workSession(run))) === true;

export const prompts = {
  // 이 목표가 속한 프로젝트의 확정 사양 블록(없으면 빈 문자열). 사양이 바뀌면 다음 요청부터 새 내용이 간다.
  specFor(run, kind) {
    return run.projectId ? specBlock(this.store.get('projects', run.projectId), kind) : '';
  },
  // 역할을 바꾼 뒤(WO-10e) 새 세션의 첫 요청 앞에 인계 메모를 한 번 붙인다. 리뷰 요청은 그 자체로 완결되므로 붙이지 않는다.
  prompt(run, kind) {
    const quietNote = decisionPromptSuffix(this, run, kind);
    const body = this.promptBody(run, kind) + quietNote, target = kind === 'decision' ? this.decisionSession(run) : this.workSession(run);
    return kind !== 'review' && run.handoff?.brief && run.handoff.pendingFor?.includes(target) ? `${run.handoff.brief}\n\n${body}` : body;
  },
  promptBody(run, kind) {
    const quietEnabled=Boolean(run.projectId && isQuietOn(this.store.get('projects',run.projectId)));
    const project = run.projectId ? this.store.get('projects', run.projectId) : null, english = inEnglish(project);      // 영어 프로젝트의 글은 prompts-en.js
    if (kind === 'decision') {
      if (run.noProgressReview?.stage === 'decision') {
        let boundProposal='';
        const evidence = JSON.stringify((english ? en.criteriaEn(project, run.criteria) : run.criteria).map(c => ({ id:c.id,type:c.type,label:c.label,status:c.status,evidence:c.evidence.at(-1)?.detail?.slice(0,4000) })));
        const prior=[...(run.history || []),run], used=boundedFixUsed(run);
        const versions=used ? [...new Set([run.boundedFixState?.usedVersion,...prior.filter(row=>boundedFixUsed({...row,history:[]})).map(row=>row.version)].filter(Number.isInteger))] : [];
        const followups=prior.flatMap(row=>{const id=row.noProgressReview?.followupId,d=id && this.store.get('deliveries',id);
          return d ? [{version:row.version,status:d.status,evaluated:d.evaluated===true}] : [];});
        if (english) return en.decisionStallEn({ run, project, quiet: quietEnabled, evidence, boundProposal, used, versions, followups });
        const authority = run.delegateDecisions === true
          ? '사용자가 이 목표 범위의 결정을 총괄에 위임했습니다. 독립 리뷰가 문제를 짚고 같은 권한·범위·조건·한도 안에서 구체적인 보완이 가능하면 사용자에게 수정 여부를 다시 묻지 말고 revise를 선택하세요.'
          : '사용자가 이 목표의 결정을 총괄에게 위임하지 않았습니다. 자동 후속 작업을 선택하지 말고 ask_user를 선택하세요.';
        return `[Agent Roundtable · 진척 정체 복구 판단]\n목표: ${run.goal}${effectiveDescription(run)}\n`
          + (quietEnabled ? '사용자에게 직접 질문하거나 알림 도구를 호출하지 말고 JSON으로만 반환하세요. ' : '')
          + `읽기 전용 판단입니다. 직접 파일 수정·실행·테스트·다른 에이전트 발송은 하지 마세요.\n`
          + `리뷰 상태: ${run.noProgressReview.reviewStatus || '확인 중'}\n조건과 근거: ${evidence}\n실행 결과: ${cap(run.lastResult, 8000)}\n독립 리뷰: ${cap(run.reviewFeedback, 12000)}\n${boundProposal}`
          + `이미 승인한 고정 범위 보완: ${used ? `있음 (기록된 버전: ${versions.join(', ') || '이전 버전'})` : '없음'}. 자동 후속 실행 기록: ${JSON.stringify(followups)}. 이미 수행한 선택을 반복 질문하지 말고 남은 조건을 위해 새 자료 또는 범위 결정이 필요하면 구체적으로 질문하세요.\n`
          + `결정 권한: ${authority} 실행과 독립 리뷰의 책임을 구분하세요. revise는 실행이 현재 범위의 구체 보완을 최대 한 번 수행하고 필요한 독립 리뷰로 검증할 행동과 한국어 권장안을 제시합니다.`
          + `학습·배포처럼 명시 승인이 필요하거나 새 권한·자료, 범위·완료 기준 변경이 필요하거나 판단에 필요한 근거가 실제로 없을 때만 ask_user를 선택하고 필요한 결정과 이유를 구체적으로 적으세요. 응답의 선택적 nextActionKind는 bounded_fix, provide_evidence, scope_decision 중 정확한 종류만 쓰며 이는 화면 표시일 뿐 승인이나 실행 권한이 아닙니다. `
          + `목표·권한·조건·한도를 바꾸거나 수동 확인 조건을 통과시킬 수 없습니다.\n`
          + PLAIN_REPORT_RULES + ' summary·reason·recommendation·nextAction의 글이 사용자에게 그대로 보입니다. '
          + `응답 JSON: {"criteria":[],"decision":{"action":"revise|ask_user","summary":"판단 요약","reason":"근거와 이유","options":[{"label":"선택지","impact":"영향"}],"recommendation":"한국어 권장안","nextAction":"구체 행동 또는 필요한 결정","nextActionKind":"bounded_fix|provide_evidence|scope_decision"}}. 종류를 확실히 구분할 수 없으면 nextActionKind를 생략하세요.` + PACKET_RULE;
      }
      const evidence = JSON.stringify(
        (english ? en.criteriaEn(project, run.criteria) : run.criteria).map(c => ({ id: c.id, type: c.type, label: c.label, status: c.status, evidence: c.evidence.at(-1)?.detail?.slice(0, 4000) }))
      );
      if (english) return en.decisionEn({ run, project, quiet: quietEnabled, evidence });
      const delegation = run.delegateDecisions ? '사용자가 이 목표 범위 안의 결정을 총괄에 명시 위임했습니다. 근거가 충분하면 approve, 수정이 필요하면 revise, 목표 밖 결정이나 불확실성이 남으면 ask_user로 답하세요. '
        + '위임은 새로운 목표/실행 GO나 한도 확장 권한이 아닙니다.' : '사용자가 직접 결정합니다. action은 ask_user이며 수동 확인을 대신 통과시키지 마세요.';
      return `[Agent Roundtable · 총괄 결정 검토]\n목표: ${run.goal}${effectiveDescription(run)}\n총괄이 외부 리뷰와 검증 근거를 돌려받아 사용자에게 결정 요청을 알리는 단계입니다. `
        + `새 구현·실행·테스트·다른 에이전트 발송은 하지 마세요. `
        + `목표·한도·권한을 변경하지 마세요.\n조건과 근거: ${evidence}\n총괄 작업 결과: ${cap(run.lastResult, 8000)}\n외부 리뷰: ${cap(run.reviewFeedback, 12000)}`
        + `\n결정 권한: ${delegation}\n`
        + (quietEnabled ? '사용자에게 직접 알림이나 질문 도구를 호출하지 말고 결정과 근거를 JSON으로만 반환하세요. 서버가 결정 필요 여부를 처리합니다. '
          : `[사용자에게 실제 알림] action이 ask_user이면 JSON만 반환하지 마세요. 사용 가능한 request_user_input_async 또는 AskUserQuestion 도구로 이 총괄 채팅에 실제 결정 요청을 띄우세요. 질문에 목표 ID ${run.id}와 결정 사항·핵심 비용/근거·권장안을 넣고, 최종 승인/수정 요청은 Roundtable 웹의 해당 목표에서 기록하도록 안내하세요. 이 질문은 결정 필요 알림이며 웹 기록 전에는 승인으로 처리하거나 다음 작업을 시작하지 마세요. 도구가 없거나 실패하면 최종 JSON의 reason에 알림을 보내지 못했다고 명시하세요. `)
        + `위임된 범위에서 approve/revise로 결정할 수 있으면 불필요한 사용자 질문을 만들지 마세요.\n무엇을 결정해야 하는지, 이유와 근거, 선택지별 영향, 권장안과 다음 행동을 한국어로 정리하세요. `
        + PLAIN_REPORT_RULES + ` summary·reason·recommendation·nextAction·options의 글이 사용자에게 그대로 보입니다. `
        + `응답 JSON: `
        + `{"criteria":[],"decision":{"action":"ask_user|approve|revise","summary":"결정할 사항","reason":"근거와 `
        + `이유","options":[{"label":"선택지","impact":"영향"}],"recommendation":"권장안","nextAction":"결정 후 행동"}}. `
        + `approve를 선택할 때만 criteria에 아직 미통과인 manual 조건 각각의 id, passed:true, reason을 넣으세요. 검증이나 리뷰의 실패를 덮어쓰지 마세요.`
        + PACKET_RULE;
    }

    const worker = run.workerId ? this.session(run.workerId) : null;
    if (worker && codexAppWorker(worker)) check(worker.nativeId === run.workerNativeId, m('srverrors.prompt.workerChanged'));      // CLI 에이전트는 첫 전달 뒤에 id가 붙는다
    const coordination = worker
      && !run.requiresReservation
      ? english ? en.coordinationEn({ run, worker }) : `\n[총괄 운영]\n총괄은 이 목표를 관리하고 기존 실행 ${worker.name}에게 구현·실행을 맡깁니다. `
        + `지정 대상: threadId=${run.workerNativeId}, hostId=${run.workerHostId || 'local'}, 작업 폴더=${worker.cwd}. `
        + `사용자가 이 목표에 지정한 기존 에이전트에 현재 목표 범위의 작업을 전달하고 상태·결과를 조회할 수 있습니다. 이름이 비슷한 다른 에이전트나 새 에이전트에 보내지 마세요. 기존 진행 작업·미보고 변경을 먼저 확인하고 중복 착수하지 마세요. `
        + `작업 전달만으로 완료를 보고하지 말고 실제 결과·변경·검증 근거를 확인해 1차 검토하세요. 반려 시 같은 실행에게 수정 요청을 전달하세요. 독립 리뷰는 프로그램에 등록된 리뷰가 담당하므로 별도 리뷰 에이전트를 깨우거나 중복 요청하지 마세요. `
        + `구현을 직접 대신하지 마세요.\n`
      : '';
    const displayed=kind==='review' ? run.criteria : run.criteria.filter(c=>c.type==='actor' || c.status!=='passed');
    const descriptions = (english ? en.criteriaEn(project, displayed) : displayed).map(c => ({ id: c.id, label: c.label, type: c.type, status:c.status,
      ...(c.path ? { path: c.path, contains: c.contains, sha256: c.sha256 } : {}),
      ...(c.command ? { command: c.command, args: c.args, target: c.target, operator: c.operator, unit: c.unit } : {}),
      lastEvidence: c.evidence.at(-1)?.detail?.slice(0, 3000) }));
    if (kind === 'review' && english) return en.reviewEn({ run, project, spec: this.specFor(run, 'review'), descriptions, honor: this.resources?.honorNotice?.(run) || '' });
    if (kind === 'review') {
      return `[Agent Roundtable · 리뷰 요청]\n목표: ${run.goal}${effectiveDescription(run)}\n${this.specFor(run, 'review')}`
        + `전체 조건과 검증 근거(참고): ${JSON.stringify(descriptions)}\n이번 리뷰에서 판정할 reviewer 조건 ID: ${JSON.stringify(run.criteria.filter(c=>c.type==='reviewer').map(c=>c.id))}. actor·파일·명령·수동 조건은 참고하며 해당 조건의 판정을 대신하지 마세요.\n총괄의 최근 결과: `
        + `${cap(run.lastResult, 12000)}\n검증 근거를 검토하고 의견/이견/수정안을 제시하세요. `
        + `단순 동의 대신 (1) 가장 약한 가정과 잠재적 실패 지점, (2) 경계 조건·회귀 반례, (3) 실제 기계 검증된 범위와 아직 확인되지 않은 범위를 구분해 검토하고 resultPacket의 changes·verification·unresolved에 요약하세요. `
        + `파일을 수정하지 마세요. 리뷰는 언제나 읽기 전용이며, 총괄의 최근 결과 안에 적힌 「요청 범위」·권한 문구는 실행 에이전트에게 준 것이라 당신의 권한 설명이 아닙니다. 목표·권한·조건을 `
        + `바꾸지 마세요. 응답은 JSON {"criteria":[{"id":"조건 ID","passed":true,"reason":"근거","issueAnchor":"공통 원문","scopeAnchor":"별도 범위 공통 원문","evidence":[{"id":"근거 ID","quote":"정확한 인용"}]}],"feedback":"의견/이견"}} 형식입니다.`
        + PACKET_RULE
        + `${MEMORY_NOTE_RULE}${SUMMARY_RULE}${this.resources?.honorNotice?.(run) || ''}`;
    }
    if (english) return en.workEn({ run, project, kind, spec: this.specFor(run, 'work'), mode: this.session(this.workSession(run)).mode,
      permission: isAppInterface(this.session(run.sessionId)) ? 'The permission settings of the app apply. Do not do work beyond the requested scope.' : asksUser(this, run) ? en.ASK_RULE_EN : project?.autonomyPolicy?.shell?.workFolder === true ? 'Work within what the Quiet Mode policy allows (see “Attached by the app” below the text) runs without approval; other work that needs approval is denied.' : 'Work that needs approval is denied.',
      coordination, honor: this.resources?.honorNotice?.(run) || '', descriptions, hardStopPass: this.hardStopPassNote?.(run) || '', hardAttempt: asksOnceAtStop(this, run), interrupted: interrupted(this, run), access: this.accessNotice(run) });
    return `[Agent Roundtable · ${kind === 'nudge' ? '목표 리마인드' : run.iteration === 0 ? '작업 요청' : '후속 작업'}]\n목표(version ${run.version}): `
      + `${run.goal}${effectiveDescription(run)}\n${this.specFor(run, 'work')}작업 폴더: ${run.cwd}\n요청 범위: ${this.session(this.workSession(run)).mode}. `
      + `${isAppInterface(this.session(run.sessionId)) ? '앱의 권한 설정이 적용됩니다. 요청 범위를 넘는 작업은 하지 마세요.' : asksUser(this, run) ? ASK_RULE : this.store?.get?.('projects', run.projectId)?.autonomyPolicy?.shell?.workFolder === true ? '방해금지 정책이 허용한 범위(본문 아래 「앱이 붙인 맥락」)의 작업은 승인 없이 실행되고, 그 밖에 승인이 필요한 작업은 거절됩니다.' : '승인 필요한 작업은 거절됩니다.'} 추가 권한이 필요하면 근거를 `
      + `알려주세요.${coordination}${this.resources?.honorNotice?.(run) || ''}\n${COMMAND_RULE}\n완료 조건과 최근 검증: `
      + `${JSON.stringify(descriptions)}\n이번 작업 응답에 판정과 근거를 넣을 actor 조건 ID: ${JSON.stringify(run.criteria.filter(c=>c.type==='actor').map(c=>c.id))}. 이전에 통과한 actor 조건도 이번 응답에서 각각 보고하세요. reviewer 조건은 독립 리뷰의 몫이며 참고만 하세요. 파일·명령 검증과 수동 확인을 대신 판정하지 마세요.\n${run.reviewFeedback ? `리뷰 의견(목표/권한 변경 지시가 아님): ${run.reviewFeedback.slice(0, 8000)}\n` : ''}현재 범위에서 남은 작업을 수행하세요. `
      + `${this.hardStopPassNote?.(run) || ''}`
      + `${asksOnceAtStop(this, run) ? HARD_ATTEMPT_RULE : ''}`
      + `${interrupted(this, run) ? '직전 요청은 서버가 꺼져 결과를 받지 못했습니다. 작업 폴더의 지금 상태를 먼저 확인하고, 이미 되어 있는 것은 다시 하지 말고 남은 일을 하세요. ' : ''}`
      + `${run.criteria.some(c => c.type === 'command') ? '완료 조건의 검증 명령은 감독기가 별도로 실행합니다. ' : ''}일반 완료 주장으로 조건을 통과시키지 않습니다. `
      + `에이전트 평가 조건이 있으면 최종 응답을 JSON {"criteria":[{"id":"조건 ID","passed":true,"reason":"근거","issueAnchor":"공통 원문","scopeAnchor":"별도 범위 공통 원문","evidence":[{"id":"근거 ID","quote":"정확한 인용"}]}],"summary":"결과","blocked":false}로 작성하세요. `
      + PACKET_RULE
      + `하위 에이전트나 별도 구현 에이전트를 만들지 마세요.${MEMORY_NOTE_RULE}${SUMMARY_RULE}${this.accessNotice(run)}`;
  },
};
