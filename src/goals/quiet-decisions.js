// 방해금지 중 결정 기록(docs/design/QUIET-AUTONOMY-V2.md §7). 방해금지 동안 총괄·리뷰·시스템이 내린 결정을 한 줄씩 남기고,
// 끄는 순간 결정적으로 요약 카드를 만든다. 이후 단계(Q2-4~7)는 recordQuietDecision 하나만 부른다.
// 저장은 meta `quiet-decision:<id>`이고, 기존 ledger 원칙대로 마스킹해 decisions.md 구조화 영역에도 한 줄씩 내보낸다.
import { rememberCardAccess } from './quiet-off-allow.js';
import { check, id, text } from '../core/util.js';
import { accessExplanation, accessCardMsg, needWhat, explainNeed } from './plain-report.js';
import { m, isMsg, setMsg, render } from '../../public/i18n/index.js';
import { kept, msgFields, list, seatPart, errorValue, errorPart } from './quiet/labels.js';
import { existsSync } from 'node:fs';
import path from 'node:path';
import os from 'node:os';
const text_ = text;
// 결정 항목의 승인 확인값(본 결과의 id 등): quiet/delegate/apply.js의 payloadOf와 같은 규칙(그 모듈이 이 모듈을 불러 순환이 되므로 여기에 둔다).
const payloadOf = item => Object.fromEntries(Object.entries({ planDigest: item.planDigest, goalDigest: item.goalDigest, seen: item.resultId, decisionVersion: item.decisionVersion,
  reportHash: item.reportHash, artifactHash: item.artifactHash, ledgerDigest: item.ledgerDigest }).filter(([, v]) => v !== undefined));
import { cleanLine } from '../core/text.js';
import { RECORD_PAGE, RECORD_PAGE_MAX, RECORD_MAX_EVIDENCE, RECORD_MAX_ALTERNATIVES } from './quiet/constants.js';
import { GOAL_HARD_STATES, quietEnabled } from './quiet-v2.js';
import { transition } from './run-state.js';
import { quietReasonText } from './quiet/denied-needs.js';
import { normalizeNeeds, needsGap, autoAddable, needText, needTextMsg, shellPolicyLines, HARD_NEED_NOTE, HARD_NEED_MSG } from './quiet/needs.js';
import { parseAllowedCommand } from './quiet/allowed-commands.js';
import { SAFE_ITEMS } from './safe-commands.js';
import { actorFrom, LOCAL_ACTOR } from '../core/actor.js';
import { executionEnded } from './states.js';
import { holdsGoalSlot } from './run-lifecycle.js';
import { maskSecrets } from '../core/diagnostics.js';
import { require as requirePermission } from '../core/permissions.js';
import { projectLanguage, projectText, inEnglish, storedText } from '../core/reply-language.js';
import { APP_CONTEXT_HEAD, stripAppContext } from './app-context.js';

export const DECISION_KINDS = Object.freeze(['assumption', 'scope_choice', 'review_resolution', 'disagreement', 'retry', 'recovery', 'skipped', 'hard_stop', 'access_denied', 'idle', 'provisional_done']);
export const DECIDERS = Object.freeze(['lead', 'reviewer', 'system']);
const CHAT_DECIDER = 'user';      // 사용자가 총괄 대화로 직접 지시한 것(C5): 엔진이 viaChat으로만 남긴다
export const FOLLOW_UPS = Object.freeze(['none', 'confirm', 'resume']);
export const KIND_LABEL = Object.freeze({ assumption: '가정', scope_choice: '범위 해석', review_resolution: '리뷰 반영', disagreement: '의견 불일치', retry: '재시도',
  recovery: '복구', skipped: '건너뜀', hard_stop: '반드시 멈출 일', access_denied: '접근 거절', idle: '쉼', provisional_done: '임시 완료' });
export const kindMsg = kind => m(`srvquiet.kind.${kind}`);
// plain-report.js·access-card.js가 만든 권한 종류 이름(문자열)을 같은 글자의 키로. 모르는 이름은 그대로 둔다.
const WHAT_KINDS = ['readFolder', 'writeFolder', 'safeCommand', 'allowedCommand', 'network', 'shell', 'modelCopy', 'other'];
const whatPart = text => { const kind = WHAT_KINDS.find(k => String(m(`srvquiet.what.${k}`)) === text);return kind ? m(`srvquiet.what.${kind}`) : String(text); };
// 문장 키가 있는 칸만 옮겨 담는다(기록 행 → 화면 행).
const msgsOf = (row, ...fields) => Object.fromEntries(fields.filter(f => row[`${f}Msg`]).map(f => [`${f}Msg`, row[`${f}Msg`]]));
const GROUPS = Object.freeze({ resume: 'resume', confirm: 'confirm', none: 'none' });
const RESUMABLE = new Set(['paused', 'blocked', 'limit_reached', 'awaiting_user']);

const isCommandNeed = need => need?.kind === 'allowedCommand' || need?.kind === 'safeCommand';
const needsSignature = row => normalizeNeeds(row.needs).map(n => `${n.kind}:${n.value}`).sort().join('|');
const metaKey = key => `quiet-decision:${key}`;
const isDecision = row => row?.kind === 'quiet-decision';

