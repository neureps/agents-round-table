import { allowableStop } from './hard-stop-allowable.js';
import { executionEnded } from './states.js';
// 이어가기 항목의 출처/실행/검증을 연결한다. 문서의 완료 주장은 실행 검증으로 승격하지 않는다.
import { check } from '../core/util.js';
import { shaJson as sha, cleanLine } from '../core/text.js';
import { plainText, plainTitle, plainReason, plainReasonMsg } from './plain-report.js';
import { titleKey } from './autopilot/common.js';
import { actorFrom } from '../core/actor.js';
import { quietReasonText } from './quiet/denied-needs.js';
import { m, setMsg, render, isMsg } from '../../public/i18n/index.js';
import { stripAppContext } from './app-context.js';
import { clipKeep } from '../core/clip-msg.js';
import { projectText } from '../core/reply-language.js';
const say = (field, msg) => setMsg({}, field, msg);
const pick = (value, msg) => clipKeep(value, msg);
export const continuationDigest = ledger => sha({ contractDigest: ledger.contractDigest, contractRevision: ledger.contractRevision, contract: ledger.contract,
  items: ledger.items.map(i => ({ id: i.id, contentDigest: i.contentDigest, status: i.status,
  runId: i.runId, runVersion: i.runVersion, verification: i.verification, exclusion: i.exclusion })) });
