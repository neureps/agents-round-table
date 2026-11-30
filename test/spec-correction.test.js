import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, realpath, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { Store } from '../src/core/store.js';
import { Engine } from '../src/engine.js';
import { CliAdapters } from '../src/agents/adapters.js';
import { id } from '../src/core/util.js';
import { intakePrompt } from '../src/goals/intake/parse.js';
import { specTable } from '../public/views/render-intake.js';
import { renderRoundtableSeats } from '../public/views/render-ide-shell.js';

// 2026-11-29: 저장 방식 질문의 답이 「할 것」 칸 전체가 됐고, 「고쳐 주세요」로 정정해도 「사용자 답 칸은 덮지 않는다」에 막혔으며 그 칸에는 고치기 버튼도 없었다.
const REQUEST = '읽은 책 정리하는 웹페이지 하나 만들어 줘. 별점 매기고 정렬되게.';
async function world(t) {
  const root = await realpath(await mkdtemp(path.join(os.tmpdir(), 'rt-spec-'))), folder = path.join(root, 'work');await mkdir(folder);
  const store = new Store(), adapters = new CliAdapters(), prompts = [];let reply = null, at = 1_000_000;
  adapters.deliver = async (s, d) => { prompts.push(d.body);return { status: 'succeeded', nativeId: s.nativeId || id(), result: JSON.stringify(reply) }; };
  const engine = new Engine(store, { adapters, now: () => at++ });engine.dataDir = path.join(root, 'data');
  t.after(async () => { await engine.shutdown();store.close();await rm(root, { recursive: true, force: true }); });
  const project = engine.createProject({ name: '책' });
  const lead = await engine.createSession({ provider: 'codex', cwd: folder, mode: 'read-only', role: 'coordinator' });
  const saved = store.get('projects', project.id);
  saved.intake = { status: 'waiting', round: 1, attempts: 0, revision: 0, requirement: REQUEST, folder, lead: { provider: 'codex', sessionId: lead.id }, spec: {}, sources: {}, firstGoals: [], notices: [],
    questions: [{ id: 'q1', field: 'scope_in', question: '책 기록은 어디에 저장하고 어떻게 쓰실 건가요?', options: [], blocking: true, status: 'open', draft: { value: '브라우저에 저장 + 파일로 내보내기·가져오기', by: 'recommended' } }] };
  store.put('projects', saved);
  const get = () => store.get('projects', project.id).intake;
  const run = async value => { reply = value;await engine.intakeRound(project.id); };
  return { engine, store, id: project.id, get, run, prompts, say: value => { reply = value; } };
}
const round = fields => ({ fields, questions: [{ field: 'constraints', question: '더 있나요?', blocking: false }], complete: false });

test('every filled field can be corrected by hand, including one set by an answer', async t => {
  const w = await world(t);w.engine.submitIntake(w.id);
  const html = specTable({ ...w.get(), status: 'review' }, { editable: true });
  assert.match(html, /data-spec-edit-save="scope_in"/);assert.doesNotMatch(html, /data-spec-confirm="scope_in"/);
  assert.match(html, /질문: 책 기록은 어디에 저장/, 'the answer says which question it came from');
  const p = w.store.get('projects', w.id);p.intake.status = 'review';w.store.put('projects', p);
  w.engine.specProposal(w.id, { field: 'scope_in', action: 'edit', value: '책 추가·별점·정렬, 브라우저 저장' });
  assert.equal(w.get().spec.scope_in, '책 추가·별점·정렬, 브라우저 저장');
  assert.throws(() => w.engine.specProposal(w.id, { field: 'scope_in', action: 'confirm' }), /제안/);
});

test('the answer to a detail question is added to a field that already has a value instead of replacing it', async t => {
  const w = await world(t), p = w.store.get('projects', w.id);
  p.intake.spec.scope_in = '책 추가·별점·정렬';p.intake.sources.scope_in = { kind: 'proposal', basis: '요청', required: true, confirmed: false };w.store.put('projects', p);
  w.engine.submitIntake(w.id);
  assert.equal(w.get().spec.scope_in, '책 추가·별점·정렬\n브라우저에 저장 + 파일로 내보내기·가져오기');
});

test('after the user asks for a correction, the new value replaces the earlier answer as a proposal to confirm', async t => {
  const w = await world(t);w.engine.submitIntake(w.id);
  const p = w.store.get('projects', w.id);p.intake.status = 'review';w.store.put('projects', p);
  const fixed = { scope_in: { value: '책 추가·별점·정렬. 저장은 브라우저, 파일 내보내기·가져오기', basis: '사용자 정정' } };
  w.say(round(fixed));
  w.engine.reviseIntake(w.id, '할 것 칸이 저장 방식만 들어가 있어요. 책 추가·별점·정렬이 할 일이에요.');
  await w.engine.intakeJobs.get(w.id);
  assert.match(w.prompts.at(-1), /방금 사양을 고쳐 달라고/);assert.match(w.prompts.at(-1), /책 추가·별점·정렬이 할 일이에요/);
  const intake = w.get();
  assert.equal(intake.spec.scope_in, fixed.scope_in.value);
  assert.deepEqual([intake.sources.scope_in.kind, intake.sources.scope_in.required, intake.sources.scope_in.confirmed], ['proposal', true, false]);
  assert.match(intake.sources.scope_in.basis, /이전 내 답: 브라우저에 저장/);
  assert.equal(intake.correction, undefined, 'only that round');
});

test('without a correction the coordinator still cannot overwrite an answer, and the request text is unchanged', async t => {
  const w = await world(t);w.engine.submitIntake(w.id);
  const before = w.get();
  await w.run(round({ scope_in: { value: '다른 내용', basis: '추측' } }));
  assert.equal(w.get().spec.scope_in, before.spec.scope_in);
  assert.doesNotMatch(intakePrompt(before), /방금 사양을 고쳐/);
});

test('the seat of a two-agent team says the Coordinator also reviews', () => {
  const state = { projects: [{ id: 'p', roles: { preset: 'pair', leadSessionId: 'a', agentSessionId: 'b', reviewerSessionId: 'a' } }], runs: [], deliveries: [],
    sessions: [{ id: 'a', provider: 'codex', model: 'm', state: 'idle' }, { id: 'b', provider: 'codex', state: 'idle' }] };
  const html = renderRoundtableSeats(state, 'p'), reviewer = html.slice(html.indexOf('seat-reviewer'));
  assert.match(reviewer, /총괄이 리뷰를 겸함/);
  assert.doesNotMatch(html.slice(0, html.indexOf('seat-worker')), /겸함/);
});
