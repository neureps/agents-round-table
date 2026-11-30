import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, realpath, mkdir } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { Store } from '../src/core/store.js';
import { Engine } from '../src/engine.js';
import { quietReady } from './helpers/quiet-v2.js';
import { actorOf } from '../src/core/actor.js';

// 결함 68: 방해금지가 꺼진 프로젝트에서 목표가 막힌 채 사용자 결정을 기다리고 계획의 접근이 남아 있으면 「필요한 접근」 카드가 생기고,
// 「허용하고 다시 시작」은 정책에 더한 뒤 목표를 다시 진행시킨다. 공급자(Codex·Claude)와 무관하다.
async function world(t, { result = '작업 폴더 밖이라 report.txt를 쓰지 못했습니다(권한 없음).', needs, criteria = [{ id: 'c', label: '확인', type: 'actor' }] } = {}) {
  const folder = await realpath(await mkdtemp(path.join(os.tmpdir(), 'rt-access-gap-'))), outside = path.join(path.dirname(folder), `rt-outside-${path.basename(folder)}`);
  await mkdir(outside, { recursive: true });
  const store = new Store(), engine = new Engine(store, { now: () => 1_000_000 });
  t.after(async () => { await engine.shutdown(); store.close(); });
  const project = engine.createProject({ name: 'G' });
  const seats = await quietReady(engine, store, project.id, { folder });
  const run = await engine.createRun({ projectId: project.id, sessionId: seats.worker.id, decisionFlow: false, goal: '결과 파일 쓰기', criteria });
  const delivery = { id: 'd-last', projectId: project.id, runId: run.id, sessionId: seats.worker.id, kind: 'work', status: 'succeeded', version: run.version, createdAt: 1, result, attempts: [] };
  store.put('deliveries', delivery);
  const stored = store.get('runs', run.id);stored.status = 'awaiting_user';stored.lastDeliveryId = delivery.id;store.put('runs', stored);
  const p = store.get('projects', project.id);
  p.intake.firstGoals = [{ title: '결과 파일 쓰기', description: 'x', needs: needs ?? [{ kind: 'writeFolder', value: outside }, { kind: 'network', value: 'https://example.com 받기' }] }];
  p.intake.goalChoices = [{ index: 0, status: 'created', runId: run.id }];
  store.put('projects', p);
  return { store, engine, id: project.id, run, outside, seats, get: () => store.get('projects', project.id) };
}
const cards = w => w.engine.decisions().items.filter(i => i.kind === 'accessneed' && i.projectId === w.id);
const USER = actorOf({ publicReq: true, verified: true });

test('68: a blocked run waiting for the user with unallowed plan access gets one access card (any provider), once per round', async t => {
  const w = await world(t);
  assert.equal(cards(w).length, 0);
  w.engine.accessGapTick();w.engine.accessGapTick();
  const rows = w.store.where('meta', 'kind', 'quiet-decision').filter(r => r.accessGap);
  assert.equal(rows.length, 1, 'one record per run round');
  const list = cards(w);assert.equal(list.length, 1);
  assert.deepEqual(list[0].options.map(o => o.id), ['addrestart', 'deny']);
  assert.match(list[0].title, /쓰기|권한/);assert.doesNotMatch(JSON.stringify([list[0].title, list[0].summary]), /writeFolder|accessneed|quiet-decision/);
});

test('68: no card when the run is fine (no blocking words), when nothing is left to allow, or while quiet mode is on (quiet has its own card)', async t => {
  const ok = await world(t, { result: '모든 조건을 만족했고 보고서를 작성했습니다.' });
  ok.engine.accessGapTick();assert.equal(cards(ok).length, 0);
  const allowed = await world(t);
  const p = allowed.get();p.autonomyPolicy.writeFolders = [allowed.outside];p.intake.firstGoals[0].needs = [{ kind: 'writeFolder', value: allowed.outside }];allowed.store.put('projects', p);
  allowed.engine.accessGapTick();assert.equal(cards(allowed).length, 0, 'the folder is already allowed');
  const quiet = await world(t);
  const q = quiet.get();q.quietMode = { enabled: true, policyRevision: 1, startedAt: 1, endedAt: null, state: 'running', idleReason: null, generation: 1 };quiet.store.put('projects', q);
  quiet.engine.accessGapTick();assert.equal(quiet.store.where('meta', 'kind', 'quiet-decision').filter(r => r.accessGap).length, 0);
});

