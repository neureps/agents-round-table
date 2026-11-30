// 프로젝트 활동 목록(2026-10-20): 「지금 뭘 하고 있나」를 한 곳에서 본다. 저널(고급 설정 접힘)과 달리 시간순 한 줄 목록이다.
// 출처는 저장소의 전달(deliveries)과 이벤트(events)다(WO-15 기록 사본과 같은 원본). 모든 글은 maskSecrets를 거치고, 공개 요청에는 회신 전문을 주지 않는다(한 줄 요약만).
import { m } from '../../public/i18n/index.js';
import { nextGoalsText } from './autopilot/common.js';
import { maskSecrets } from '../core/diagnostics.js';
import { check } from '../core/util.js';
import { firstLine } from '../core/text.js';
import { actorFrom } from '../core/actor.js';

const key = name => m(`srvgoals.activity.${name}`);
const KIND_TEXT = { intake: key('kind.intake'), intake_suggest: key('kind.intakeSuggest'), intake_goals: key('kind.intakeGoals'), autopilot_next: key('kind.autopilotNext'), handoff_summary: key('kind.handoffSummary'), work: key('kind.work'),
  review: key('kind.review'), decision: key('kind.decision'), verify: key('kind.verify'), nudge: key('kind.nudge'), user_chat: key('kind.userChat'), chat_check: key('kind.instructionCheck') };
const STATUS_TEXT = { succeeded: key('status.succeeded'), failed: key('status.failed'), refused: key('status.refused'), uncertain: key('status.uncertain'), abandoned: key('status.abandoned'), not_sent: key('status.notSent'), canceled: key('status.canceled') };
const AUTO_STEP = (step, by) => {
  const [name, arg] = String(step).split(':');
  const text = { 'submit-round': key('step.submitRound'), 'confirm-spec': key('step.confirmSpec'), 'start-goal': m('srvgoals.activity.step.startGoal', String(Number(arg) + 1)), 'ask-next': key('step.askNext'),
    fill: m('srvgoals.activity.step.fill', String(arg)), done: key('step.done'), 'next-goals': nextGoalsText(arg), 'night-hold': key('step.nightHold'), 'night-pass': key('step.nightPass'),
    'morning-resume': key('step.morningResume'), 'needs-person': key('step.needsPerson'), 'stopped-by-failures': key('step.stoppedByFailures'),
    'stopped-by-repeat': key('step.stoppedByRepeat'), 'stopped-by-budget': key('step.stoppedByBudget'), 'budget-rejudged': key('step.budgetRejudged'), 'stopped-by-goal-failures': key('step.stoppedByGoalFailures'),
    'budget-declined': key('step.budgetDeclined'), resume: key('step.resume'), stop: key('step.stop'), 'mode:auto': key('step.modeAuto'), 'mode:step': key('step.modeStep'),
    'budget:on': key('step.budgetOn'), 'budget:off': key('step.budgetOff') }[name];
  return m('srvgoals.activity.autoStep', key(by === 'auto' ? 'byAuto' : 'byMode'), text ?? name, by && by !== 'auto' ? String(by) : '');
};
// 활동 한 줄: 한국어 문장과 키를 함께 낸다.
const line = msg => ({ text: String(msg), textMsg: msg });

