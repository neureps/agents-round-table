// 일반 모드와 방해금지의 차이를 정해진 연결 지점으로 제공한다. 일반 목표 경로(scheduler·evaluate·goals·dispatch·decisions·autopilot)는 「방해금지인가」를 직접 묻지 않고 여기 이름 붙은 질의를 부른다.
// 질의는 방해금지가 꺼져 있으면 일반 모드의 기존 값을 돌려준다. 각 함수의 본문은 옛 인라인 분기와 같다(동작 보존).
import { quietEnabled, quietRunning, quietLimitsExempt } from '../quiet-v2.js';
import { quietDeliveryPlan } from '../quiet-policy.js';
import { quietLoopKey } from './loop-key.js';
import { m, isMsg, setMsg } from '../../../public/i18n/index.js';
import { inEnglish } from '../../core/reply-language.js';
import { kept, msgFields } from './labels.js';
import { isAppInterface } from '../../agents/providers/index.js';

const projectOf = (engine, run) => (run?.projectId ? engine.store.get('projects', run.projectId) : null);

// ---------- autopilot ----------
// 목표 자리·아침 확인 대기 판정은 run-lifecycle.js로 옮겼다(여기는 같은 이름의 별칭).
export { waitsForMorning, holdsGoalSlot } from '../run-lifecycle.js';

// ---------- scheduler ----------
// 방해금지 running 중 앱 연결이 아닌(CLI) 세션의 목표는 일반 복구(앱 전용)가 풀 수 없고 15초마다 reason만 덮어쓴다: 방해금지 가드가 재연결·재개를 맡는다.
export const ownsRestartRecovery = (engine, run) => quietRunning(projectOf(engine, run)) && engine.runSessionIds(run).some(sid => !isAppInterface(engine.store.get('sessions', sid)));
// 공유 하드웨어가 없어 예약 단계를 건너뛰었다: 방해금지 기록(none)을 남긴다(요청을 저장한 뒤에만 부른다).
export const onHardwareSkipped = (engine, runId) => engine.quietNoteHardwareSkipped(runId);

// ---------- evaluate ----------
// 회신이 요구한 JSON 형식이 아니면(방해금지 중에만) 형식 수정 요청으로 고쳐 받는다. 못 고치면 같은 실패(format)로 센다.
export const onReplyShape = (engine, run, delivery, signal) => engine.quietFormatGate(run, delivery, signal);

// ---------- goals ----------
// 방해금지 중에는 목표별 시간·반복·요청 수 한도가 없다.
export const limitsExempt = (engine, run) => quietLimitsExempt(engine, run);
// 쉬는 방해금지는 새 목표·사용자 메시지로 깨어난다.
export const wake = (engine, projectId, source) => engine.quietWake(projectId, source);

// ---------- dispatch ----------
// 이 전달에 실행 허가 창구(Claude 승인 도구·Codex on-request)를 연결하는가: 목표별로 켠 목표, 또는 방해금지 running(정책 순서로 판정해 사용자에게 묻지 않는다)의 쓰기 작업 요청(작업·후속·리마인드)만.
export const asksApprovals = (engine, run, delivery, owner) => (engine.run(run.id).askApprovals === true || quietRunning(owner)) && ['work', 'nudge'].includes(delivery.kind);
// 방해금지 전에 만들어진 「사용자에게 실제 알림」 결정 요청 본문은 방해금지가 켜진 뒤에는 보내지 않는다(사용자는 응답할 수 없다).
export const USER_NOTICE_MARKS = ['[사용자에게 실제 알림]', '[Notify the user for real]'];
export const oldUserNoticeBlocked = (engine, delivery, projectId, body) => delivery.kind === 'decision' && Boolean(projectId) && quietEnabled(engine.store.get('projects', projectId)) && USER_NOTICE_MARKS.some(mark => String(body || '').includes(mark));
// 방해금지 중 전달 계획: Claude 허용 목록은 정책 목록으로만, ssh 별칭 규칙은 승인 도구로(P8), writeInFolder=false면 Claude 외 공급자는 읽기 전용(P7).
export const deliveryPlan = (project, session, granted) => quietDeliveryPlan({ project, session, granted });
// 거절·승인 요청으로 전달이 끝난 세션의 다음 상태: 방해금지가 켜져 있으면 기다릴 사람이 없으므로 쓸 수 있는 상태(idle), 아니면 승인을 기다린다(approval_required).
export const refusedSessionState = (engine, run) => (quietEnabled(projectOf(engine, run)) ? 'idle' : 'approval_required');