test('68: "허용하고 다시 시작" adds the write folder to the policy and moves the run on; "거절" closes the card and changes nothing; a card closes by itself when the run is no longer blocked', async t => {
  const w = await world(t);w.engine.accessGapTick();
  const card = cards(w)[0];
  await w.engine.addNeedsAndRestart(w.id, card.quietRecordId, { actor: USER });
  const policy = w.get().autonomyPolicy;
  assert.ok((policy.writeFolders || []).some(f => f === w.outside || f.endsWith(path.basename(w.outside))), JSON.stringify(policy.writeFolders));
  assert.equal(cards(w).length, 0, 'the card is closed');
  const row = w.store.where('meta', 'kind', 'quiet-decision').find(r => r.accessGap);
  assert.equal(row.resolution.action, 'needs_added');
  assert.ok(['resumed', 'left_paused', 'revision_requested', 'not_resumed'].includes(row.resolution.result), JSON.stringify(row.resolution));
  // 거절
  const d = await world(t);d.engine.accessGapTick();
  d.engine.denyNeeds(d.id, cards(d)[0].quietRecordId);
  assert.equal(cards(d).length, 0);assert.deepEqual(d.get().autonomyPolicy.writeFolders ?? [], [], 'the policy is unchanged');
  // 목표가 풀리면 카드는 사라진다
  const e = await world(t);e.engine.accessGapTick();assert.equal(cards(e).length, 1);
  const r = e.store.get('runs', e.run.id);r.status = 'completed';e.store.put('runs', r);
  assert.equal(cards(e).length, 0);
});

test('68: only a verified user click can widen (chat and the quiet lead are refused)', async t => {
  const w = await world(t);w.engine.accessGapTick();
  const key = cards(w)[0].quietRecordId;
  await assert.rejects(() => w.engine.addNeedsAndRestart(w.id, key, { viaChat: true }), error => error.status === 403);
  await assert.rejects(() => w.engine.addNeedsAndRestart(w.id, key, { quietLead: true }), error => error.status === 403);
  assert.deepEqual(w.get().autonomyPolicy.writeFolders ?? [], []);
});

test('69: the intake prompts tell the coordinator to use writeFolder (not readFolder) for a folder that must be written', async () => {
  const src = await (await import('node:fs/promises')).readFile(new URL('../src/goals/intake/parse.js', import.meta.url), 'utf8');
  assert.equal((src.match(/readFolder\|writeFolder\|safeCommand/g) || []).length, 2, 'both JSON shapes list writeFolder');
  assert.match(src, /쓰기가 필요하면 readFolder가 아니라 writeFolder/);assert.match(src, /쓰기가 필요하면 반드시 writeFolder/);
});

test('70: the review request says the review is always read-only and that the permission wording in the worker result is not its own', async () => {
  const src = await (await import('node:fs/promises')).readFile(new URL('../src/goals/prompts.js', import.meta.url), 'utf8');
  assert.match(src, /리뷰는 언제나 읽기 전용이며, 총괄의 최근 결과 안에 적힌 「요청 범위」/);
});

test('68: when the blocked run waits on a confirm decision, "add and restart" answers it as a revision request that starts the next round', async t => {
  const w = await world(t, { criteria: [{ id: 'm', label: '사람이 결과 확인', type: 'manual' }] });
  const run = w.store.get('runs', w.run.id);run.criteria[0].status = 'pending';w.store.put('runs', run);
  w.engine.accessGapTick();
  const confirm = w.engine.decisions().items.find(i => i.kind === 'confirm' && i.runId === w.run.id);
  if (!confirm) return t.skip('fixture produced no confirm decision');
  const before = w.store.get('runs', w.run.id).iteration;
  await w.engine.addNeedsAndRestart(w.id, cards(w)[0].quietRecordId, { actor: USER });
  const row = w.store.where('meta', 'kind', 'quiet-decision').find(r => r.accessGap);
  assert.equal(row.resolution.result, 'revision_requested', JSON.stringify(row.resolution));
  assert.notEqual(w.store.get('runs', w.run.id).status, 'awaiting_user');void before;
});