export const activity = {
  // 반환: { items: [{ id, at, kind, text, detail? }], at } — 최신순 최대 limit개. redact(외부 주소)이면 detail(회신 전문)이 없다.
  projectActivity(projectId, options = {}) {
    const { summaryOnly = false, limit = 120, since = 0 } = options, redact = actorFrom(options).redact;
    const project = this.store.get('projects', projectId);
    check(project, m('srvgoals.common.noProject'), 404);
    // 읽기만 하므로 공유 행(peek)과 색인으로 읽는다(화면이 자주 묻는다: 운영 계측 호출당 320ms였다).
    const runs = this.store.peekWhere('runs', 'projectId', projectId), runIds = new Set(runs.map(run => run.id));
    // 이 프로젝트가 만든 세션만(다른 프로젝트와 공유한 세션의 일은 섞지 않는다). 이름은 어느 세션이든 찾아 쓴다.
    const sessionsById = new Map([...this.archivedSessions(), ...this.store.peekAll('sessions')].map(s => [s.id, s]));
    const sessionIds = new Set([...sessionsById.values()].filter(s => s.createdFor === projectId).map(s => s.id));
    const nameOf = id => sessionsById.get(id)?.name ?? m('srvgoals.common.agent');
    const items = [];
    // 전달은 목표(runId)와 총괄 세션(sessionId) 색인으로 읽는다(전체를 읽지 않는다). 가장 최근 300건까지만 본다.
    const lead = project.intake?.lead?.sessionId, seen = new Set(), deliveries = [];
    for (const d of [...this.store.peekWhere('deliveries', 'runId', [...runIds]), ...(lead
      ? this.store.peekWhere('deliveries', 'sessionId', lead).filter(x => x.projectId === projectId) : [])]) {
      if (!seen.has(d.id)) { seen.add(d.id); deliveries.push(d); }
    }
    deliveries.sort((a, b) => (b.finishedAt || b.createdAt || 0) - (a.finishedAt || a.createdAt || 0));
    for (const d of deliveries.slice(0, 300)) {
      const kind = KIND_TEXT[d.kind] ?? d.kind;
      if ((d.createdAt || 0) > since) items.push({ id: `d:${d.id}:q`, at: d.createdAt || 0, kind: 'request',
        ...line(m('srvgoals.activity.request', kind, nameOf(d.sessionId))) });
      if (d.finishedAt && d.finishedAt > since) {
        const summary = firstLine(d.summary?.conclusion || d.result || d.reason, 120);
        items.push({ id: `d:${d.id}:r`, at: d.finishedAt, kind: d.status === 'succeeded' ? 'reply' : 'problem',
          deliveryId: d.id, ...line(m('srvgoals.activity.reply', kind, STATUS_TEXT[d.status] ?? d.status, summary)),
          ...(redact || summaryOnly || !d.result ? {} : { detail: maskSecrets(String(d.result)).slice(0, 6000) }) });
      }
    }
    const runTitle = id => firstLine(runs.find(run => run.id === id)?.goal, 60);
    for (const e of this.store.eventsFor({ projectId, runIds: [...runIds], sessionIds: [...sessionIds], since, limit: 400 })) {
      const data = e.data || {};
      let msg = null, kind = 'event';
      const said = (name, ...args) => m(`srvgoals.activity.${name}`, ...args);
      switch (e.kind) {
        case 'project.auto_step': msg = AUTO_STEP(data.step, data.by); kind = 'auto'; break;
        case 'project.decision': msg = said('decision', String(data.label ?? data.kind), String(data.by)); kind = 'decision'; break;
        case 'run.created': msg = said('runCreated', runTitle(data.runId)); break;
        case 'session.created': msg = said('sessionCreated', nameOf(data.sessionId)); break;
        case 'session.reused': msg = said('sessionReused', nameOf(data.sessionId), String(data.role)); break;
        case 'project.intake_started': msg = said('intakeStarted'); break;
        case 'project.intake_confirmed': msg = said('intakeConfirmed'); break;
        case 'project.role_changed': msg = said('roleChanged'); break;
        case 'run.limit': msg = said('runLimit', runTitle(data.runId)); kind = 'problem'; break;
        case 'run.decision_required': msg = said('decisionRequired', runTitle(data.runId)); kind = 'problem'; break;
        case 'run.decision_requested': msg = said('decisionRequested', runTitle(data.runId)); break;
        case 'run.evaluated': msg = said('evaluated', runTitle(data.runId)); break;
        case 'project.records_failed': msg = said('recordsFailed'); kind = 'problem'; break;
        default: continue;
      }
      items.push({ id: `e:${e.seq}`, at: e.at, kind, ...line(msg) });
    }
    items.sort((a, b) => b.at - a.at || (a.id < b.id ? 1 : -1));
    return { items: items.slice(0, limit), at: this.now(), since };
  }
};
