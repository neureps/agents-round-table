// 도는 요청의 「지금 하는 일」(사용자 요구 2026-11-29): 모델을 새로 부르지 않고 에이전트가 이미 내보낸 스트림에서 뽑는다. 표시 전용이다(판정·권한·근거에 쓰지 않는다).
// 우선순위 ① 할 일 목록·계획 갱신의 진행 중 항목(진척 n/m) ② 도구 사이에 쓴 짧은 설명 글의 첫 문장 ③ 도구로 어림한 문장.
import path from 'node:path';
import { executionEnded } from './states.js';
import { STREAM } from './stream-log.js';
import { actorFrom } from '../core/actor.js';
import { allow } from '../core/permissions.js';
import { m } from '../../public/i18n/index.js';
import { noteSentence, toolKind, commandKind, relativeTo } from '../../public/shared/tool-groups.js';

export const newProgress = () => ({ plan: null, tasks: [], note: null, last: null, files: new Set(), commands: 0, lastAt: 0 });
export function foldEntry(state, entry, at) {
  if (!entry) return state;
  state.lastAt = Math.max(state.lastAt, Number(at) || 0);
  if (entry.type === 'plan') {
    if (entry.items) state.plan = entry.items;
    else if (entry.task) {      // Claude의 할 일 항목은 하나씩 만들고 고친다
      const found = entry.task.id ? state.tasks.find(t => t.id === entry.task.id) : null;
      if (found) Object.assign(found, entry.task);
      else if (entry.task.text) state.tasks.push({ status: 'pending', ...entry.task, id: entry.task.id || String(state.tasks.length + 1) });
      state.plan = state.tasks.filter(t => t.status !== 'deleted');
    }
  } else if (entry.type === 'text') {
    const sentence = noteSentence(entry.text);
    if (sentence) state.note = sentence;
  } else if (entry.type === 'tool') {
    const kind = toolKind(entry.tool);
    state.last = { tool: entry.tool, target: entry.target || '', at: Number(at) || 0 };
    if (kind === 'write' && entry.target) state.files.add(entry.target);
    if (kind === 'command') state.commands += 1;
  }
  return state;
}
const folderOf = (target, cwd) => {
  const relative = cwd && path.isAbsolute(target) && !path.relative(cwd, target).startsWith('..') ? path.relative(cwd, target) : target;
  const folder = path.dirname(relative);
  return folder === '.' || path.isAbsolute(folder) ? path.basename(relative) : folder;
};
// 보이는 모양. hide: 실행 상세를 볼 수 없는 주소(대상 경로·명령을 빼고 에이전트의 글과 종류만).
export function describeProgress(state, { cwd = '', hide = false } = {}) {
  const items = state.plan || [], active = items.find(i => i.status === 'in_progress');
  let now = null;
  if (active) now = { source: 'plan', text: active.activeText || active.text, done: items.filter(i => i.status === 'completed').length, total: items.length };
  else if (state.note) now = { source: 'note', text: state.note };
  else if (state.last) {
    const kind = toolKind(state.last.tool), target = String(state.last.target || '');
    const word = kind === 'command' ? commandKind(target) : null;      // 명령은 원문 대신 말로(원문은 「마지막 동작」에서 펼쳐 본다)
    const msg = word && word !== 'other' ? m(`srvgoals.progress.cmd.${word}`) : hide || !target ? m(`srvgoals.progress.${kind}`) : kind === 'command' ? m('srvgoals.progress.command') : kind === 'other' ? m('srvgoals.progress.other') : m(`srvgoals.progress.${kind}At`, folderOf(target, cwd));
    now = { source: 'tool', text: String(msg), textMsg: msg };
  }
  const target = state.last ? relativeTo(String(state.last.target).split('\n')[0], cwd) : '';
  return { now, last: state.last ? { tool: state.last.tool, target: hide ? '' : target.slice(0, 120), raw: hide ? '' : String(state.last.target).split('\n')[0].slice(0, 300), at: state.last.at } : null,
    files: state.files.size, commands: state.commands, lastAt: state.lastAt || null };
}
export const progress = {
  progressFold(deliveryId, entry, at) {
    const state = this.progressStates.get(deliveryId);
    if (state) foldEntry(state, entry, at);      // 아직 읽지 않은 전달은 처음 볼 때 저장된 항목으로 만든다
  },
  progressState(deliveryId) {
    let state = this.progressStates.get(deliveryId);
    if (!state) {
      state = newProgress();
      for (let after = 0, page = 0; page < 8; page++) {
        const rows = this.store.streamSince(deliveryId, after, STREAM.readLimit);
        for (const row of rows) foldEntry(state, row.entry, row.at);
        if (rows.length < STREAM.readLimit) break;
        after = rows.at(-1).seq;
      }
      this.progressStates.set(deliveryId, state);
      if (this.progressStates.size > 64) this.progressStates.delete(this.progressStates.keys().next().value);
    }
    return state;
  },
  // 끝나지 않은 목표마다 지금(또는 가장 최근) 요청의 진행. { [runId]: {projectId, deliveryId, sessionId, kind, running, now, last, files, commands, lastAt} }
  progressView(options = {}) {
    const hide = !allow(actorFrom(options), 'streamDetail'), out = {};
    for (const run of this.store.peekAll('runs')) {
      if (executionEnded(run.status)) continue;
      const mine = this.store.peekWhere('deliveries', 'runId', run.id).filter(d => d.version === run.version && d.kind !== 'user_chat').sort((a, b) => (b.createdAt || 0) - (a.createdAt || 0));
      const delivery = mine.find(d => ['claimed', 'running'].includes(d.status)) || mine[0];
      if (!delivery) continue;
      const view = describeProgress(this.progressState(delivery.id), { cwd: run.cwd, hide });
      out[run.id] = { projectId: run.projectId ?? null, deliveryId: delivery.id, sessionId: delivery.sessionId ?? null, kind: delivery.kind, running: ['claimed', 'running'].includes(delivery.status), startedAt: delivery.createdAt ?? null, ...view };
    }
    return out;
  }
};