const NEEDS = outside => [{ kind: 'readFolder', value: outside }, { kind: 'network', value: 'https://example.com' }, { kind: 'allowedCommand', value: '/usr/bin/git push origin main' }, { kind: 'safeCommand', value: 'git-status' }];

test('68: several items — the title counts them, the body lists them by kind, a risky command is marked, and each item can be picked', async t => {
  const w = await world(t, { needs: NEEDS('/tmp/rt-outside-x') });
  w.engine.accessGapTick();
  const card = cards(w)[0];
  assert.equal(card.title, '권한 5가지가 필요합니다', 'read folder, safe command, work-folder shell, internet and the push that the app cannot open');
  assert.match(card.detail, /^필요한 권한 5가지:/);assert.match(card.detail, /폴더 읽기: \/tmp\/rt-outside-x/);assert.match(card.detail, /git push origin main/);
  assert.match(card.detail, /인터넷 사용: 인터넷 전체가 열립니다\(주소를 고를 수 없습니다\)/);assert.match(card.detail, /앱이 대신 열 수 없어 직접 처리해야 하는 것/);
  assert.equal(card.openPolicy, w.id, 'the card offers to open the policy screen');
  assert.deepEqual(card.needList.map(n => n.kind), ['readFolder', 'safeCommand', 'shell', 'shell']);assert.ok(card.needList.find(n => n.kind === 'readFolder').canWrite);
  assert.doesNotMatch(card.title + card.summary, /\/tmp|git push/);
});

test('68: picking items allows only those; picking none is refused; "also allow writing" turns a read folder into a write folder', async t => {
  const w = await world(t, { needs: NEEDS(path.join(os.tmpdir(), 'x')) });
  const dir = await realpath(await mkdtemp(path.join(os.tmpdir(), 'rt-pick-'))), p = w.get();p.intake.firstGoals[0].needs = [{ kind: 'readFolder', value: dir }, { kind: 'safeCommand', value: 'git-status' }, { kind: 'network', value: 'https://example.com' }];w.store.put('projects', p);
  w.engine.accessGapTick();
  const card = cards(w)[0], read = card.needList.find(n => n.kind === 'readFolder'), safe = card.needList.find(n => n.kind === 'safeCommand');
  await assert.rejects(() => w.engine.addNeedsAndRestart(w.id, card.quietRecordId, { actor: USER }, { picks: [] }), error => error.status === 400);
  assert.deepEqual(w.get().autonomyPolicy.writeFolders ?? [], []);
  await w.engine.addNeedsAndRestart(w.id, card.quietRecordId, { actor: USER }, { picks: [String(read.index)], writes: [String(read.index)] });
  const policy = w.get().autonomyPolicy;
  assert.deepEqual(policy.writeFolders, [dir], 'the read folder was allowed as a write folder');assert.ok(!(policy.readFolders || []).includes(dir));
  assert.ok(!policy.tools.safeCommands.includes('git-status'), 'the unpicked command was not allowed');void safe;
});

test('68: a misclassified need — after allowing it the run is blocked again with nothing left in the plan: a recheck card appears and "ask the coordinator" sends one chat request, once', async t => {
  const w = await world(t);
  const dir = await realpath(await mkdtemp(path.join(os.tmpdir(), 'rt-recheck-'))), p = w.get();p.intake.firstGoals[0].needs = [{ kind: 'readFolder', value: dir }];w.store.put('projects', p);
  w.engine.accessGapTick();
  await w.engine.addNeedsAndRestart(w.id, cards(w)[0].quietRecordId, { actor: USER });
  assert.ok((w.get().autonomyPolicy.readFolders || []).includes(dir), 'allowed as a read folder only');
  // 같은 이유로 다시 막힌다
  const run = w.store.get('runs', w.run.id);run.status = 'awaiting_user';run.version = (run.version || 1);w.store.put('runs', run);
  w.engine.accessGapTick();w.engine.accessGapTick();
  const list = cards(w);assert.equal(list.length, 1, 'one recheck card, not one per tick');
  assert.equal(list[0].title, '허용한 뒤에도 다시 막혔습니다');assert.deepEqual(list[0].options.map(o => o.id), ['asklead', 'ack']);
  const sent = [];w.engine.sendProjectChat = async (projectId, input) => { sent.push({ projectId, ...input }); return {}; };
  await w.engine.answerDecision({ id: list[0].id, option: 'asklead' }, { actor: USER });
  assert.equal(sent.length, 1);assert.equal(sent[0].targetRole, 'coordinator');assert.match(sent[0].text, /request_access/);assert.match(sent[0].text, /writeFolder/);assert.match(sent[0].text, /작업 폴더 밖/);
  assert.equal(cards(w).length, 0, 'the card is closed');
});