// ---------- decisions ----------
// 방해금지 running 중 총괄이 ask_user로 끝낸 결정(권장안 있음)은 총괄이 「수정 지시로 진행」(fix)을 고를 수 있게 한다(사용자 목록에는 없다).
export function addQuietOptions(engine, items) {
  for (const item of items) {
    if (item.kind !== 'decision' || !item.recommendation || item.options.some(o => o.id === 'fix')) continue;
    const owner = item.runId && engine.store.get('projects', engine.store.get('runs', item.runId)?.projectId);
    if (quietRunning(owner)) item.options = [{ id: 'fix', ...msgFields('label', m('srvquiet.card.fix')), text: 'required' }, ...item.options];
  }
}
// 방해금지 running 프로젝트별로 루프가 실제로 집을 항목만 잠근다(처리 대상이 아닌 항목·이미 처리한 항목은 그대로 사용자 몫).
export function lockQuietItems(engine, items) {
  // 대신 결정이 실패해 사용자 몫이 된 항목은 카드 본문 맨 앞에 그 사유 한 줄을 붙인다(방해금지 기록만 보는 사용자가 놓치지 않게).
  for (const item of items) {
    if (item.info) continue;
    const pid = item.projectId || (item.runId ? engine.store.peek('runs', item.runId)?.projectId : null), owner = pid && engine.store.peek('projects', pid);      // 읽기만 한다(공유 행)
    const failed = owner?.quietLoopFailed && owner.quietLoopFailed.generation === owner.quietMode?.generation ? owner.quietLoopFailed.keys?.[quietLoopKey(item)] : null;
    if (failed) {
      const why = kept(failed, 'text'), detail = item.detail ? kept(item, 'detail') : '';
      Object.assign(item, msgFields('quietFailure', why));
      if (isMsg(why) || isMsg(detail)) setMsg(item, 'detail', m('srvquiet.card.failedPrefix', why, detail));
      else item.detail = `⚠ ${failed.text}${item.detail ? `\n${item.detail}` : ''}`;
    }
  }
  const picks = new Map();
  for (const item of items) {
    if (item.info) continue;
    const pid = item.projectId || (item.runId ? engine.store.peek('runs', item.runId)?.projectId : null), owner = pid && engine.store.peek('projects', pid);      // 읽기만 한다(공유 행)
    if (!quietRunning(owner)) continue;
    if (item.extraConfirm) { item.notify = false;continue; }      // 사용자가 직접 결정하는 카드는 보이되, 방해금지 중에는 종·알림을 울리지 않는다(아침 묶음에서 다룬다)
    if (!picks.has(pid)) picks.set(pid, new Set(engine.quietLoopCandidates(owner, items).map(i => i.id)));
    if (!picks.get(pid).has(item.id)) continue;
    const loop = owner.quietLoop?.itemId === item.id && owner.quietLoop.generation === owner.quietMode.generation ? owner.quietLoop : null;
    item.quietLock = { reviewing: Boolean(loop), stage: loop?.stage ?? null, round: loop?.round ?? null, since: loop?.since ?? null, kind: item.kind };
  }
}
// 총괄이 검토 중인 항목은 사용자가 답할 수 없다(루프 자신이 답하는 경우는 예외).
export const heldByLoop = (engine, itemId, services) => !services.quietLead && Boolean(engine.quietLoopHeldBy(itemId));

// ---------- autopilot ----------
// 방해금지 중에는 자동 진행 모드를 바꿀 수 없다(끄고 바꾼다).
export const autopilotModeLocked = project => quietEnabled(project);
// 방해금지 running 중에는 연속 실패 한도로 자동 진행을 멈추지 않는다(연속 skip·무진척 보호 조건(idle)이 대신한다).
export const failureStopExempt = project => quietRunning(project);
// 방해금지 running 중에는 밤에도 멈추지 않는다.
export const nightPauseExempt = project => quietRunning(project) || project?.autopilot?.nightRun === true;      // 방해금지 중이거나, 프로젝트가 「밤에도 진행」을 켰으면 00–07시에도 새 목표를 시작한다
// 방해금지 running 중에는 자동 진행 기본 예산(5/3/360)을 적용하지 않는다.
export const defaultBudgetExempt = project => quietRunning(project);
// 방해금지 running 중 연속 skip 3개·무진척 3개면 쉰다(보호 조건). 쉬었으면 true.
export const restsOnNoProgress = (engine, projectId, runs) => quietRunning(engine.store.get('projects', projectId)) && engine.quietIdleCheck(engine.store.get('projects', projectId), runs);
// 방해금지 running 중 총괄의 남은 일 확인이 쉬는 조건: 재시작으로 끊긴 확인을 멈추지 않고 다시 확인한다.
export const resumesAskAfterRestart = project => quietRunning(project);

// ---------- 설정 고치기 ----------
// 방해금지가 켜져 있는 동안은 역할을 바꾸거나 자율 정책을 고칠 수 없다(끄고 고친 뒤 다시 켠다).
export const editLocked = project => quietEnabled(project);
// ---------- prompts ----------
// 방해금지 중에 보내는 총괄 결정 요청문에 붙는 안내(사용자는 응답할 수 없다). 꺼져 있으면 빈 문자열.
export const decisionPromptSuffix = (engine, run, kind) => (kind === 'decision' && run.projectId && quietEnabled(engine.store.get('projects', run.projectId))
  ? inEnglish(engine.store.get('projects', run.projectId)) ? '\n\n[Quiet Mode] The user cannot answer now. Instead of ask_user, give a recommendation and its evidence, and write the effect of each option in options. Leave ask_user only for hard stops or things that truly need the user’s confirmation (new permissions or material, a change of scope or completion criteria, irreversible work).' : '\n\n[방해금지] 사용자는 지금 응답할 수 없습니다. ask_user 대신 권장안(recommendation)과 근거를 내고, 선택지(options)마다 영향을 적으세요. 반드시 멈출 일이거나 사용자 확인이 꼭 필요한 일(새 권한·자료, 범위·완료 기준 변경, 되돌릴 수 없는 작업)만 ask_user로 남기세요.' : '');
