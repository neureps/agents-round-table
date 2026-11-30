// 「이번 한 번 허용」(2026-11-26 사용자 결정): 방해금지의 반드시 멈출 일로 선 목표에서, 사용자가 화면에서 직접 누를 때만 그 동작 하나를 한 번 통과시키고 이어 간다.
// 정책은 바꾸지 않는다. 비밀·자격과 과금 전환은 열지 않는다. 채팅·총괄·대신 결정은 누를 수 없다. 실행 뒤에 찾은 것(사후 감지)에는 허용할 것이 없다.
import { inEnglish, projectText, storedText } from '../core/reply-language.js';
import { check } from '../core/util.js';
import { cleanLine } from '../core/text.js';
import { actorFrom } from '../core/actor.js';
import { require as requirePermission } from '../core/permissions.js';
import { stripWrappers, parseCommand } from './hard-stop.js';
import { continuationDigest } from './continuation.js';
import { transition } from './run-state.js';
import { allowableStop } from './hard-stop-allowable.js';
import { m, setMsg } from '../../public/i18n/index.js';

// 같은 동작인지 비교하는 값: 도구의 명령 원문(셸 감싸기 `bash -lc "…"`는 벗긴다) 또는 파일 경로. 글자가 다르면 다른 동작이다.
export function actionKey(input) {
  if (typeof input?.command === 'string') {
    const { pipelines } = parseCommand(input.command), only = pipelines.length === 1 && pipelines[0].length === 1 ? stripWrappers(pipelines[0][0].argv) : null;
    return `cmd:${(only?.nested.length === 1 ? only.nested[0] : input.command).trim()}`;
  }
  if (Array.isArray(input?.command)) { const stripped = stripWrappers(input.command.map(String));return `cmd:${(stripped.nested.length === 1 ? stripped.nested[0] : stripped.argv.join(' ')).trim()}`; }
  const target = input?.file_path || input?.path || input?.notebook_path;
  return typeof target === 'string' && target ? `file:${target}` : null;
}
export { allowableStop };

export function skipDropped(run) { transition(run, 'skipped');setMsg(run, 'reason', m('srvcards.hard.dropped'));run.hardStop = null;run.hardStopPass = null;return run; }