function normalizeEntry(entry) {
  check(entry && typeof entry === 'object' && !Array.isArray(entry), m('srvquiet.record.form'));
  check(DECISION_KINDS.includes(entry.kind), m('srvquiet.record.kind'));
  check(DECIDERS.includes(entry.decidedBy) || (entry.decidedBy === CHAT_DECIDER && entry.viaChat === true), m('srvquiet.record.decider'));
  const followUp = entry.followUp ?? 'none';
  check(FOLLOW_UPS.includes(followUp), m('srvquiet.record.followUp'));
  const summary = cleanLine(entry.summary, 300);
  check(summary.length > 0, m('srvquiet.record.summary'));
  const review = (entry.review ?? []).map(row => {
    check(row && [1, 2].includes(row.round) && ['pass', 'fail'].includes(row.verdict), m('srvquiet.record.review'));
    const alternatives = (row.alternatives ?? []).slice(0, RECORD_MAX_ALTERNATIVES).map(a => cleanLine(a, 300)).filter(Boolean);
    return { round: row.round, verdict: row.verdict, alternatives };
  });
  check(review.length <= 2, m('srvquiet.record.reviewMax'));
  const reversible = entry.reversible && typeof entry.reversible === 'object' && entry.reversible.checkpoint
    ? { checkpoint: cleanLine(entry.reversible.checkpoint, 200) } : null;
  return { decisionKind: entry.kind, decidedBy: entry.decidedBy, followUp, summary, rationale: cleanLine(entry.rationale, 2000), goalTitle: cleanLine(entry.goalTitle, 200),
    runId: typeof entry.runId === 'string' && /^[A-Za-z0-9._:-]{1,160}$/.test(entry.runId) ? entry.runId : null, review,
    evidence: (entry.evidence ?? []).slice(0, RECORD_MAX_EVIDENCE).map(e => cleanLine(e, 200)).filter(Boolean), reversible, needs: normalizeNeeds(entry.needs),
    provisional: entry.provisional && typeof entry.provisional.criterionId === 'string' ? { criterionId: cleanLine(entry.provisional.criterionId, 80) } : null,
    // 문장 키: 화면은 키를 한국어로 풀어 옆 문자열과 같을 때만 쓴다(잘리거나 고쳐진 문장은 문자열 그대로 보인다).
    ...Object.fromEntries(['summary', 'rationale', 'goalTitle'].filter(f => isMsg(entry[f])).map(f => [`${f}Msg`, entry[f]])) };
}
// 필요한 접근 각 항목에 지금 정책이 이미 덮는지(covered)와 앱이 정책에 직접 더할 수 있는지(auto)를 붙인다.
const annotateNeeds = (project, row) => {
  if (!row.needs?.length) return row;
  const gap = needsGap(project, row.needs);
  return { ...row, needs: row.needs.map(need => ({ ...need, covered: !gap.some(g => g.kind === need.kind && g.value === need.value), auto: autoAddable(need) })) };
};
const projectRows = (store, projectId) => store.where('meta', 'projectId', projectId).filter(isDecision);
const byRecency = (a, b) => (b.at - a.at) || (a.id < b.id ? 1 : a.id > b.id ? -1 : 0);
const publicRow = row => ({ id: row.id.slice('quiet-decision:'.length), generation: row.quietGeneration, at: row.at, runId: row.runId, goalTitle: row.goalTitle, kind: row.decisionKind,
  kindLabel: KIND_LABEL[row.decisionKind], decidedBy: row.decidedBy, summary: row.summary, rationale: row.rationale, review: row.review, evidence: row.evidence,
  reversible: row.reversible, needs: row.needs ?? [], provisional: row.provisional ?? null, followUp: row.followUp, resolvedAt: row.resolvedAt ?? null, resolution: row.resolution ?? null,
  ...msgsOf(row, 'summary', 'rationale', 'goalTitle'), kindLabelMsg: kindMsg(row.decisionKind) });

// 같은 kind가 이어지는 followUp=none 항목을 한 행으로 묶는다(최근 순 목록 기준, 원본 ID 목록 포함). 한 건뿐이면 원래 행 그대로다.
export function collapseRows(rows) {
  const out = [];
  let run = [];
  const flush = () => {
    if (run.length === 1) out.push(run[0]);
    else if (run.length > 1) out.push({ collapsed: true, kind: run[0].kind, kindLabel: KIND_LABEL[run[0].kind], followUp: 'none', ids: run.map(r => r.id), count: run.length,
      at: run[0].at, oldestAt: run.at(-1).at, generation: run[0].generation, ...msgFields('summary', m('srvquiet.record.collapsed', kindMsg(run[0].kind), run.length)), kindLabelMsg: kindMsg(run[0].kind) });
    run = [];
  };
  for (const row of rows) {
    const plain = row.followUp === 'none' && !row.resolvedAt;
    if (plain && run.length && run[0].kind === row.kind) { run.push(row);continue; }
    flush();
    if (plain) run = [row]; else out.push(row);
  }
  flush();
  return out;
}
const rowKey = row => `${row.at}:${row.collapsed ? row.ids[0] : row.id}`;