// 앱이 목표 본문 끝에 붙이는 「허용된 접근」 맥락(goalAccessContext)은 계획 후보의 글이 아니다: 비교할 때 뗀다.
const withoutAppContext = text => stripAppContext(text).trim();
// 「목표 고치기」가 뒤에 붙이는 수정 지시는 계획 후보의 글을 바꾼 것이 아니다(결함 137): 비교할 때 뗀다.
const withoutFixes = text => String(text ?? '').split(/\n\n\[(?:수정 지시|Fix instruction)\] /)[0].trim();
function verification(run) {
  if (run.status !== 'completed' || !run.criteria?.length) return null;
  const evidence = run.criteria.map(c => ({ criterion: c, last: c.evidence?.at(-1) }));
  if (evidence.some(({ criterion, last }) => criterion.status !== 'passed' || !last?.passed || last.version !== run.version)) return null;
  return evidence.map(({ criterion, last }) => ({ criterionId: criterion.id, evidenceId: last.id, version: last.version, source: last.source,
    ...(last.hash ? { hash: last.hash } : {}), ...(last.deliveryId ? { deliveryId: last.deliveryId } : {}) }));
}
// 건너뛰거나 취소한 목표의 일을 뒤의 목표가 이미 끝냈는가: 그 목표의 결과 파일(명령 조건의 절대 경로 인자, 목표 본문의 「쓰기: <경로>」 줄)을 같은 프로젝트의 더 나중에 만든 완료·검증된 목표가 같은 경로로 갖고 있으면 「대체됨」이다.
// 같은 결과 파일이라는 근거만 쓴다(제목이 비슷하다는 것은 근거가 아니다). 근거는 항목에 남긴다(supersededBy).
const outputKeys = run => {
  const keys = new Set();
  for (const c of run?.criteria || []) if (c.type === 'command') for (const a of c.args || []) if (typeof a === 'string' && a.startsWith('/') && a.length > 2) keys.add(a);
  for (const m of String(run?.description || run?.goal || '').matchAll(/^\s*쓰기:\s*(\/\S+)/gm)) keys.add(m[1].replace(/[.,;)]+$/, ''));
  return keys;
};
const SUPERSEDABLE = new Set(['skipped', 'cancelled', 'stopped_hard', 'limit_reached', 'failed']);
const goalKey = run => String(run?.goal ?? '').replace(/\s+/g, ' ').trim();
export function supersededBy(run, runs) {
  if (!run || !SUPERSEDABLE.has(run.status)) return null;
  const mine = outputKeys(run);
  if (!mine.size) {      // 결과 파일이 없으면 같은 목표 문장을 뒤에서 완료·검증한 목표가 있는지만 본다
    const key = goalKey(run);
    const twin = key.length >= 20 ? [...runs].filter(r => r.id !== run.id && r.status === 'completed' && (r.createdAt || 0) > (run.createdAt || 0) && goalKey(r) === key && verification(r)).sort((a, b) => (a.createdAt || 0) - (b.createdAt || 0))[0] : null;
    return twin ? { runId: twin.id, runVersion: twin.version, files: [], rule: 'same-goal-text' } : null;
  }
  for (const later of [...runs].filter(r => r.id !== run.id && r.status === 'completed' && (r.createdAt || 0) > (run.createdAt || 0)).sort((a, b) => (a.createdAt || 0) - (b.createdAt || 0))) {
    if (!verification(later)) continue;
    const shared = [...outputKeys(later)].filter(k => mine.has(k));
    if (shared.length) return { runId: later.id, runVersion: later.version, files: shared.slice(0, 3), rule: 'same-output-file' };
  }
  return null;
}
// 멈춘 일의 요약은 160자까지: 잘려도 화면 언어로 읽히게 키를 함께 보낸다.
const cutSummary = (msg, hard) => { if (!hard) return say('summary', msg);const shown = clipKeep(String(msg).slice(0, 160), msg);return isMsg(shown) ? say('summary', shown) : { summary: shown }; };
export const continuation = {
  // persist=false: 조회용. 이어하기 목록을 메모리에서 계산해 돌려줄 뿐 저장하지 않는다(D33). 저장은 쓰는 경로와 엔진 tick이 한다.
  syncContinuation(projectId, { run: updatedRun = null, force = false, persist = true } = {}) {
    if (!projectId) return null;
    const project = this.store.getFresh('projects', projectId), intake = project?.intake;      // 조회(persist:false)가 메모리에서 이어하기 목록을 고쳐 계산하므로 얼린 공유 행이 아닌 복사본을 쓴다
    if (!intake || (!force && !intake.planApprovalRequired && !project.continuation)) return project;
    if (intake.status !== 'confirmed' && !project.continuation) return project;
    const contextDigest = this.completionContractDigest(project);
    const before = JSON.stringify(project), prior = project.continuation || { version: 1, items: [] };
    const runs = this.store.peekWhere('runs', 'projectId', projectId).map(r => updatedRun?.id === r.id ? updatedRun : r);
    if (updatedRun?.projectId === projectId && !runs.some(r => r.id === updatedRun.id)) runs.push(updatedRun);
    const byId = new Map(prior.items.map(i => [i.id, i])), linked = new Set(prior.items.flatMap(i => [...(i.supersededRunIds || []), ...(i.runId ? [i.runId] : [])])), seen = new Set();
    const update = (identity, title, description, run, choice = null) => {
      seen.add(identity);
      if (run) linked.add(run.id);
      const contentDigest = sha({ title, description }), old = byId.get(identity), changed = old && (old.contentDigest !== contentDigest || old.contractDigest !== contextDigest);
      const row = { ...old, id: identity, title, description, contentDigest, contractDigest: contextDigest, origin: choice ? 'candidate' : 'existing-goal',
        runId: run?.id || choice?.runId || null, runVersion: run?.version || null, status: 'pending', verification: null };
      if (changed && old.verification) row.history = [...(old.history || []), { contentDigest: old.contentDigest,
        runId: old.runId, runVersion: old.runVersion, verification: old.verification }];
      const auth = choice && this.planGoalAuthorization(project, choice);
      row.approval = run?.planBasis || (auth ? { approvalId: auth.approvalId, candidateDigest: auth.digest } : null);
      const expected = `${title}\n${description || ''}`.trim();
      const scopeMatched = run?.planBasis?.contractDigest === contextDigest;
      const matched = scopeMatched && (!choice || (run.planBasis?.candidateDigest === this.planCandidateDigest(project, choice)
        && (withoutAppContext(withoutFixes(run.description)) === expected || withoutAppContext(withoutFixes(run.goal)) === expected || (!description && withoutFixes(run.goal) === title))));      // 접수 후보에서 시작한 목표는 goal에 「제목\n설명」이 들어가고 description이 없다
      const verified = run && matched ? verification(run) : null;
      if (verified) { row.status = 'verified'; row.verification = verified; }
      else if (run) row.status = executionEnded(run.status) ? 'unresolved' : 'active';
      else if (choice?.status === 'skipped') row.status = 'skipped';
      row.reason = verified ? '' : run && !scopeMatched ? '시작 당시 사양·자료와 현재 완료 요구가 달라 재확인이 필요합니다.'
        : run ? quietReasonText(run, run.reason) || `실행 상태: ${run.status}` : choice?.dropped ? '계획에서 뺀 후보입니다.' : choice?.status === 'skipped' ? '건너뛴 항목은 완료가 아닙니다.' : '아직 검증된 실행 근거가 없습니다.';
      const replaced = ['unresolved', 'skipped'].includes(row.status) ? supersededBy(run, runs) : null;
      // 계획 후보가 아닌 목표(「+ 새 목표」·분할 목표)가 모든 조건의 근거와 함께 완료됐으면 범위를 다시 물을 일이 아니다: 대체됨이 아니라 「계획 밖에서 완료」로 닫는다.
      const completedOutsidePlan = !replaced && !choice && row.status === 'unresolved' && run?.status === 'completed' && verification(run);
      if (completedOutsidePlan) { row.status = 'superseded'; row.supersededBy = { runId: run.id, runVersion: run.version, files: [], rule: 'completed-outside-plan' };row.reason = '계획 밖 목표로 모든 조건을 근거와 함께 완료했습니다.'; }
      // 근거와 함께 끝난 목표는 「끝내지 못한 일」이 아니다(결함 137). 목표 글이 계획 후보와 달라졌으면 검증으로 올리지 않고 그 사실만 남긴다.
      const completedChanged = !replaced && choice && scopeMatched && row.status === 'unresolved' && run?.status === 'completed' && verification(run);
      if (completedChanged) { row.status = 'superseded';row.supersededBy = { runId: run.id, runVersion: run.version, files: [], rule: 'completed-changed' };row.reason = '계획의 목표를 내용을 바꿔 완료했습니다.'; }
      if (replaced) { row.status = 'superseded'; row.supersededBy = replaced;row.reason = `뒤의 목표(${replaced.runId.slice(0, 8)})가 ${replaced.rule === 'same-goal-text' ? '같은 목표 문장을' : '같은 결과 파일을'} 완료·검증했습니다${replaced.files.length ? `: ${replaced.files.join(', ')}` : ''}`; }
      if (old?.exclusion?.contentDigest === contentDigest && old.exclusion.contractDigest === contextDigest) row.status = 'excluded';
      byId.set(identity, row);
    };
    for (const choice of intake.goalChoices || []) {
      const goal = intake.firstGoals[choice.index];
      if (!goal) continue;
      const identity = choice.id || `${projectId}:${choice.index}`, temporary = choice.runId && byId.get(`run:${choice.runId}`);
      if (temporary && temporary.id !== identity) {
        const stable = byId.get(identity) || {};
        byId.set(identity, { ...stable, history: [...(stable.history || []), { runId: temporary.runId, runVersion: temporary.runVersion,
          verification: temporary.verification, mergedFromTemporary: true }] });
        byId.delete(temporary.id);
      }
      update(identity, goal.title, goal.description || '', runs.find(r => r.id === choice.runId), choice);
    }
    for (const row of prior.items) if (byId.has(row.id) && row.origin === 'existing-goal' && row.runId && !seen.has(row.id)) {
      const run = runs.find(r => r.id === row.runId);
      if (run) update(row.id, row.title, row.description, run);
    }
    for (const run of runs) if (!linked.has(run.id)) update(`run:${run.id}`, run.goal, run.description || '', run);
    for (const [key, row] of byId) if (!seen.has(key)) {
      if (row.contractDigest !== contextDigest && ['verified','excluded','superseded'].includes(row.status)) {
        byId.set(key, { ...row, status: 'unresolved', verification: null, contractDigest: contextDigest,
          history: [...(row.history || []), { runId: row.runId, runVersion: row.runVersion, verification: row.verification, exclusion: row.exclusion }],
          reason: '이전 검증 이후 완료 계약이 바뀌었습니다. 현재 범위를 다시 확인하세요.' });
      } else if (!['verified','excluded','superseded'].includes(row.status))
        byId.set(key, { ...row, status: 'unresolved', reason: '현재 후보 목록에서 빠졌습니다. 완료나 범위 제외로 자동 처리하지 않습니다.' });
    }
    // 같은 내용의 일이 이미 검증돼 끝났으면 남은 「끝내지 못한 일」 카드는 의미가 없다: 자동으로 정리한다(결정함에 쌓여 알림이 계속 가던 문제).
    const verifiedKeys = new Set([...byId.values()].filter(r => r.status === 'verified').map(r => titleKey(plainTitle(r.title))).filter(k => k.length >= 4));
    for (const [key, row] of byId) if (['skipped', 'unresolved'].includes(row.status) && verifiedKeys.has(titleKey(plainTitle(row.title))))
      byId.set(key, { ...row, status: 'superseded', reason: '같은 내용의 일이 이미 끝나 자동으로 정리했습니다.', autoClosed: true });
    project.continuation = { ...prior, contractDigest: contextDigest, items: [...byId.values()],
      documentRecords: (intake.attachments || []).map(({ id, name, hash }) => ({ id, name, hash, status: 'document-unverified' })),
      contract: Object.fromEntries(['scope_out','constraints','limits','hardware','decisions'].filter(k => intake.spec?.[k]).map(k => [k, intake.spec[k]])),
      contractRevision: intake.revision || 0 };
    const currentDigest = continuationDigest(project.continuation);
    if (project.completion?.status === 'verified' && project.completion.ledgerDigest !== currentDigest) {
      project.completionHistory = [...(project.completionHistory || []), project.completion];
      project.completion = { ...project.completion, status: 'reopened' };
      if (project.autopilot) project.autopilot.done = false;
    }
    if (persist && JSON.stringify(project) !== before) this.store.put('projects', project);
    return project;
  },
  continuationEligibility(projectId) {
    const project = this.syncContinuation(projectId, { force: true }), rows = project.continuation.items;
    const runs = this.store.all('runs').filter(r => r.projectId === projectId), runIds = new Set(runs.map(r => r.id));
    const reasonsMsgs = [];
    if (!rows.some(i => i.status === 'verified')) reasonsMsgs.push(m('srvcards.continue.noVerified'));
    const unresolved = rows.filter(i => !['verified','excluded','superseded'].includes(i.status));
    if (unresolved.length) reasonsMsgs.push(m('srvcards.continue.unfinished', unresolved.length, unresolved.map(i => i.title).join(' / ')));
    if (runs.some(r => !executionEnded(r.status))) reasonsMsgs.push(m('srvcards.continue.openGoals'));
    if (this.store.all('deliveries').some(d => (d.projectId === projectId || runIds.has(d.runId))
      && ['uncertain','running','claimed','queued','waiting_for_binding'].includes(d.status))) reasonsMsgs.push(m('srvcards.continue.openDeliveries'));
    const reasons = reasonsMsgs.map(String);
    return { project, ok: !reasons.length, reasons, reasonsMsgs, ledgerDigest: continuationDigest(project.continuation) };
  },
  finalizeContinuation(projectId, reason) {
    const result = this.continuationEligibility(projectId), project = result.project;
    project.completionProposal = { at: this.now(), reason: String(reason || ''), blockers: result.reasons, blockersMsgs: result.reasonsMsgs };
    if (result.ok) {
      const said = reason ? null : m('srvcards.continue.verified');
      project.completion = { status: 'verified', at: this.now(), reason: String(reason || said), ...(said ? { reasonMsg: said } : {}),
        ledgerDigest: result.ledgerDigest, source: 'server-evidence' };
      project.autopilot.done = true;
      project.autopilot.doneReason = project.completion.reason;
      if (said) project.autopilot.doneReasonMsg = said; else delete project.autopilot.doneReasonMsg;
      project.autopilot.stopped = null;
      this.autoNote(project, 'done');
    }
    this.store.put('projects', project);
    return result;
  },
  continuationItems(project) {
    if (!project.continuation) return [];
    // 결함 103: 「이번 한 번 허용」을 기다리는 목표는 그 카드 하나에서 정한다(끝내지 못한 일 카드를 겹쳐 만들지 않는다).
    const eligible = project.continuation.items.filter(i => ['skipped','unresolved'].includes(i.status) && !(i.runId && allowableStop(this.store.peek('runs', i.runId)?.hardStop)));
    const doneKeys = new Set(project.continuation.items.filter(i => i.status === 'verified').map(i => titleKey(plainTitle(i.title))));
    return eligible.map(row => {
      const name = plainTitle(row.title, { plain: row.plain || (row.runId ? this.store.get('runs', row.runId)?.title : '') }), done = doneKeys.has(titleKey(plainTitle(row.title)));
      const reason = plainReasonMsg(row.reason);
      // 결함 86: 방해금지의 반드시 멈출 일로 멈춘 목표는 왜 멈췄는지를 제목·첫 줄에 올리고, 이어 가는 길을 적는다(「다시 하기」만 누르면 같은 곳에서 다시 멈춘다).
      const hard = row.runId && this.store.peek('runs', row.runId)?.status === 'stopped_hard';
      const why = hard ? cleanLine(String(row.reason || '').replace(/^방해금지 중 반드시 멈출 일:\s*/, ''), 160) : '';
      const quietOn = project.quietMode?.enabled === true;
      return { id: `continuation:${project.id}:${row.id}`, kind: 'continuationitem', projectId: project.id,
        title: name, ...say('who', m('srvcards.who.lead')), here: true, notify: true, info: false, ledgerItemId: row.id,
        ledgerDigest: continuationDigest(project.continuation), ...cutSummary(hard ? m('srvcards.continue.hardSummary', why || name) : m('srvcards.continue.summary', name), hard),
        ...say('detail', m('srvcards.lines', ...(hard ? [m('srvcards.continue.hardWhy', why),
            m(quietOn ? 'srvcards.continue.hardHowQuiet' : 'srvcards.continue.hardHow')] : []),
          m('srvcards.continue.work', name), m('srvcards.continue.situation', reason), m('srvcards.continue.need'),
          m(done ? 'srvcards.continue.suggestExclude' : 'srvcards.continue.suggestRedo'),
          m('srvcards.continue.original', cleanLine(row.title, 200), row.reason ? m('srvcards.continue.originalWhy', pick(cleanLine(row.reason, 300), row.reasonMsg)) : ''))),
        recommendation: done ? 'exclude' : 'recheck',
        options: [{ id: 'recheck', ...say('label', m('srvcards.continue.redo')), text: 'none' },
          { id: 'exclude', ...say('label', m('srvcards.continue.exclude')), text: 'required', ...say('hint', m('srvcards.continue.excludeHint')), confirm: true },
          ...(eligible.length > 1 ? [{ id: 'excludeall', ...say('label', m('srvcards.continue.excludeAll', eligible.length)), text: 'none', confirm: true }] : [])] };
    });
  },
  decideContinuationItem(item, option, payload, note, options = {}) {
    const actor = actorFrom(options);
    const project = this.syncContinuation(item.projectId), ledger = project.continuation;
    check(payload?.ledgerDigest === continuationDigest(ledger), m('srvcards.continue.changed'), 409);
    const row = ledger.items.find(i => i.id === item.ledgerItemId);
    check(row && ['skipped','unresolved'].includes(row.status), m('srvcards.continue.checkState'), 409);
    if (option === 'recheck') {
      const oldRun = row.runId && this.store.get('runs', row.runId);
      row.history = [...(row.history || []), { runId: row.runId, runVersion: row.runVersion, verification: row.verification, status: row.status }];
      row.supersededRunIds = [...new Set([...(row.supersededRunIds || []), ...(oldRun ? [oldRun.id] : [])])];
      row.runId = null; row.runVersion = null; row.verification = null; row.status = 'pending'; row.exclusion = null;
      const previous = project.intake.goalChoices.find(c => (c.id || `${project.id}:${c.index}`) === row.id);
      project.intake.goalChoices = project.intake.goalChoices.filter(c => (c.id || `${project.id}:${c.index}`) !== row.id);
      const index = project.intake.firstGoals.length;
      project.intake.firstGoals.push({ title: row.title, description: row.description });
      project.intake.goalChoices.push({ id: row.id, index, status: 'proposed', ...(previous?.files?.length ? { files: [...previous.files] } : {}),
        ...(previous?.filesRevision ? { filesRevision: previous.filesRevision } : {}) });
      project.intake.planApprovalRequired = true;
      this.store.put('projects', project);
      this.syncContinuation(project.id);
      return { proposed: row.id };
    }
    if (option === 'excludeall' && !(typeof note === 'string' && note.trim())) note = projectText(project, '사용자가 지난 범위 확인을 일괄 정리했습니다.', 'The user cleared the earlier scope checks all at once.');      // 일괄 정리는 이유 칸 없이 확인만 받는다(이유는 항목마다 이 글로 남는다)
    check(['exclude', 'excludeall'].includes(option) && typeof note === 'string' && note.trim(), m('srvcards.continue.checkExclude'), 409);
    if (option === 'excludeall') {
      // 한 번에 정리: 지금 미완인 항목 모두에 같은 이유를 각각 기록한다(항목마다 exclusion이 남는다).
      const rows = ledger.items.filter(i => ['skipped', 'unresolved'].includes(i.status));
      for (const r of rows) { r.exclusion = { at: this.now(), by: actor.channel, reason: note.trim(), contentDigest: r.contentDigest, contractDigest: ledger.contractDigest, bulk: true };r.status = 'excluded'; }
      this.store.put('projects', project);
      for (const r of rows) this.store.event('project.scope_excluded', { projectId: project.id, itemId: r.id, bulk: true }, this.now());
      return { excluded: rows.map(r => r.id) };
    }
    row.exclusion = { at: this.now(), by: actor.channel, reason: note.trim(), contentDigest: row.contentDigest, contractDigest: ledger.contractDigest };
    row.status = 'excluded';
    this.store.put('projects', project);
    this.store.event('project.scope_excluded', { projectId: project.id, itemId: row.id }, this.now());
    return { excluded: row.id };
  }
};