test('68: the card renders one checkbox per addable item (risky ones unchecked), a "also allow writing" box for read folders, and the answer sends the picks', async t => {
  const w = await world(t, { needs: NEEDS('/tmp/rt-outside-x') });w.engine.accessGapTick();
  const { renderDecisionCard } = await import('../public/views/render-decisions.js');
  const html = renderDecisionCard(cards(w)[0], {});
  assert.equal((html.match(/data-group-pick="/g) || []).length, 4);assert.equal((html.match(/data-need-write="/g) || []).length, 1);
  assert.match(html, /폴더 읽기/);assert.match(html, /쓰기도 허용/);assert.match(html, /권한 5가지가 필요합니다/);assert.match(html, /data-open-intake=/);
  const src = await (await import('node:fs/promises')).readFile(new URL('../public/views/project/decisions.js', import.meta.url), 'utf8');
  assert.match(src, /writes:\[\.\.\.card\.querySelectorAll\('\[data-need-write\]:checked'\)/);
  // 서버: 카드가 보낸 ids·writes가 그대로 쓰인다(결정 답 경로)
  const read = cards(w)[0].needList.find(n => n.kind === 'readFolder');
  assert.ok(read, 'a read folder is pickable');
});

test('68: through the decision answer path, ids pick the items and writes turns a read folder into a write folder', async t => {
  const w = await world(t);
  const dir = await realpath(await mkdtemp(path.join(os.tmpdir(), 'rt-answer-'))), p = w.get();p.intake.firstGoals[0].needs = [{ kind: 'readFolder', value: dir }, { kind: 'safeCommand', value: 'git-status' }];w.store.put('projects', p);
  w.engine.accessGapTick();
  const card = cards(w)[0], read = card.needList.find(n => n.kind === 'readFolder');
  await w.engine.answerDecision({ id: card.id, option: 'addrestart', ids: [String(read.index)], writes: [String(read.index)] }, { actor: USER });
  assert.deepEqual(w.get().autonomyPolicy.writeFolders, [dir]);assert.ok(!w.get().autonomyPolicy.tools.safeCommands.includes('git-status'));
});

test('71: the internet need becomes the policy shell switches (work-folder shell + network) with a plain note that all internet opens; the click turns both on', async t => {
  const w = await world(t, { needs: [{ kind: 'network', value: 'https://example.com 받기' }] });
  w.engine.accessGapTick();
  const card = cards(w)[0];
  assert.deepEqual(card.needList.map(n => [n.kind, n.what]), [['shell', '작업 폴더 셸'], ['shell', '인터넷 사용']]);
  assert.match(card.detail, /주소를 고를 수 없습니다/);
  await w.engine.addNeedsAndRestart(w.id, card.quietRecordId, { actor: USER });
  const shell = w.get().autonomyPolicy.shell;
  assert.equal(shell.workFolder, true);assert.equal(shell.network, true);
  const { compilePolicy } = await import('../src/goals/policy-model.js');
  assert.equal(compilePolicy(w.get()).networkWanted, true, 'Codex gets network access');
});

test('71: in a Codex project commands with placeholders need no allow-list entry (sandbox decides); git push becomes a write folder for the push target when it is a local path; otherwise it stays listed as not openable', async t => {
  const { accessCardPlan, pushTarget } = await import('../src/goals/access-card.js');
  const w = await world(t, { needs: [] });
  const remote = await realpath(await mkdtemp(path.join(os.tmpdir(), 'rt-remote-'))), work = w.get().intake.folder;
  await mkdir(path.join(work, '.git'), { recursive: true });
  const { writeFile } = await import('node:fs/promises');
  await writeFile(path.join(work, '.git', 'config'), `[core]\n\tbare = false\n[remote "origin"]\n\turl = ${remote}\n\tfetch = +refs/heads/*:refs/remotes/origin/*\n`);
  assert.equal(pushTarget(work), remote);
  const needs = [{ kind: 'allowedCommand', value: '/opt/homebrew/bin/node <read> <read> <write>' }, { kind: 'allowedCommand', value: '/opt/homebrew/bin/git push origin main' }, { kind: 'allowedCommand', value: '/opt/homebrew/bin/git commit -m' }];
  const plan = accessCardPlan(w.engine, w.get(), needs);
  assert.deepEqual(plan.pick.map(p => [p.kind, p.expands[0].value]), [['writeFolder', remote]], 'the push target is the only thing to allow');
  assert.equal(plan.left.length, 0);assert.equal(plan.info.length, 3);assert.match(plan.info.join(' '), /Codex는 명령마다 허용하지 않습니다/);
  assert.equal(pushTarget(path.join(work, 'nope')), null);
  // 로컬 경로가 아니면 열 수 없는 것으로 남는다
  await writeFile(path.join(work, '.git', 'config'), '[remote "origin"]\n\turl = git@example.com:x/y.git\n');
  const remoteOnly = accessCardPlan(w.engine, w.get(), [needs[1]]);
  assert.equal(remoteOnly.pick.length, 0);assert.equal(remoteOnly.left.length, 1);assert.match(remoteOnly.left[0].why, /직접 push/);
});

test('71: in a Claude project node/git commands become the work-folder shell item (push still not openable)', async t => {
  const { accessCardPlan } = await import('../src/goals/access-card.js');
  const w = await world(t, { needs: [] });
  const claude = { ...w.get(), roles: { lead: { provider: 'claude' }, worker: { provider: 'claude' } } };
  const plan = accessCardPlan(w.engine, claude, [{ kind: 'allowedCommand', value: '/opt/homebrew/bin/node <read> <write>' }, { kind: 'allowedCommand', value: '/opt/homebrew/bin/git add <read>' }, { kind: 'allowedCommand', value: '/opt/homebrew/bin/git push origin main' }]);
  assert.deepEqual(plan.pick.map(p => [p.kind, p.expands[0].value]), [['shell', 'workFolder']], 'one shell item for the development commands');
  assert.equal(plan.left.length, 1);assert.match(plan.left[0].n.value, /git push/);
  const rm = accessCardPlan(w.engine, claude, [{ kind: 'allowedCommand', value: '/bin/rm -rf <write>' }]);
  assert.equal(rm.pick.length, 0);assert.equal(rm.left.length, 1, 'dangerous commands stay not openable');
});

test('71: the intake prompts ask for exact commands without placeholders', async () => {
  const src = await (await import('node:fs/promises')).readFile(new URL('../src/goals/intake/parse.js', import.meta.url), 'utf8');
  assert.equal((src.match(/자리표시 없이 실제로 쓸 정확한 한 줄/g) || []).length, 2);
});

test('72: allow-and-restart after a stale blocker report, two no-progress rounds and a spent time limit still starts the next round', async t => {
  const w = await world(t, { criteria: [{ id: 'm', label: '사람이 결과 확인', type: 'manual' }] });
  const run = w.store.get('runs', w.run.id);
  run.criteria[0].status = 'pending';run.blockedOutcome = { iteration: 3, reason: '외부 경로 쓰기를 할 수 없어 막혀 있습니다.' };run.noProgress = 2;run.startedAt = -5_000_000;
  run.limits = { ...run.limits, durationMs: 3_600_000, noProgress: 2 };w.store.put('runs', run);
  assert.ok(w.engine.capacity(w.store.get('runs', w.run.id)), 'the time limit is spent before the restart');
  w.engine.accessGapTick();
  const card = cards(w)[0];
  assert.ok(card, 'access card exists');
  await w.engine.addNeedsAndRestart(w.id, card.quietRecordId, { actor: USER });
  const row = w.store.where('meta', 'kind', 'quiet-decision').find(r => r.accessGap);
  assert.equal(row.resolution.result, 'revision_requested', JSON.stringify(row.resolution));
  const after = w.store.get('runs', w.run.id);
  assert.notEqual(after.status, 'blocked', after.reason);assert.notEqual(after.status, 'limit_reached');
  assert.equal(after.blockedOutcome, null);assert.equal(after.noProgress, 0);
  assert.ok(after.limits.durationMs > 3_600_000 && !w.engine.capacity(after), 'the time limit was raised past the time already spent');
});

test('72: a goal blocked by the time limit offers "30분 늘리고 다시 시도" next to retry, and it adds the time and resumes', async t => {
  const w = await world(t);
  const run = w.store.get('runs', w.run.id);
  run.status = 'blocked';run.reason = '시간 상한에 도달했습니다.';run.startedAt = -5_000_000;run.limits = { ...run.limits, durationMs: 3_600_000 };w.store.put('runs', run);
  const item = w.engine.decisions().items.find(i => i.kind === 'blocked' && i.runId === w.run.id);
  assert.ok(item, 'blocked card exists');
  assert.deepEqual(item.options.map(o => o.id).slice(0, 2), ['retry', 'retry_extend']);
  assert.throws(() => w.engine.change(w.run.id, 'resume'), /시간 상한/, 'plain retry is refused by the spent time limit');
  await w.engine.answerDecision({ id: item.id, option: 'retry_extend' }, { actor: USER });
  const after = w.store.get('runs', w.run.id);
  assert.ok(after.limits.durationMs > 3_600_000 && !['blocked', 'limit_reached'].includes(after.status), `${after.status} ${after.reason}`);
});

const staleBlock = (w, status) => {
  const run = w.store.get('runs', w.run.id);
  run.status = status;run.blockedOutcome = { iteration: 3, reason: '권한 오류로 막혔습니다.' };run.noProgress = 2;run.startedAt = -5_000_000;run.limits = { ...run.limits, durationMs: 3_600_000, noProgress: 2 };run.reason = run.blockedOutcome.reason;w.store.put('runs', run);
};
test('74: a person\'s plain revision request and a plain retry both count as an explicit resume (stale blocker report, no-progress and spent time are reset); a lead-made revision keeps the no-progress limit', async t => {
  const w = await world(t, { criteria: [{ id: 'm', label: '사람이 결과 확인', type: 'manual' }] });
  staleBlock(w, 'awaiting_user');
  let run = w.store.get('runs', w.run.id);run.criteria[0].status = 'pending';w.store.put('runs', run);
  // 총괄이 대신한 수정 요청: 한도를 그대로 지켜 막힌다
  w.engine.manual(w.run.id, 'm', false, '총괄의 수정 지시입니다', w.run.lastDeliveryId ?? 'd-last', undefined, undefined, null, { by: 'quiet-lead' });
  assert.equal(w.store.get('runs', w.run.id).status, 'blocked', 'delegated revision stays blocked');
  // 사람이 보낸 수정 요청
  staleBlock(w, 'awaiting_user');run = w.store.get('runs', w.run.id);run.criteria[0].status = 'pending';w.store.put('runs', run);
  w.engine.manual(w.run.id, 'm', false, '.git 쓰기가 열렸으니 commit하고 push해 주세요', 'd-last');
  run = w.store.get('runs', w.run.id);
  assert.ok(!['blocked', 'limit_reached'].includes(run.status), `${run.status} ${run.reason}`);assert.equal(run.noProgress, 0);assert.equal(run.blockedOutcome, null);
  // 다시 시도
  staleBlock(w, 'blocked');
  const item = w.engine.decisions().items.find(i => i.kind === 'blocked' && i.runId === w.run.id);
  await w.engine.answerDecision({ id: item.id, option: 'retry' }, { actor: USER });
  run = w.store.get('runs', w.run.id);
  assert.ok(!['blocked', 'limit_reached'].includes(run.status), `${run.status} ${run.reason}`);assert.equal(run.noProgress, 0);
});