export const hardStopPass = {
  // 사람의 클릭만(결정함 카드). at: 카드가 가리키는 멈춤(그 사이 다른 멈춤이 되면 409).
  allowHardStopOnce(runId, { at } = {}, services = {}) {
    check(!services.viaChat && !services.quietLead, m('srvcards.hard.userAllows'), 403);
    requirePermission(actorFrom(services), 'widenPolicy');
    return this.store.transaction(() => {
      const run = this.run(runId), stop = run.hardStop;
      check(run.status === 'stopped_hard' && stop && stop.at === at, m('srvcards.hard.changed'), 409);
      check(allowableStop(stop), m('srvcards.hard.never'), 409);
      const whyMsg = run.projectId && stop.whyMsg && inEnglish(this.store.get('projects', run.projectId)) ? { whyMsg: stop.whyMsg } : {};      // 영어 프로젝트의 지시문이 이유를 영어로 풀 수 있게 키를 함께 둔다
      run.hardStopPass = { id: stop.id, key: stop.key ?? null, judged: stop.judged === true, why: stop.why, ...whyMsg, at: this.now(), used: false };
      run.hardStop = null;
      this.store.put('runs', run);
      const project = this.store.get('projects', run.projectId);
      for (const row of this.store.where('meta', 'projectId', run.projectId).filter(r => r.kind === 'quiet-decision' && r.decisionKind === 'hard_stop' && r.runId === runId && !r.resolvedAt)) {
        const before = { ...row };row.resolvedAt = this.now();row.resolution = { action: 'allowed_once', at: row.resolvedAt };
        this.store.put('meta', row);this.adjustQuietCounts(project, before, row);
      }
      this.store.put('projects', project);
      this.store.event('run.hard_stop_allowed_once', { runId, projectId: run.projectId, kind: stop.id, judged: stop.judged === true }, this.now());      // 명령 원문은 남기지 않는다
      return this.resumeBlockedGoal(this.run(runId));
    });
  },
  // 허용하지 않고 이 일을 뺀다: 목표는 멈춘 채 완료 범위에서 빠지고 카드가 닫힌다(사람의 클릭만).
  dropHardStop(runId, { at } = {}, services = {}) {
    check(!services.viaChat && !services.quietLead, m('srvcards.hard.userDecides'), 403);
    const run = this.run(runId);
    check(run.status === 'stopped_hard' && run.hardStop?.at === at, m('srvcards.hard.changed'), 409);
    this.store.put('runs', skipDropped({ ...run }));      // 결함 111: 뺀 목표는 「확인이 필요해 멈춤」에 남지 않는다
    const project = run.projectId ? this.syncContinuation(run.projectId) : null;
    const row = project?.continuation?.items.find(i => i.runId === runId && ['skipped', 'unresolved'].includes(i.status));
    if (row) this.decideContinuationItem({ projectId: project.id, ledgerItemId: row.id }, 'exclude', { ledgerDigest: continuationDigest(project.continuation) }, projectText(project, '사용자가 반드시 멈출 일을 허용하지 않고 이 일을 뺐습니다.', 'The user did not allow the hard stop and removed this work.'), services);
    const owner = this.store.get('projects', run.projectId);
    for (const record of this.store.where('meta', 'projectId', run.projectId).filter(r => r.kind === 'quiet-decision' && r.decisionKind === 'hard_stop' && r.runId === runId && !r.resolvedAt)) {
      const before = { ...record };record.resolvedAt = this.now();record.resolution = { action: 'dropped', at: record.resolvedAt };
      this.store.put('meta', record);this.adjustQuietCounts(owner, before, record);
    }
    if (owner) this.store.put('projects', owner);
    this.store.event('run.hard_stop_dropped', { runId, projectId: run.projectId }, this.now());
    return { dropped: true };
  },
  // 결함 107: 「이번 한 번 허용」을 기다리는 목표가 있는 동안 사람이 다음 계획을 승인하면 같은 일의 목표가 둘이 된다(계획 카드를 허용 카드로 알고 눌렀다).
  hardStopWaiting(projectId) { return this.store.where('runs', 'projectId', projectId).some(run => run.status === 'stopped_hard' && !run.supersededBy && allowableStop(run.hardStop)); },
  // 판정기에 걸린 동작이 방금 허용한 그 하나인가. phase 'pre': 실행 전 창구. 'post': 실행 뒤 감지(창구를 거친 것은 한 번 눈감고, 창구가 없는 연결은 여기서 쓴다).
  useHardStopPass(runId, hit, input, phase = 'pre') {
    const run = this.store.get('runs', runId), pass = run?.hardStopPass;
    if (!pass || pass.judged || pass.id !== hit?.id || !pass.key || actionKey(input) !== pass.key) return false;
    if (phase === 'pre') { if (pass.used) return false;pass.used = true;pass.via = 'pre'; }
    else {
      if (pass.postSeen || (pass.used && pass.via !== 'pre')) return false;
      pass.used = true;pass.postSeen = true;
    }
    this.store.put('runs', run);
    this.store.event('run.hard_stop_pass_used', { runId, kind: hit.id, phase }, this.now());
    return true;
  },
  // 다음 작업 요청에 붙이는 한 줄.
  hardStopPassNote(run) {
    const pass = run.hardStopPass;
    if (!pass || pass.used) return '';
    const what = pass.key ? pass.key.replace(/^(cmd|file):/, '') : storedText(this.store.get('projects', run.projectId), pass, 'why');
    if (run.projectId && inEnglish(this.store.get('projects', run.projectId))) return `The user allowed the following action on screen, this one time only: “${cleanLine(what, 300)}”. If needed, run exactly that action, once. Other push, delete and sending outside are still not allowed. `;
    return `사용자가 화면에서 다음 동작을 이번 한 번만 허용했습니다: 「${cleanLine(what, 300)}」. 필요하면 그 동작 그대로 한 번만 실행하세요. 다른 push·삭제·외부 전송은 여전히 허용되지 않았습니다. `;
  }
};