export const quietDecisions = {
  // 방해금지가 꺼져 있거나 generation이 맞지 않으면 기록하지 않고 false를 돌려준다. 형식이 틀린 항목은 400이다.
  recordQuietDecision(projectId, entry = {}) {
    const normalized = normalizeEntry(entry);
    // 접근 부족으로 건너뛴 목표(다시 진행할 것)에는 그 목표에서 거절된 접근 후보를 필요한 접근(needs)으로 붙인다. 등록할 수 없는 것은 이유를 근거 칸에 남긴다.
    if (normalized.runId && normalized.followUp === 'resume' && ['access_denied', 'skipped'].includes(normalized.decisionKind)) {
      const owner = this.store.get('runs', normalized.runId), denied = owner?.quietDeniedAccess || [];
      if (denied.length) {
        normalized.summary = cleanLine(quietReasonText(owner, normalized.summary), 300);
        normalized.needs = normalizeNeeds([...normalized.needs, ...denied.map(d => d.need).filter(Boolean)]);
        const problems = denied.filter(d => d.problem).map(d => `${d.original}: ${d.problem}`);
        if (problems.length) {
          const why = m('srvquiet.record.deniedProblems', kept(normalized, 'rationale'), list('slash', denied.filter(d => d.problem).map(d => m('srvquiet.pair.colon', String(d.original), kept(d, 'problem')))));
          normalized.rationale = cleanLine(why, 2000);normalized.rationaleMsg = why;
        }
      }
    }
    const ckpt = normalized.reversible ? null : (normalized.runId && this.store.get('runs', normalized.runId)?.quietCheckpoint?.ref) || null;      // 목표 시작 전 체크포인트(Q2-5)
    if (ckpt) normalized.reversible = { checkpoint: cleanLine(ckpt, 200) };
    return this.store.transaction(() => {
      const project = this.store.get('projects', projectId);
      if (!project || !quietEnabled(project)) return false;
      const generation = entry.quietGeneration ?? project.quietMode.generation;
      if (generation !== project.quietMode.generation) return false;
      const key = id(), at = Number.isSafeInteger(entry.at) ? entry.at : this.now();
      const row = { id: metaKey(key), kind: 'quiet-decision', projectId, quietGeneration: generation, at, ...normalized,
        itemKey: typeof entry.itemKey === 'string' ? entry.itemKey : (project.quietLoop?.generation === generation ? project.quietLoop.itemKey ?? null : null) };      // 5번(추가 필드): 어느 루프 항목을 처리하다 남긴 기록인지(처리함 표시를 증거로 바꾸는 근거)
      this.store.put('meta', row);
      this.adjustQuietCounts(project, null, row);
      this.store.put('projects', project);
      this.decisionRecord?.(projectId, 'quiet_decision', row.id, { at, role: normalized.decidedBy === 'system' ? 'system' : normalized.decidedBy, channel: 'quiet', runId: row.runId,
        reference: key, action: normalized.followUp, details: { generation, decision: normalized.decisionKind, decidedBy: normalized.decidedBy, followUp: normalized.followUp, summary: normalized.summary } });
      return publicRow(row);
    });
  },
  // 프로젝트에 두는 미처리 개수(상태 요약의 배지용). resolve·기록 때마다 맞춘다.
  adjustQuietCounts(project, before, after) {
    const counts = project.quietRecord ||= { resumeOpen: 0, confirmOpen: 0 };
    const open = row => (row && !row.resolvedAt ? row.followUp : null);
    const prev = open(before), next = open(after);
    if (prev === next) return;
    if (prev === 'resume') counts.resumeOpen = Math.max(0, counts.resumeOpen - 1);
    if (prev === 'confirm') counts.confirmOpen = Math.max(0, counts.confirmOpen - 1);
    if (next === 'resume') counts.resumeOpen++;
    if (next === 'confirm') counts.confirmOpen++;
  },
  quietDecisionList(projectId, { generation = null, group = null, cursor = null, limit = RECORD_PAGE } = {}) {
    const project = this.store.get('projects', projectId);
    check(project, m('srvquiet.error.noProject'), 404);
    check(group === null || GROUPS[group], m('srvquiet.record.group'));
    const all = projectRows(this.store, projectId);
    const generations = [...new Set(all.map(r => r.quietGeneration))].sort((a, b) => b - a);
    const wanted = generation === null || generation === '' ? (generations[0] ?? null) : Number(generation);
    check(wanted === null || Number.isSafeInteger(wanted), m('srvquiet.record.generation'));
    const rows = all.filter(r => (wanted === null || r.quietGeneration === wanted) && (group === null || r.followUp === group)).sort(byRecency).map(publicRow).map(row => annotateNeeds(project, row));
    const collapsed = group === 'none' || group === null ? collapseRows(rows) : rows;
    const start = cursor ? collapsed.findIndex(r => rowKey(r) === cursor) + 1 : 0;
    check(!cursor || start > 0, m('srvquiet.record.cursor'));
    const size = Math.min(Math.max(1, Number(limit) || RECORD_PAGE), RECORD_PAGE_MAX), page = collapsed.slice(start, start + size);
    const summaries = this.store.where('meta', 'projectId', projectId).filter(r => r.kind === 'quiet-summary');
    return { items: page, next: start + size < collapsed.length ? rowKey(page.at(-1)) : null, total: collapsed.length, generation: wanted, group,
      generations: generations.map(g => { const s = summaries.find(x => x.generation === g);return { generation: g, startedAt: s?.startedAt ?? null, endedAt: s?.endedAt ?? null, current: quietEnabled(project) && project.quietMode.generation === g }; }),
      summary: wanted === null ? null : (summaries.find(x => x.generation === wanted) ?? null),
      counts: { resumeOpen: project.quietRecord?.resumeOpen ?? 0, confirmOpen: project.quietRecord?.confirmOpen ?? 0 }, quietOn: quietEnabled(project) };
  },
  // action: resume(막힌 목표 재개 또는 새 목표 후보) | confirm(맞음으로 닫기) | revise(note로 수정 목표 후보). 후보까지만 만들고 시작은 일반 경로(계획 확인)를 따른다.
  resolveQuietDecision(projectId, decisionId, { action, note } = {}, { allowQuietOn = false, ...services } = {}) {
    const peek = this.store.get('meta', metaKey(decisionId));
    if (isDecision(peek) && peek.projectId === projectId && peek.decisionKind === 'provisional_done') return this.resolveProvisionalDone(projectId, decisionId, { action, note }, services);
    check(['resume', 'confirm', 'revise'].includes(action), m('srvquiet.record.action'));
    return this.store.transaction(() => {
      const project = this.store.get('projects', projectId);
      check(project, m('srvquiet.error.noProject'), 404);
      check(allowQuietOn || !quietEnabled(project), m('srvquiet.record.quietOn'), 409);
      const row = this.store.get('meta', metaKey(decisionId));
      check(isDecision(row) && row.projectId === projectId, m('srvquiet.record.notFound'), 404);
      check(!row.resolvedAt, m('srvquiet.record.resolved'), 409);
      check(row.followUp === (action === 'resume' ? 'resume' : 'confirm'), m(action === 'resume' ? 'srvquiet.record.onlyResume' : 'srvquiet.record.onlyConfirm'), 409);
      const before = { ...row }, at = this.now();
      let resolution;
      if (action === 'confirm') resolution = { action, at };
      else if (action === 'revise') {
        const body = text(note, '수정 내용', 2000);
        const candidate = this.addGoalCandidate(project, `${projectText(project, '수정', 'Fix')}: ${row.goalTitle || row.summary}`.slice(0, 120), `${cleanLine(body, 2000)}\n(${projectText(project, '방해금지 중 가정', 'Assumption made in Quiet Mode')}: ${row.summary})`);
        resolution = { action, at, note: cleanLine(body, 2000), candidateIndex: candidate.index };
      } else {
        const run = row.runId ? this.store.get('runs', row.runId) : null;
        if (run && !['completed', 'cancelled'].includes(run.status)) {
          resolution = { action, at, runId: run.id, ...this.resumeBlockedGoal(run) };
        } else {
          const candidate = this.addGoalCandidate(project, (row.goalTitle || row.summary).slice(0, 120), `${row.summary}${row.rationale ? `\n${row.rationale}` : ''}`);
          resolution = { action, at, candidateIndex: candidate.index };
        }
      }
      row.resolvedAt = at;row.resolution = resolution;
      this.store.put('meta', row);
      this.adjustQuietCounts(project, before, row);
      this.store.put('projects', project);
      this.store.event('project.quiet_decision_resolved', { projectId, decisionId, action }, at);
      return publicRow(row);
    });
  },
  // 결정 프롬프트에 넣을 최근 사용자 대화 지시(최대 5건, 건당 500자, 마스킹). 사용자가 보낸 말만 보고 총괄의 회신은 넣지 않는다.
  quietUserNotes(project) {
    const rows = this.store.all('deliveries').filter(d => d.projectId === project.id && d.kind === 'user_chat' && typeof d.userText === 'string' && d.userText.trim())
      .sort((a, b) => (a.createdAt || 0) - (b.createdAt || 0)).slice(-5);
    const allowed = this.store.peekWhere?.('runs', 'projectId', project.id)?.filter(r => r.hardStopPass && !['completed', 'cancelled'].includes(r.status))      // 화면에서 「이번 한 번 허용」한 것: 같은 이유로 다시 세우지 않게
      .map(r => ({ createdAt: r.hardStopPass.at, userText: projectText(project, `목표 ${r.seq || ''}에서 반드시 멈출 일 「${r.hardStopPass.why}」을(를) 화면에서 이번 한 번 허용했습니다.`, `Allowed once on screen: the hard stop “${storedText(project, r.hardStopPass, 'why')}” in goal ${r.seq || ''}.`) })) || [];
    return [...rows, ...allowed].sort((a, b) => (a.createdAt || 0) - (b.createdAt || 0)).slice(-6).map(d => ({ at: new Date((d.createdAt || 0) + 9 * 3600e3).toISOString().replace('T', ' ').slice(0, 16) + ' KST', text: maskSecrets(cleanLine(d.userText, 500)) }));
  },
  // 목표 본문에 붙일 사용자 대화 지시: 항목을 중간에서 자르지 않는다. 글자 수 한도(합계 8000자)를 넘으면 오래된 항목부터 통째로 뺀다. 가장 최근 항목은 길어도(12000자까지) 통째로 남긴다.
  quietUserNotesFull(project, { budget = 8000, newestMax = 12000 } = {}) {
    const rows = this.store.all('deliveries').filter(d => d.projectId === project.id && d.kind === 'user_chat' && typeof d.userText === 'string' && d.userText.trim())
      .sort((a, b) => (b.createdAt || 0) - (a.createdAt || 0));
    const out = [];let used = 0;
    for (const d of rows) {
      const text = maskSecrets(String(d.userText).trim()).slice(0, newestMax);
      if (out.length && used + text.length > budget) break;
      out.push({ at: new Date((d.createdAt || 0) + 9 * 3600e3).toISOString().replace('T', ' ').slice(0, 16) + ' KST', text });used += text.length;
      if (out.length >= 5) break;
    }
    return out.reverse();
  },
  // 계획 승인으로 시작하는 목표의 본문에 붙이는 맥락: 지금 자율 정책이 허용한 접근과 사용자가 대화로 준 최근 지시·승인. 후보 제목만 받은 실행 세션이 승인을 모르고 「접근 없음」으로 멈추지 않게 한다.
  // 이미 앞선 목표의 맥락 블록이 본문에 들어 있으면(다시 시작·분할·수정으로 본문을 옮겨 온 경우) 떼어 내고 새로 한 번만 붙인다.
  withAccessContext(text, project) {
    return `${stripAppContext(text)}${this.goalAccessContext(project)}`;
  },
  goalAccessContext(project) {
    const policy = project.autonomyPolicy, notes = this.quietUserNotesFull(project), lines = [];
    const say = (korean, english) => projectText(project, korean, english);      // 영어 프로젝트는 블록 전체가 영어(한국어 프로젝트의 글자는 그대로)
    if (policy?.readFolders?.length) lines.push(say(`읽기만 허용된 폴더(쓰기 금지): ${policy.readFolders.join(', ')}`, `Read-only folders (no writing): ${policy.readFolders.join(', ')}`), say('그 폴더 안 검색(Grep·Glob)은 거부 규칙이 확인된 Claude 세션에서만 됩니다. 거절되면 파일 이름을 아는 경우 Read, 모르면 목록 파일이나 README를 먼저 읽으세요(하위 폴더도 같은 규칙입니다).',
      'Searching inside those folders (Grep, Glob) works only in a Claude session whose deny rules were confirmed. If it is denied, use Read when you know the file name; otherwise read an index file or the README first (subfolders follow the same rule).'));
    if (policy?.allowedCommands?.length) lines.push(say(`사용자가 승인한 명령(이 형식 그대로만, 방해금지 중에도 실행 가능): ${policy.allowedCommands.join(' ; ')}`, `Commands the user allowed (exactly in this form; they may run in Quiet Mode too): ${policy.allowedCommands.join(' ; ')}`));
    if (policy?.readExclude?.length) {
      const skip = policy.readExclude.slice(0, 4).map(g => `-g '!${g}'`).join(' ');
      lines.push(say(`읽을 수 없는 경로(어떤 폴더 안이든 읽기·검색 금지, 내용을 찾지도 말 것): ${policy.readExclude.join(', ')}`, `Paths you must not read (no reading or searching them in any folder, and do not look for their contents): ${policy.readExclude.join(', ')}`),
        say(`폴더 내용을 훑는 검색(rg·grep -r 등)에는 제외 인자를 붙이세요: ${skip}. 붙이지 않으면 거절되거나 사용자에게 묻습니다.`, `Add exclude arguments to searches that scan folder contents (rg, grep -r and so on): ${skip}. Without them the search is denied or the user is asked.`));
    }
    const shellLines = shellPolicyLines(policy, projectLanguage(project.language) !== null);
    lines.push(...shellLines);
    if (policy && quietEnabled(project)) {
      if (policy.shell?.workFolder === true) lines.push(say('작업 폴더 셸이 허용돼 있으므로 node·python 실행과 파일 만들기는 할 수 있습니다. 명령을 묶어도(&&·;·|) 되고, 위 「계속 막히는 것」에 걸리는 명령만 거절됩니다.', 'The work folder shell is allowed, so you can run node and python and create files. You may chain commands (&&, ;, |); only commands listed above as still blocked are denied.'));
      else lines.push(say('작성한 코드는 `node --check <작업 폴더 안 파일>`로 구문을 확인할 수 있습니다(구문만 보고 실행하지 않습니다). 파일마다 명령을 하나씩 따로 내세요(for·&&·;·| 로 묶으면 거절됩니다). 코드 실행은 허용되지 않습니다.', 'You can check the syntax of code you write with `node --check <file in the work folder>` (it checks syntax only and runs nothing). Use one command per file (commands joined with for, &&, ; or | are denied). Running code is not allowed.'));
    }
    if (notes.length) lines.push(say('사용자가 대화로 준 최근 지시·승인:', 'Recent instructions and approvals from chat:'), ...notes.map(n => `- ${n.at}: ${n.text}`));
    return lines.length ? `\n\n${APP_CONTEXT_HEAD[say('ko', 'en')]}\n${lines.join('\n')}` : '';
  },
  // 접근 부족으로 건너뛴 목표가 그 뒤 정책이 바뀌었거나 사용자 대화로 지시를 받았는지: 그렇다면 같은 목표를 다시 실행하는 것은 반복이 아니라 새 시도다.
  accessChangedSince(project, run) {
    const skipped = projectRows(this.store, project.id).filter(r => r.runId === run.id && r.decisionKind === 'access_denied').sort(byRecency)[0];
    if (!skipped) return false;
    return (project.autonomyPolicy?.updatedAt || 0) > skipped.at
      || this.store.all('deliveries').some(d => d.projectId === project.id && d.kind === 'user_chat' && (d.createdAt || 0) > skipped.at);
  },
  // 결정함 항목: 접근 부족으로 건너뛴 기록 중 정책에 더할 접근이 있고 아직 처리하지 않은 것 하나가 항목 하나(「필요한 접근: … — 정책에 더하고 다시 시작」). 항상 사용자 클릭.
  quietNeedItems(project) {
    const why = need => {
      if (need.kind === 'allowedCommand') return m('srvquiet.pair.colon', String(need.value), parseAllowedCommand(need.value).errorMsg || m('srvquiet.card.cannotRegister'));
      return m('srvquiet.card.notAddable', needTextMsg(need));
    };
    const seen = new Set();
    const open = this.store.peekWhere('meta', 'projectId', project.id).filter(isDecision).filter(r => !r.resolvedAt && r.needs?.length && !r.recheck);
    // 그 목표에 「다시 진행할」 카드가 있으면 거절할 때마다 남긴 낱개 카드는 그 카드가 대신한다(같은 접근을 두 번 묻지 않는다).
    const covered = new Set(open.filter(r => r.followUp === 'resume' && r.runId).map(r => r.runId));
    return open.filter(r => !(r.followUp === 'none' && r.decisionKind === 'access_denied' && covered.has(r.runId))).sort(byRecency).map(row => {      // 읽기만 한다(공유 조회: 쓰기가 없으면 다시 해석하지 않음)
      if (row.accessGap) { const owner = row.runId ? this.store.peek('runs', row.runId) : null;if (!owner || !['awaiting_user', 'blocked'].includes(owner.status)) return null; }      // 결함 68: 막혀 기다리던 목표가 이미 풀렸다 — 카드는 보이지 않는다
      const sig = needsSignature(row);
      if (seen.has(sig)) return null;      // 같은 접근을 요구하는 기록은 한 장으로 합친다(누르면 같은 값의 다른 기록도 함께 처리한다)
      seen.add(sig);
      const rowNeeds = normalizeNeeds(row.needs);      // 값 뒤의 「 · 설명」은 떼어 낸 뒤 판정한다(이미 저장된 기록도 같다)
      const plan = this.accessCardPlan(project, rowNeeds), gap = plan.pick, manual = plan.left.map(l => l.n);
      if (!plan.pick.length && !plan.left.length && !plan.info.length) return null;
      const key = row.id.slice('quiet-decision:'.length);
      const notes = manual.length ? m('srvquiet.card.notes', list('slash', manual.map(why))) : '';
      const common = { id: `quietneed:${project.id}:${key}`, projectId: project.id, runId: row.runId ?? undefined, ...msgFields('who', seatPart('lead')), here: true, quietRecordId: key };
      if (!gap.length) {      // 더할 수 있는 접근이 없다: 허용 버튼 없이 이유와 다른 방법을 사용자 말로 보여 주고 「확인함」으로 닫을 수 있다
        const owner = row.runId ? this.store.get('runs', row.runId) : null;
        if (owner && executionEnded(owner.status)) return null;      // 이 카드를 만든 목표가 이미 끝났거나 건너뛰어졌다: 할 일이 없으니 자동으로 닫는다
        if (!manual.length) return null;      // 안내만 남았고 열 것도 막힌 것도 없다(Codex에서 명령 안내뿐): 카드가 필요 없다
        const whatsManual = list('dot', [...new Set(manual.map(needWhat))].map(whatPart));
        // access-card.js가 준 이유가 명령 형식 오류 문장이면 그 키를 쓴다.
        const leftWhy = l => { const parsed = isCommandNeed(l.n) ? parseAllowedCommand(l.n.value) : null;if (l.why === HARD_NEED_NOTE) return HARD_NEED_MSG;return parsed?.errorMsg && parsed.error === l.why ? parsed.errorMsg : String(l.why); };
        // 자세히 보기의 원문 줄(plain-report.js): 「종류: 값」 모양이면 종류 이름만 키로 바꾼다.
        const rawPart = n => { const raw = explainNeed(n).raw, what = needWhat(n), head = `${what}: `;return raw.startsWith(head) ? m('srvquiet.pair.colon', whatPart(what), raw.slice(head.length)) : raw; };
        const reasonText = quietReasonText(null, row.summary);
        return { ...common, kind: 'accessneed', ...msgFields('title', m('srvquiet.card.manualTitle', whatsManual)), info: false, notify: false, openPolicy: project.id,
          ...msgFields('summary', m('srvquiet.card.manualSummary')),
          ...msgFields('detail', list('lines', [m('srvquiet.card.needed', whatsManual), m('srvquiet.card.situation'),
            m('srvquiet.card.reason', list('slash', plan.left.map(l => m('srvquiet.pair.dash', String(l.n.value), leftWhy(l))))),
            m('srvquiet.card.otherWay'),
            m('srvquiet.card.more', list('slash', manual.map(rawPart)), reasonText === row.summary ? kept(row, 'summary') : reasonText, notes, plan.info.length ? m('srvquiet.card.info', plan.info.join(' / ')) : '')])),
          options: [{ id: 'ack', ...msgFields('label', m('srvquiet.card.ack')), text: 'none' }] };
      }
      const whats = list('dot', [...new Set(gap.map(p => p.what))].map(whatPart));      // 경로·명령 원문은 제목에 쓰지 않는다
      const count = plan.pick.length + plan.left.length;
      const pickable = plan.pick.map((p, index) => ({ index, kind: p.kind, what: p.what, value: p.value, risky: p.risky, canWrite: p.canWrite, ...(p.whatMsg ? { whatMsg: p.whatMsg } : {}), ...(p.valueMsg ? { valueMsg: p.valueMsg } : {}) }));
      const stated = quietReasonText(null, row.summary), cardWhy = stated === row.summary ? kept(row, 'summary') : stated, more = row.rationale ? kept(row, 'rationale') : '';      // 이유 문장도 화면 언어로(결함 124)
      return { ...common, kind: 'accessneed', ...msgFields('title', count > 1 ? m('srvquiet.card.countTitle', count) : m('srvquiet.card.whatTitle', whats)), notify: true, info: false, needList: pickable, ...(plan.left.length || plan.info.length ? { openPolicy: project.id } : {}),
        ...msgFields('summary', m('srvquiet.card.needSummary', whats)),
        ...msgFields('detail', accessCardMsg(plan, isMsg(cardWhy) || isMsg(more) ? m('srvcards.space', ...[cardWhy, more].filter(x => String(x))) : `${cardWhy} ${more}`.trim())),
        recommendation: 'addrestart',
        options: [{ id: 'addrestart', ...msgFields('label', m('srvquiet.card.addRestart')), text: 'none', confirm: true },
          { id: 'deny', ...msgFields('label', m('srvquiet.card.deny')), text: 'none' }] };
    }).filter(Boolean);
  },
  // 「더하고 다시 시작」: 사용자가 직접 누른 한 번의 요청으로 방해금지 끄기 → 정책에 필요한 접근 더하기 → 다시 켜기 → 건너뛴 목표 재개를 한다.
  // 총괄·대화 지시·방해금지 루프는 부를 수 없고(사용자 클릭만), 정책에 더하는 것은 읽기 폴더와 안전 명령 항목뿐이다. 네트워크·모델 복사는 따로 허용해야 한다(manual로 돌려준다).
  // 필요한 접근을 정책에 더한다(방해금지 끄기 → 정책 갱신 → 다시 켜기). 호출하는 쪽이 「사용자 클릭」과 권한을 이미 확인했다.
  async widenPolicyWithNeeds(projectId, needs, { max, inPlace = false } = {}) {
    needs = normalizeNeeds(needs, { max });
    const manual = needs.filter(n => !autoAddable(n));
    const batchWrites = needs.filter(n => n.kind === 'writeFolder').map(n => path.resolve(n.value.startsWith('~/') ? path.join(os.homedir(), n.value.slice(1)) : n.value));
    const inBatchWrite = n => n.kind === 'readFolder' && batchWrites.some(root => { const rel = path.relative(root, path.resolve(n.value.startsWith('~/') ? path.join(os.homedir(), n.value.slice(1)) : n.value));return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel)); });
    const allGap = needsGap(this.store.get('projects', projectId), needs.filter(autoAddable), { max }).filter(n => !inBatchWrite(n));      // 같이 올린 쓰기 폴더 안의 읽기 요청은 쓰기 폴더가 포함한다
    // 아직 없는 읽기 폴더는 정책에 넣을 수 없다(존재하는 폴더만 허용): 다른 항목까지 거절되지 않게 따로 빼 「직접 처리」로 돌려준다.
    const missing = allGap.filter(n => n.kind === 'readFolder' && !existsSync(n.value.startsWith('~/') ? path.join(os.homedir(), n.value.slice(1)) : n.value));
    for (const n of missing) manual.push({ ...n, ...msgFields('note', m('srvquiet.policy.folderMissing')) });
    const gap = allGap.filter(n => !missing.includes(n));
    const wasOn = quietEnabled(this.store.get('projects', projectId));
    if (wasOn && !inPlace) this.setProjectQuietMode(projectId, false);
    let changed = false;
    try {
      if (gap.length) {
        const { policy } = await this.autonomyPolicyView(projectId), input = { expectedRevision: policy.revision };
        const folders = gap.filter(n => n.kind === 'readFolder').map(n => n.value);
        if (folders.length) input.readFolders = [...(policy.readFolders || []), ...folders];
        const ids = gap.filter(n => n.kind === 'safeCommand').map(n => n.value);
        const commands = gap.filter(n => n.kind === 'allowedCommand').map(n => n.value);
        if (commands.length) input.allowedCommands = [...(policy.allowedCommands || []), ...commands];
        if (ids.length) {
          const isTest = id => SAFE_ITEMS.find(item => item.id === id)?.group === 'check';
          input.tools = { safeCommands: [...policy.tools.safeCommands, ...ids.filter(id => !isTest(id))], testCommands: [...policy.tools.testCommands, ...ids.filter(isTest)] };
        }
        const shells = gap.filter(n => n.kind === 'shell').map(n => n.value), writes = gap.filter(n => n.kind === 'writeFolder').map(n => n.value);
        if (shells.length) input.shell = Object.fromEntries(shells.map(v => [v, true]));
        if (writes.length) input.writeFolders = [...(policy.writeFolders || []), ...writes];
        changed = (await this.setAutonomyPolicy(projectId, input, { inPlace })).changed === true;
        for (const n of gap.filter(n => n.kind === 'shell' || n.kind === 'writeFolder'))      // 켠 범위를 사용자 결정으로 결정 기록(decisions.md)에 남긴다
        {
          const english = inEnglish(this.store.get('projects', projectId)), stamp = new Date(this.now() + 9 * 3600 * 1000).toISOString().replace('T', ' ').slice(0, 16);
          void this.recordDecisionLine?.(projectId, english ? `${stamp} · autonomy policy · ${cleanLine(render(needTextMsg(n), 'en'), 300)} · turned on by user click`
            : `${stamp} · 자율 정책 · ${cleanLine(needText(n), 300)} · 사용자 클릭으로 켬`);
        }
      }
    } catch (error) {
      let reopenNote = null;
      if (wasOn && !inPlace) try { this.setProjectQuietMode(projectId, true); } catch (reopen) { reopenNote = errorPart(reopen, 160); }      // 켜지지 않으면 꺼진 채라는 사실과 이유를 함께 알린다
      if (reopenNote !== null) { const joined = m('srvquiet.policy.reopenFailed', errorValue(error), reopenNote);error.message = String(joined);error.msg = joined; }
      throw error;
    }
    if (wasOn && !inPlace) this.setProjectQuietMode(projectId, true);
    return { manual, changed, wasOn: wasOn && !inPlace };
  },
  // 결함 60: 권한 요청을 거절한다 — 정책은 바꾸지 않고 카드를 닫는다(멈춘 목표는 그대로 두고 다시 시작하지 않는다). 같은 필요로 나중에 다시 올라오면 새 기록이라 새 카드가 된다. 넓히는 일이 아니라 사용자·총괄 누구든 할 수 있다.
  denyNeeds(projectId, decisionId, action = 'needs_denied') {
    const project = this.store.get('projects', projectId), row = this.store.get('meta', metaKey(decisionId));
    check(project, m('srvquiet.error.noProject'), 404);
    check(isDecision(row) && row.projectId === projectId, m('srvquiet.record.notFound'), 404);
    check(!row.resolvedAt && row.needs?.length, m('srvquiet.record.noGrant'), 409);
    const sig = needsSignature(row), at = this.now(), closed = [];
    for (const target of projectRows(this.store, projectId).filter(r => !r.resolvedAt && r.needs?.length && (r.id === row.id || needsSignature(r) === sig))) {      // 한 장으로 합쳐 보인 같은 요청도 함께 닫는다
      const fresh = this.store.get('meta', target.id), before = { ...fresh };
      fresh.resolvedAt = at;fresh.resolution = { action, at, ...(target.id === row.id ? {} : { duplicateOf: row.id }) };
      this.store.put('meta', fresh);
      const owner = this.store.get('projects', projectId);this.adjustQuietCounts(owner, before, fresh);this.store.put('projects', owner);
      closed.push(target.id);
    }
    this.store.event('project.quiet_needs_denied', { projectId, decisionId, closed: closed.length, action }, at);
    return { denied: action === 'needs_denied', acknowledged: action === 'needs_acknowledged', closed: closed.length, policyChanged: false };
  },
  // 같은 접근을 요구해 한 장으로 합쳐 보인 다른 기록도 같은 클릭으로 처리한다(다시 진행할 목표가 있으면 같이 다시 연다).
  closeDuplicateNeeds(projectId, done, changed) {
    const sig = needsSignature(done);
    for (const other of projectRows(this.store, projectId).filter(r => !r.resolvedAt && r.needs?.length && r.id !== done.id && needsSignature(r) === sig)) {
      const key = other.id.slice('quiet-decision:'.length);
      try {
        if (other.followUp === 'resume') this.resolveQuietDecision(projectId, key, { action: 'resume' }, { allowQuietOn: true });
        else {
          const fresh = this.store.get('meta', metaKey(key)), at = this.now(), before = { ...fresh };
          fresh.resolvedAt = at;fresh.resolution = { action: 'needs_added', at, changed, duplicateOf: done.id };
          this.store.put('meta', fresh);
          const owner = this.store.get('projects', projectId);this.adjustQuietCounts(owner, before, fresh);this.store.put('projects', owner);
        }
      } catch { /* 처리하지 못한 중복 기록은 그대로 두어 다음에 다시 보인다 */ }
    }
  },
  // picks: 카드에서 고른 항목 번호(없으면 전부), writes: 그중 읽기 폴더를 쓰기 폴더로 바꿔 허용할 번호(계획이 쓰기를 읽기로 잘못 적었을 때의 회복, 결함 68).
  async addNeedsAndRestart(projectId, decisionId, services = {}, { picks = null, writes = [] } = {}) {
    check(!services.viaChat && !services.quietLead, m('srvquiet.record.userWidens'), 403);
    requirePermission(actorFrom(services), 'widenPolicy');
    const project = this.store.get('projects', projectId), row = this.store.get('meta', metaKey(decisionId));
    check(project, m('srvquiet.error.noProject'), 404);
    check(isDecision(row) && row.projectId === projectId, m('srvquiet.record.notFound'), 404);
    check(!row.resolvedAt && row.needs?.length, m('srvquiet.record.noNeeds'), 409);
    const plan = this.accessCardPlan(project, row.needs);      // 카드가 보인 목록과 같은 계산: 번호는 이 목록의 순서다
    let chosen = plan.pick.map((_, i) => i);
    const toWrite = new Set((writes || []).map(Number));
    if (picks !== null) {
      chosen = [...new Set(picks.map(Number))].filter(i => Number.isInteger(i) && plan.pick[i]);
      check(chosen.length > 0, m('srvquiet.record.pick'), 400);
    }
    const allowed = chosen.flatMap(i => plan.pick[i].expands.map(n => (toWrite.has(i) && n.kind === 'readFolder' ? { kind: 'writeFolder', value: n.value } : n)));
    // 다시 시작할 목표가 없는 카드(도는 중에 거절된 접근)는 방해금지를 끄지 않고 정책에만 더한다: 끄면 진행 중인 판단과 이번 기간의 기록이 끊긴다.
    const widened = await this.widenPolicyWithNeeds(projectId, allowed, { inPlace: row.followUp !== 'resume' && !row.accessGap }), { changed, wasOn } = widened;
    const missing = new Set(widened.manual.map(n => `${n.kind}:${n.value}`));      // 사람이 카드에서 허용한 것을 남긴다: 방해금지가 꺼져 있어도 Claude가 다시 묻지 않는 범위
    const granted = this.store.get('projects', projectId);
    this.store.put('projects', rememberCardAccess(granted, normalizeNeeds(allowed).filter(n => !missing.has(`${n.kind}:${n.value}`))));
    const manual = [...widened.manual, ...plan.left.map(l => l.n)];      // 앱이 열지 못한 것은 그대로 돌려준다
    if (row.followUp !== 'resume') {      // 다시 진행할 목표가 없는 기록(총괄이 결정과 함께 올린 접근): 정책에 더하고 기록을 처리한 것으로 닫는다
      const fresh = this.store.get('meta', metaKey(decisionId)), at = this.now(), before = { ...fresh };
      fresh.resolvedAt = at;fresh.resolution = { action: 'needs_added', at, changed };
      this.store.put('meta', fresh);
      const owner = this.store.get('projects', projectId);this.adjustQuietCounts(owner, before, fresh);this.store.put('projects', owner);
      this.store.event('project.quiet_needs_added', { projectId, decisionId, changed, manual: manual.length }, at);
      this.closeDuplicateNeeds(projectId, row, changed);
      return { policyChanged: changed, restarted: wasOn, manual, resolution: { action: 'needs_added', result: 'closed' } };
    }
    let resolution;
    if (row.accessGap) {      // 결함 68: 막힌 목표 카드 — 정책에 더한 뒤 기록을 닫고 목표를 다시 진행시킨다
      const run = row.runId ? this.store.get('runs', row.runId) : null, at = this.now(), fresh = this.store.get('meta', metaKey(decisionId)), before = { ...fresh };
      const restart = run ? await this.restartAfterAccess(run, normalizeNeeds(row.needs), services) : { result: 'not_resumable' };
      fresh.resolvedAt = at;fresh.resolution = { action: 'needs_added', at, changed, runId: row.runId, ...restart };
      this.store.put('meta', fresh);
      const owner = this.store.get('projects', projectId);this.adjustQuietCounts(owner, before, fresh);this.store.put('projects', owner);
      this.store.event('project.quiet_needs_added', { projectId, decisionId, changed, manual: manual.length }, at);
      this.closeDuplicateNeeds(projectId, row, changed);
      return { policyChanged: changed, restarted: false, manual, resolution: fresh.resolution };
    }
    try { resolution = this.resolveQuietDecision(projectId, decisionId, { action: 'resume' }, { allowQuietOn: true }).resolution; }
    catch (error) { resolution = { action: 'resume', result: 'not_resumed', ...msgFields('reason', errorPart(error, 300)) }; }
    this.store.event('project.quiet_needs_added', { projectId, decisionId, changed, manual: manual.length }, this.now());
    this.closeDuplicateNeeds(projectId, row, changed);
    return { policyChanged: changed, restarted: wasOn, manual, resolution };
  },
  // 임시 완료(사용자 확인 대기)의 처리: 확인하면 정식 완료(그 목표의 확인 결정에 「승인」), 거절하면 목표를 다시 연다(「수정 요청」, 이유 필수). 방해금지가 꺼진 뒤에만, 사용자가 직접.
  async resolveProvisionalDone(projectId, decisionId, { action, note } = {}, services = {}) {
    check(['confirm', 'reject'].includes(action), m('srvquiet.record.provisionalAction'));
    check(!services.viaChat && !services.quietLead, m('srvquiet.record.userOnly'), 403);
    const project = this.store.get('projects', projectId), row = this.store.get('meta', metaKey(decisionId));
    check(project, m('srvquiet.error.noProject'), 404);
    check(!quietEnabled(project), m('srvquiet.record.quietOn'), 409);
    check(isDecision(row) && row.projectId === projectId && row.decisionKind === 'provisional_done', m('srvquiet.record.notFound'), 404);
    check(!row.resolvedAt, m('srvquiet.record.resolved'), 409);
    const run = row.runId ? this.store.get('runs', row.runId) : null;
    check(run && !['completed', 'cancelled'].includes(run.status), m('srvquiet.record.goalGone'), 409);
    const items = this.decisions({ actor: services.actor }).items;
    const item = items.find(i => i.kind === 'confirm' && i.runId === run.id && i.criterionId === row.provisional?.criterionId);
    check(item, m('srvquiet.record.noOpenConfirm'), 409);
    const text = action === 'reject' ? text_(note, '거절 이유') : undefined;
    if (action === 'reject' && this.provisionalReopenBusy(run)) {      // 같은 프로젝트에서 다른 목표가 진행 중이면 바로 열지 않고 끝난 뒤에 다시 연다(한 프로젝트에 목표 하나)
      const at = this.now(), fresh = this.store.get('meta', metaKey(decisionId)), before = { ...fresh };
      fresh.resolvedAt = at;fresh.resolution = { action: 'reopen_waiting', at, note: cleanLine(text, 300) };
      this.store.put('meta', fresh);
      const owner = this.store.get('projects', projectId);this.adjustQuietCounts(owner, before, fresh);this.store.put('projects', owner);
      const waiting = this.store.get('runs', run.id);waiting.reopenPending = { note: cleanLine(text, 300), at, decisionId };this.store.put('runs', waiting);
      this.store.event('project.quiet_decision_resolved', { projectId, decisionId, action: 'reopen_waiting' }, at);
      return publicRow(fresh);
    }
    await this.answerDecision({ id: item.id, option: action === 'confirm' ? 'approve' : 'reject', ...(text ? { text } : {}), ...payloadOf(item) }, { actor: services.actor, ...(services.defaultCwd ? { defaultCwd: services.defaultCwd } : {}) });
    const at = this.now(), fresh = this.store.get('meta', metaKey(decisionId)), before = { ...fresh };
    fresh.resolvedAt = at;fresh.resolution = { action: action === 'confirm' ? 'completed' : 'reopened', at, ...(text ? { note: cleanLine(text, 300) } : {}) };
    this.store.put('meta', fresh);
    const owner = this.store.get('projects', projectId);this.adjustQuietCounts(owner, before, fresh);this.store.put('projects', owner);
    const current = this.store.get('runs', run.id);
    if (current?.provisionalDone) { delete current.provisionalDone;this.store.put('runs', current); }
    this.store.event('project.quiet_decision_resolved', { projectId, decisionId, action: fresh.resolution.action }, at);
    return publicRow(fresh);
  },
  // 거절로 다시 열려는 목표가 있는 프로젝트에 다른 진행 중인 목표(임시 완료·아침 확인 대기는 제외)가 있는가.
  provisionalReopenBusy(run) {
    return this.store.all('runs').some(r => r.projectId === run.projectId && r.id !== run.id && holdsGoalSlot(this.store.get('projects', r.projectId), r));
  },
  // 대기 중이던 거절을 다시 연다: 진행 중인 목표가 없어지면 그 목표의 확인 결정에 「수정 요청」을 넣는다. 주기 점검에서 부른다(방해금지와 무관).
  provisionalReopenTick() {
    for (const run of this.store.where('runs', 'status', 'awaiting_user')) {
      const pending = run.reopenPending;
      if (!pending || run.status !== 'awaiting_user' || this.reopenJobs.has(run.id) || this.provisionalReopenBusy(run)) continue;
      this.reopenJobs.add(run.id);
      this.reopenProvisional(run.id).catch(() => {}).finally(() => this.reopenJobs.delete(run.id));
    }
  },
  async reopenProvisional(runId) {
    const run = this.store.get('runs', runId), pending = run?.reopenPending;
    if (!pending || run.status !== 'awaiting_user') return false;
    const row = this.store.get('meta', metaKey(pending.decisionId));
    const item = this.decisions({ actor: LOCAL_ACTOR }).items.find(i => i.kind === 'confirm' && i.runId === run.id && i.criterionId === row?.provisional?.criterionId);
    if (!item) return false;
    await this.answerDecision({ id: item.id, option: 'reject', text: pending.note, ...payloadOf(item) }, { actor: LOCAL_ACTOR });
    const current = this.store.get('runs', runId);
    if (current) { delete current.reopenPending;delete current.provisionalDone;this.store.put('runs', current); }
    const fresh = this.store.get('meta', metaKey(pending.decisionId));
    if (fresh?.resolution?.action === 'reopen_waiting') { fresh.resolution = { ...fresh.resolution, action: 'reopened', reopenedAt: this.now() };this.store.put('meta', fresh); }
    this.store.event('project.quiet_decision_resolved', { projectId: run.projectId, decisionId: pending.decisionId, action: 'reopened' }, this.now());
    return true;
  },
  // 새 목표 후보: 확정된 접수의 첫 목표 후보 목록에 추가한다(시작은 계획 확인을 거친다).
  addGoalCandidate(project, title, description) {
    check(project.intake?.status === 'confirmed', m('srvquiet.record.candidateIntake'), 409);
    const goal = { title: cleanLine(title, 120) || projectText(project, '이어서 진행', 'Continue'), description: cleanLine(description, 4000) };
    const index = project.intake.firstGoals.length;
    project.intake.firstGoals.push(goal);
    (project.intake.goalChoices ||= []).push({ id: id(), index, status: 'proposed' });
    return { index, goal };
  },
  // 막힌 목표 재개: skipped·stopped_hard는 일시정지로 되돌린 뒤 일반 재개 경로를 탄다. 일반 경로가 거절하면 일시정지로 남기고 이유를 기록한다.
  resumeBlockedGoal(run) {
    if (GOAL_HARD_STATES.includes(run.status)) {
      transition(run, 'paused');setMsg(run, 'reason', m('srvquiet.record.humanResume'));this.store.put('runs', run);
    } else if (!RESUMABLE.has(run.status)) return { result: 'not_resumable', status: run.status };
    this.clearAccessBlock(run);      // 사용자가 카드에서 이어 가기로 한 것: 명시적 재개
    try { this.change(run.id, 'resume', { person: true });return { result: 'resumed' }; }      // 부르는 곳은 모두 사용자의 선택(기록의 「이어서 진행」·접근 허용·한 번 허용)이다
    catch (error) { return { result: 'left_paused', ...msgFields('reason', errorPart(error, 300)) }; }
  },
  // 끄는 순간 호출한다: 이번 방해금지 기간(generation)의 요약 카드를 기록에서 결정적으로 만든다(모델 호출 없음, 총괄 서술 leadNarrative는 비워 둔다).
  writeQuietSummary(projectId, generation, { startedAt, endedAt }) {
    const rows = projectRows(this.store, projectId).filter(r => r.quietGeneration === generation).sort(byRecency);
    const top = followUp => rows.filter(r => r.followUp === followUp && !r.resolvedAt).slice(0, 5).map(r => ({ id: r.id.slice('quiet-decision:'.length), kind: r.decisionKind, goalTitle: r.goalTitle, summary: r.summary, ...msgsOf(r, 'goalTitle', 'summary') }));
    const completed = this.store.where('meta', 'projectId', projectId).filter(m => m.kind === 'goal-checkpoint' && m.createdAt >= startedAt && m.createdAt <= endedAt).length;
    const card = { id: `quiet-summary:${projectId}:${generation}`, kind: 'quiet-summary', projectId, generation, startedAt, endedAt,
      counts: { completed, skipped: rows.filter(r => r.decisionKind === 'skipped').length, hardStops: rows.filter(r => r.decisionKind === 'hard_stop').length, ...(rows.some(r => r.decisionKind === 'provisional_done' && !r.resolvedAt) ? { provisionalOpen: rows.filter(r => r.decisionKind === 'provisional_done' && !r.resolvedAt).length } : {}),
        assumptions: rows.filter(r => r.decisionKind === 'assumption').length, resumeOpen: rows.filter(r => r.followUp === 'resume' && !r.resolvedAt).length,
        confirmOpen: rows.filter(r => r.followUp === 'confirm' && !r.resolvedAt).length, decisions: rows.length },
      resume: top('resume'), confirm: top('confirm'),
      checkpoints: [...new Set(rows.map(r => r.reversible?.checkpoint).filter(Boolean))].sort().slice(0, 20),
      leadNarrative: this.store.get('projects', projectId)?.quietNarrative?.generation === generation ? this.store.get('projects', projectId).quietNarrative.text : null };
    this.store.put('meta', card);
    return card;
  }
};
