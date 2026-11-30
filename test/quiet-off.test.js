import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, realpath } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { Store } from '../src/core/store.js';
import { Engine } from '../src/engine.js';
import { quietEnabled, quietRunning } from '../src/goals/quiet-v2.js';
import { quietReady } from './helpers/quiet-v2.js';
import { quietLockNote } from '../public/views/render-decisions.js';
import { projectSummary } from '../src/web/state-summary.js';
import { QUIET_ITEM_LABEL, quietStageText } from '../public/shared/quiet-labels.js';

async function world(t) {
  const folder = await realpath(await mkdtemp(path.join(os.tmpdir(), 'rt-quiet-off-')));
  const store = new Store(), engine = new Engine(store, { now: () => Date.now() });
  t.after(async () => { await engine.shutdown(); store.close(); });
  const project = engine.createProject({ name: '끄기' });
  await quietReady(engine, store, project.id, { folder });
  return { engine, store, id: project.id, get: () => store.get('projects', project.id) };
}
const item = { id: 'plan:x', kind: 'intakeplan', title: '계획 승인' };

test('turning off: state becomes stopped_by_user (never "running" with enabled:false), endedAt is set, and the summary and screen agree it is off', async t => {
  const w = await world(t);
  w.engine.setProjectQuietMode(w.id, true);assert.equal(quietRunning(w.get()), true);
  w.engine.setProjectQuietMode(w.id, false);
  const q = w.get().quietMode;
  assert.deepEqual([q.enabled, q.state, q.idleReason], [false, 'stopped_by_user', null]);assert.ok(Number.isFinite(q.endedAt));
  assert.equal(quietEnabled(w.get()), false);assert.equal(quietRunning(w.get()), false);
  const summary = projectSummary(w.get()).quietMode;assert.deepEqual([summary.enabled, summary.state], [false, 'stopped_by_user']);
  assert.equal(projectSummary(w.get()).quietLoop, undefined, 'no loop marker in the summary when off');
});

test('turning off while the lead is deciding records 「사용자가 끄면서 중단」 as a skipped / resume entry for that period, clears the marker, and turning on again starts the item from the beginning', async t => {
  const w = await world(t);
  w.engine.setProjectQuietMode(w.id, true);const generation = w.get().quietMode.generation;
  w.engine.setQuietLoopMarker(w.id, item, 'review', 1, generation, { lead: { choice: 'approve' }, rounds: [] });
  assert.equal(w.get().quietLoop.stage, 'review');assert.equal(w.get().quietLoop.title, '계획 승인');
  w.engine.setProjectQuietMode(w.id, false);
  assert.equal(w.get().quietLoop, undefined, 'the marker (and the received proposal) is gone');
  const rows = w.store.where('meta', 'kind', 'quiet-decision').filter(r => r.projectId === w.id);
  assert.equal(rows.length, 1);
  assert.deepEqual([rows[0].decisionKind, rows[0].followUp, rows[0].quietGeneration], ['skipped', 'resume', generation]);
  assert.match(rows[0].summary, /사용자가 방해금지를 끄면서 중단: 계획 승인 대신 결정\(리뷰 1차\)/);
  assert.equal(w.get().quietRecord.resumeOpen, 1, 'it is left to the person (다시 진행할 것)');
  w.engine.setProjectQuietMode(w.id, true);
  assert.ok(w.get().quietMode.generation > generation, 'a new period');
  assert.equal(w.get().quietLoop, undefined, 'nothing is resumed from the old proposal: the item starts from the beginning');
  w.engine.setQuietLoopMarker(w.id, item, 'lead', null, w.get().quietMode.generation);
  assert.equal(w.get().quietLoop.progress, undefined, 'no stored progress from the interrupted period');
  w.engine.setProjectQuietMode(w.id, false);assert.equal(w.store.where('meta', 'kind', 'quiet-decision').filter(r => r.projectId === w.id && /리뷰 1차/.test(r.summary)).length, 1, 'only the first period holds the review-1 entry');
});

test('turning off with nothing in progress records nothing extra', async t => {
  const w = await world(t);w.engine.setProjectQuietMode(w.id, true);w.engine.setProjectQuietMode(w.id, false);
  assert.equal(w.store.where('meta', 'kind', 'quiet-decision').filter(r => r.projectId === w.id && r.decisionKind === 'skipped').length, 0);
});

test('the item being handled shows a prominent progress block (spinner, 「총괄이 검토 중」, stage, elapsed) instead of looking like a broken disabled button; waiting items keep the short note', () => {
  const html = quietLockNote({ reviewing: true, stage: 'review', round: 1, since: 1_000, kind: 'intakeplan' });
  assert.match(html, /class="quiet-progress"/);assert.match(html, /quiet-spinner/);assert.match(html, /총괄이 검토 중<\/strong> · 리뷰 1차<\/span> · 경과 <span data-quiet-elapsed data-since="1000">/);assert.doesNotMatch(html, /aria-live="polite"[^>]*>[^<]*<strong>총괄이 검토 중<\/strong>[^]*?경과 <span data-quiet-elapsed[^]*?<\/span>[^]*?<\/span>[^]*?aria-live/, 'sanity');const live = html.match(/<span role="status" aria-live="polite">([\s\S]*?)<\/span>/)[1];assert.doesNotMatch(live, /경과|data-quiet-elapsed/, 'the ticking elapsed time is outside the live region (P10)');const again = quietLockNote({ reviewing: true, stage: 'review', round: 1, since: 1_000 });assert.equal(again, html, 'Q1: the HTML never contains the ticking value, so it is identical on every refresh (no whole-page redraw)');assert.match(html, /<span data-quiet-elapsed data-since="1000"><\/span>/);assert.match(html, /방해금지를 끄면 중단되고 직접 정할 수 있습니다/);
  assert.match(quietLockNote({ reviewing: true, stage: 'lead', since: 5 }), /총괄 안 작성/);assert.match(quietLockNote({ reviewing: false }), /순서를 기다리는 중입니다/);
  assert.deepEqual([QUIET_ITEM_LABEL.intakeplan, quietStageText('final'), quietStageText('apply'), quietStageText('weird')], ['계획 승인', '최종 결정', '적용 중', '처리 중']);
});

test('the decision list carries since/kind for the locked item and the project summary carries the loop marker only while quiet is on', async t => {
  const w = await world(t);
  w.engine.setProjectQuietMode(w.id, true);const generation = w.get().quietMode.generation;
  w.engine.setQuietLoopMarker(w.id, item, 'review', 2, generation);
  const summary = projectSummary(w.get()).quietLoop;
  assert.deepEqual([summary.kind, summary.stage, summary.round, summary.title], ['intakeplan', 'review', 2, '계획 승인']);assert.ok(Number.isFinite(summary.since));
  assert.equal(JSON.stringify(projectSummary(w.get()).quietLoop).includes('progress'), false, 'no proposal text in the summary');
});

test('the top status line says what the lead is doing (「방해금지 · 총괄이 계획 승인을 검토 중」) only on a normal-tone status of the shown quiet project', async t => {
  const { readFile } = await import('node:fs/promises');
  const code = await readFile(new URL('../public/views/sync-work-status.js', import.meta.url), 'utf8');
  assert.match(code, /t\('goals\.sync\.reviewing',QUIET_ITEM_LABEL\[loop\.kind\] \|\| t\('goals\.sync\.decision'\),quietStageText\(loop\.stage,loop\.round\)\)/);
  const { t: text } = await import('../public/i18n/index.js');assert.equal(text('goals.sync.reviewing', text('goals.sync.decision'), 'x'), '총괄이 결정을(를) 검토 중 · x');
  assert.match(code, /result\.tone==='normal' && loop/);
});


test('P2: turning off while the loop is applying (or in final/apply) does not claim an interruption: it says the stage was applying and asks to check the decision record, and it is not an open "resume" item; the stage words come from quietStageText', async t => {
  const w = await world(t);w.engine.setProjectQuietMode(w.id, true);const generation = w.get().quietMode.generation;
  w.engine.setQuietLoopMarker(w.id, item, 'apply', null, generation);
  w.engine.setProjectQuietMode(w.id, false);
  const row = w.store.where('meta', 'kind', 'quiet-decision').find(r => r.projectId === w.id);
  assert.equal(row.followUp, 'none');assert.match(row.summary, /적용 중 단계였습니다\. 이미 적용됐을 수 있으니 결정 기록에서 확인하세요/);assert.doesNotMatch(row.summary, /중단/);assert.equal(w.get().quietRecord.resumeOpen, 0);
  const again = await world(t);again.engine.setProjectQuietMode(again.id, true);
  again.engine.setQuietLoopMarker(again.id, item, 'review', 1, again.get().quietMode.generation);again.engine.quietLoopApplying = new Set([again.id]);
  again.engine.setProjectQuietMode(again.id, false);
  assert.equal(again.store.where('meta', 'kind', 'quiet-decision').find(r => r.projectId === again.id).followUp, 'none', 'applying right now counts too');
});

test('P7: the project summary carries the loop marker only while quiet is running and the marker belongs to the current period', async t => {
  const w = await world(t);w.engine.setProjectQuietMode(w.id, true);const g = w.get().quietMode.generation;
  w.engine.setQuietLoopMarker(w.id, item, 'lead', null, g);assert.ok(projectSummary(w.get()).quietLoop);
  const stale = w.get();stale.quietLoop.generation = g - 1;w.store.put('projects', stale);assert.equal(projectSummary(w.get()).quietLoop, undefined, 'an old period marker is not shown');
  const idle = w.get();idle.quietLoop.generation = g;idle.quietMode.state = 'idle';w.store.put('projects', idle);assert.equal(projectSummary(w.get()).quietLoop, undefined, 'not while idle');
});


test('Q2: the final stage is not applied yet, so turning off then is an interruption (resume); only apply or an applying loop is not', async t => {
  const w = await world(t);w.engine.setProjectQuietMode(w.id, true);
  w.engine.setQuietLoopMarker(w.id, item, 'final', null, w.get().quietMode.generation);
  w.engine.setProjectQuietMode(w.id, false);
  const row = w.store.where('meta', 'kind', 'quiet-decision').find(r => r.projectId === w.id);
  assert.equal(row.followUp, 'resume');assert.match(row.summary, /사용자가 방해금지를 끄면서 중단/);assert.equal(w.get().quietRecord.resumeOpen, 1);
});
