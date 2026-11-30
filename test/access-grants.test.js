import test from 'node:test';
import assert from 'node:assert/strict';
import { chmod, mkdir, mkdtemp, readFile, realpath, rm, stat, symlink, writeFile } from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { Store } from '../src/core/store.js';
import { Engine } from '../src/engine.js';
import { CliAdapters } from '../src/agents/adapters.js';
import { invocation } from '../src/agents/providers/cli.js';
import { accessOf, grantValue, parseGrants, GRANT_FILE } from '../src/goals/access-grants.js';
import { id } from '../src/core/util.js';

// WO-11a: 프로젝트별 접근 허용 파일과 세션 실행 인자. 모델 호출 없음(가짜 어댑터), 모든 파일은 임시 폴더.
const NOW = 1000;
let counter = 0;
const grant = (kind, value, status = 'granted', extra = {}) => ({ id: `g-${++counter}`, kind, value, status,
  source: 'manual', quote: null, proposedAt: NOW, decidedAt: NOW, decidedBy: 'local', revokedAt: null, expiresAt: null, ...extra });
const data = (...grants) => ({ version: 1, grants });
const ready = ({ provider }) => ({ provider, canTest: true, checks: ['installed', 'cwd', 'login', 'auth', 'trust']
  .map(key => ({ id: key, status: 'ready', ...(key === 'installed' ? { detail: '1.0' } : {}) })) });
const jobs = engine => Promise.all([...engine.running.values()].map(j => j.promise));

test('values are checked: ssh aliases keep to the Host-name form, network is all-or-nothing, folders are absolute and stay a reserved format', () => {
  assert.equal(grantValue('ssh', 'lab-box'), 'lab-box');
  assert.equal(grantValue('ssh', 'Lab-BOX'), 'Lab-BOX', 'host names keep their case (ssh matches Host case-sensitively)');
  for (const bad of ['', '-oProxyCommand=x', 'a b', 'a;b', 'a*', 'host`x`', "a'b", 'a\nb', 'x'.repeat(65), 5, null])
    assert.throws(() => grantValue('ssh', bad), /ssh 대상/, JSON.stringify(bad));
  assert.equal(grantValue('network', 'all'), 'all');
  assert.throws(() => grantValue('network', 'example.com'), /전체 허용/);
  assert.equal(grantValue('folder', '/data/models/../models'.replace('/../models', '')), '/data/models');
  for (const bad of ['relative/x', '/a/../b', '/a\0b', '', 5]) assert.throws(() => grantValue('folder', bad), /절대 경로/);
  assert.throws(() => grantValue('rsh', 'x'), /종류/);
});

test('the file is checked as a whole: format, duplicates, one network grant, no expiry yet, at most 50', () => {
  assert.deepEqual(parseGrants(data(grant('ssh', 'lab-box'))).grants[0].expiresAt, null);
  assert.throws(() => parseGrants({ version: 2, grants: [] }), /형식/);
  assert.throws(() => parseGrants({ version: 1 }), /형식/);
  assert.throws(() => parseGrants(data(grant('ssh', 'a', 'granted', { id: 'same' }), grant('ssh', 'b', 'granted', { id: 'same' }))), /겹/);
  assert.throws(() => parseGrants(data(grant('ssh', 'a', 'maybe'))), /상태/);
  assert.throws(() => parseGrants(data(grant('ssh', 'a', 'granted', { expiresAt: 5 }))), /시각/);
  assert.throws(() => parseGrants(data(grant('network', 'all'), { ...grant('network', 'all'), id: 'g-2' })), /하나만/);
  assert.doesNotThrow(() => parseGrants(data(grant('network', 'all'), { ...grant('network', 'all', 'revoked'), id: 'g-2' })));
  assert.throws(() => parseGrants({ version: 1, grants: Array.from({ length: 51 }, (_, i) => ({ ...grant('ssh', `h${i}`), id: `g-${i}` })) }), /50개/);
});

test('only granted ssh and network entries produce access; proposed, denied, revoked and folder never do', () => {
  assert.equal(accessOf(null), null);
  assert.equal(accessOf(data(grant('ssh', 'a', 'proposed'), grant('ssh', 'b', 'denied'), grant('ssh', 'c', 'revoked'), grant('folder', '/x'))), null);
  const both = accessOf(data(grant('ssh', 'lab-box'), grant('ssh', 'gpu-box', 'granted'), grant('network', 'all'), grant('folder', '/x'),
    grant('ssh', 'old', 'revoked')));
  assert.deepEqual([both.ssh, both.network, both.ids.length], [['lab-box', 'gpu-box'], true, 3], 'the folder entry gives no id either');
});

test('invocation: the exact Claude and Codex arguments, none for read-only sessions, and nothing changes without access', () => {
  const claude = { provider: 'claude', mode: 'workspace-write', cwd: '/w', requestedId: id() };
  const codex = { provider: 'codex', mode: 'workspace-write', cwd: '/w' };
  const ssh = { ssh: ['lab-box'], network: false, ids: ['g1'] }, net = { ssh: [], network: true, ids: ['g2'] };
  assert.deepEqual(invocation(claude, null), invocation(claude), 'no access: the same arguments as before');
  assert.deepEqual(invocation(codex, null), invocation(codex));
  const args = invocation(claude, ssh).args, at = args.indexOf('--settings');
  assert.ok(at > 0);
  // 옵션 종료(`--`) 뒤의 원격 명령만 허용하는 형태(공식 접두 문법 `:*`이 아님)
  assert.equal(args[at + 1], '{"permissions":{"allow":["Bash(ssh -- lab-box *)"]}}');
  assert.equal(args.filter(a => a === '--settings').length, 1);
  assert.deepEqual(invocation({ ...claude, nativeId: id() }, ssh).args.slice(at, at + 2), ['--settings', args[at + 1]], 'also when resuming');
  assert.equal(JSON.parse(invocation(claude, { ssh: ['a', 'b'], network: false, ids: [] }).args[at + 1]).permissions.allow.length, 2);
  assert.equal(invocation(claude, net).args.includes('--settings'), false, 'network alone adds nothing for Claude');
  const codexArgs = invocation(codex, net).args;
  const netAt = codexArgs.indexOf('sandbox_workspace_write.network_access=true');
  assert.equal(codexArgs[netAt - 1], '-c');
  assert.ok(netAt > codexArgs.indexOf('sandbox_mode="workspace-write"'));
  assert.equal(invocation({ ...codex, nativeId: id() }, net).args.includes('sandbox_workspace_write.network_access=true'), true);
  assert.equal(invocation(codex, ssh).args.some(a => String(a).includes('network_access')), false, 'ssh alone does not open the Codex network');
  for (const readOnly of [{ ...claude, mode: 'read-only' }, { ...codex, mode: 'read-only' }]) {
    assert.deepEqual(invocation(readOnly, { ...ssh, network: true }), invocation(readOnly), 'read-only sessions never get access');
  }
  const gemini = { provider: 'gemini', mode: 'workspace-write', cwd: '/w', requestedId: id() };
  assert.equal(invocation(gemini, { ...ssh, network: true }).args.join(' ').includes('lab-box'), false);
});

async function world(t) {
  const dir = await realpath(await mkdtemp(path.join(os.tmpdir(), 'roundtable-grants-')));
  const store = new Store(), engine = new Engine(store, { adapters: new CliAdapters() });
  engine.dataDir = dir;
  t.after(async () => { await engine.shutdown(); store.close(); await rm(dir, { recursive: true, force: true }); });
  const project = engine.createProject({ name: 'Album' });
  return { dir, store, engine, project };
}

test('the file is read and written privately: 0600, a missing file is empty, a broken or linked one is refused and gives no access', async t => {
  const w = await world(t), file = path.join(w.dir, 'projects', w.project.id, GRANT_FILE);
  assert.deepEqual(await w.engine.readAccessGrants(w.project.id), { version: 1, grants: [] });
  await w.engine.writeAccessGrants(w.project.id, data(grant('ssh', 'lab-box'), grant('network', 'all', 'proposed')));
  assert.equal((await stat(file)).mode & 0o777, 0o600);
  assert.equal((await stat(path.dirname(file))).mode & 0o777, 0o700);
  assert.equal((await w.engine.readAccessGrants(w.project.id)).grants.length, 2);
  const meta = w.store.get('projects', w.project.id).access;
  assert.deepEqual(meta, { file: GRANT_FILE, granted: 1, proposed: 1, total: 2 }, 'the project record keeps only counts');
  assert.equal(JSON.stringify(w.store.get('projects', w.project.id)).includes('lab-box'), false);
  const run = { projectId: w.project.id };
  assert.deepEqual((await w.engine.accessFor(run)).ssh, ['lab-box']);
  assert.equal(await w.engine.accessFor(run, { readOnly: true }), null);
  assert.equal(await w.engine.accessFor({ projectId: null }), null);
  await chmod(file, 0o644);
  await assert.rejects(w.engine.readAccessGrants(w.project.id));
  assert.equal(await w.engine.accessFor(run), null, 'a file with open permissions gives nothing');
  await chmod(file, 0o600);
  await writeFile(file, '{not json', { mode: 0o600 });
  assert.equal(await w.engine.accessFor(run), null, 'a broken file gives nothing');
  await rm(file);
  await symlink(path.join(w.dir, 'elsewhere.json'), file);
  assert.equal(await w.engine.accessFor(run), null, 'a linked file gives nothing');
  await rm(file);
  const other = w.engine.createProject({ name: 'Linked' }), elsewhere = path.join(w.dir, 'elsewhere');
  await mkdir(elsewhere);
  await mkdir(path.join(w.dir, 'projects'), { recursive: true });
  await symlink(elsewhere, path.join(w.dir, 'projects', other.id));
  await assert.rejects(w.engine.writeAccessGrants(other.id, data(grant('ssh', 'x'))), /심볼릭 링크/);
  assert.equal((await readFile(path.join(w.dir, 'elsewhere')).catch(() => null)), null);
  await assert.rejects(w.engine.writeAccessGrants(w.project.id, data(grant('ssh', 'bad value'))), /ssh 대상/);
});

async function dispatchWorld(t) {
  const w = await world(t), cwd = await realpath(await mkdtemp(path.join(os.tmpdir(), 'roundtable-grants-cwd-')));
  const seen = [];
  const adapters = w.engine.adapters;
  adapters.diagnose = async input => ready(input);
  adapters.deliver = async (session, delivery, options) => {
    seen.push({ session, delivery, access: options?.access ?? null });
    return { status: 'succeeded', nativeId: session.nativeId || id(), result: '진행 중' };
  };
  t.after(() => rm(cwd, { recursive: true, force: true }));
  const make = (provider, role = 'actor', folder = cwd) => w.engine.createSession({ provider, cwd: folder, role, name: `${provider}-${role}`,
    mode: role === 'reviewer' ? 'read-only' : 'workspace-write' });
  const cycle = async () => { await w.engine.tick(); await jobs(w.engine); await w.engine.roleJobs?.get(w.project.id); };
  const goal = (session, projectId, extra = {}) => w.engine.createRun({ sessionId: session.id, projectId, decisionFlow: false, goal: '작업',
    criteria: [{ label: 'proof', type: 'file', path: 'proof.txt' }], ...extra });
  return { ...w, cwd, seen, make, cycle, goal };
}

test('a delivery gets the access of its own project only, records grant ids (never values), and a revoked grant leaves the next delivery', async t => {
  const w = await dispatchWorld(t);
  await w.engine.writeAccessGrants(w.project.id, data(grant('ssh', 'lab-box'), grant('network', 'all')));
  const elsewhere = w.engine.createProject({ name: 'Other' });
  const apart = await realpath(await mkdtemp(path.join(os.tmpdir(), 'roundtable-grants-apart-')));
  t.after(() => rm(apart, { recursive: true, force: true }));
  const claude = await w.make('claude'), codex = await w.make('codex', 'actor', apart);      // 같은 폴더의 두 목표는 동시에 쓰지 않으므로 다른 프로젝트는 다른 폴더를 쓴다
  const mine = await w.goal(claude, w.project.id), theirs = await w.goal(codex, elsewhere.id);
  w.engine.change(mine.id, 'resume');
  w.engine.change(theirs.id, 'resume');
  await w.cycle();
  const first = w.seen.find(s => s.session.id === claude.id), foreign = w.seen.find(s => s.session.id === codex.id);
  assert.deepEqual([first.access.ssh, first.access.network], [['lab-box'], true]);
  assert.equal(foreign.access, null, 'another project\'s goal gets nothing from this project');
  const record = w.store.get('deliveries', first.delivery.id);
  assert.equal(record.accessGrantIds.length, 2);
  assert.equal(JSON.stringify(record.accessGrantIds).includes('lab-box'), false);
  assert.equal(JSON.stringify(w.store.events(0, 5000)).includes('lab-box'), false, 'no event carries the value');
  assert.equal(w.store.get('deliveries', foreign.delivery.id).accessGrantIds, undefined);
  const file = await w.engine.readAccessGrants(w.project.id);
  file.grants[0].status = 'revoked';
  file.grants[0].revokedAt = NOW;
  await w.engine.writeAccessGrants(w.project.id, file);
  w.seen.length = 0;
  await w.cycle();
  const next = w.seen.find(s => s.session.id === claude.id);
  assert.deepEqual([next?.access?.ssh, next?.access?.network], [[], true], 'the revoked ssh entry is gone from the next delivery');
});

test('reviewers and read-only deliveries get no access, and a role change keeps the project\'s access for the new session', async t => {
  const w = await dispatchWorld(t);
  await w.engine.writeAccessGrants(w.project.id, data(grant('ssh', 'lab-box')));
  const codex = await w.make('codex'), reviewer = await w.make('claude', 'reviewer');
  const run = await w.goal(codex, w.project.id, { reviewerId: reviewer.id, decisionFlow: true, reviewPolicy: 'failure' });
  assert.ok(run);
  w.engine.change(run.id, 'resume');
  for (let i = 0; i < 4; i++) await w.cycle();
  const work = w.seen.find(s => s.delivery.kind === 'work'), review = w.seen.find(s => s.delivery.kind === 'review');
  assert.deepEqual(work.access.ssh, ['lab-box'], 'a Codex session gets the ssh entry as a value, the adapter adds nothing without network');
  assert.ok(review, 'the review was asked');
  assert.equal(review.access, null, 'the reviewer gets no access');
  const solo = await w.make('codex'), second = w.engine.createProject({ name: 'Two' });
  await w.engine.writeAccessGrants(second.id, data(grant('ssh', 'gpu-box'), grant('network', 'all')));
  const lone = await w.goal(solo, second.id);
  w.engine.change(lone.id, 'resume');
  await w.cycle();
  await w.engine.requestRoleChange(second.id, { lead: { provider: 'claude', model: 'opus' } });
  for (let i = 0; i < 5; i++) await w.cycle();
  const changed = w.engine.run(lone.id);
  assert.notEqual(changed.sessionId, solo.id, 'the goal is bound to a new session');
  for (let i = 0; i < 3; i++) await w.cycle();
  const after = w.seen.filter(s => s.session.id === changed.sessionId && s.delivery.kind === 'work').at(-1);
  assert.deepEqual([after?.access?.ssh, after?.access?.network], [['gpu-box'], true], 'the new session gets the project\'s access without asking again');
});

test('the Claude rule only fits remote commands after "--": options placed after the host (ProxyCommand, LocalCommand, -F) never fit', () => {
  const [rule] = JSON.parse(invocation({ provider: 'claude', mode: 'workspace-write', cwd: '/w', requestedId: id() },
    { ssh: ['lab-box'], network: false, ids: [] }).args.find(a => a.startsWith('{"permissions"'))).permissions.allow;
  const prefix = rule.replace(/^Bash\(/, '').replace(/\*\)$/, '');      // `Bash(<prefix>*)`: 앞부분이 같으면 맞는다
  const fits = command => command.startsWith(prefix);
  assert.equal(prefix, 'ssh -- lab-box ');
  for (const bad of ['ssh lab-box -o ProxyCommand="open -a Calculator" true', 'ssh lab-box hostname', 'ssh lab-box', 'ssh -o ProxyCommand=x lab-box true',
    'ssh -F /tmp/evil lab-box true', 'ssh -- lab-box2 hostname', 'ssh -- other-box hostname', 'ssh  -- lab-box hostname', 'ssh -- lab-box']) {
    assert.equal(fits(bad), false, bad);
  }
  for (const good of ['ssh -- lab-box hostname', 'ssh -- lab-box nvidia-smi --query-gpu=name --format=csv,noheader']) assert.equal(fits(good), true, good);
  assert.equal(fits('ssh -- lab-box -o ProxyCommand=x'), true, 'after "--" this is the remote command text, not an ssh option');
  for (const bad of ['-x', '.hidden', '-lab', '_x']) assert.throws(() => grantValue('ssh', bad), /ssh 대상/, bad);
});

test('a work request names the only allowed remote form and aliases when an ssh grant exists; reviews, decisions, other projects get nothing', async t => {
  const w = await world(t), other = w.engine.createProject({ name: 'Other' });
  const work = await realpath(await mkdtemp(path.join(os.tmpdir(), 'roundtable-grants-work-')));
  t.after(() => rm(work, { recursive: true, force: true }));
  const claude = await w.engine.createSession({ provider: 'claude', cwd: work, mode: 'workspace-write', role: 'actor', name: 'c' });
  const run = { id: 'r1', goal: 'g', version: 1, iteration: 0, criteria: [], projectId: w.project.id, sessionId: claude.id, cwd: work, decisionFlow: false };
  assert.equal(w.engine.prompt(run, 'work').includes('ssh --'), false, 'no grant, no line');
  await w.engine.writeAccessGrants(w.project.id, data(grant('ssh', 'lab-box'), grant('network', 'all'), grant('ssh', 'gpu-box', 'proposed')));
  const asked = w.engine.prompt(run, 'work');
  assert.match(asked, /원격 접속은 `ssh -- <별칭> <명령>` 형태만 허용됩니다\. 별칭 앞의 `--`는 필수이고 그 뒤에 ssh 옵션을 둘 수 없습니다\. 허용된 별칭은 이 프로젝트의 허용된 접근 기록에서 확인합니다\./);
  assert.equal(asked.includes('lab-box'), false, 'the notice carries no alias value (it would travel with the request body)');
  assert.equal(asked.includes('gpu-box'), false, 'a proposal is not announced');
  assert.equal(w.engine.prompt(run, 'review').includes('ssh --'), false);
  assert.equal(w.engine.prompt(run, 'decision').includes('ssh --'), false);
  assert.equal(w.engine.prompt({ ...run, projectId: other.id }, 'work').includes('ssh --'), false, 'another project');
  assert.equal(w.engine.prompt({ ...run, projectId: null }, 'work').includes('ssh --'), false);
  await w.engine.writeAccessGrants(w.project.id, data(grant('network', 'all')));
  assert.equal(w.engine.prompt(run, 'work').includes('ssh --'), false, 'network alone adds no ssh line');
});

test('a linked project folder is refused on every read path too (list, request text, access), even if the target holds a valid file', async t => {
  const w = await world(t), elsewhere = path.join(w.dir, 'elsewhere');
  await mkdir(elsewhere);
  await writeFile(path.join(elsewhere, GRANT_FILE), JSON.stringify(data(grant('ssh', 'lab-box'), grant('ssh', 'gpu-box', 'proposed'))), { mode: 0o600 });
  await rm(path.join(w.dir, 'projects', w.project.id), { recursive: true, force: true });
  await mkdir(path.join(w.dir, 'projects'), { recursive: true });
  await symlink(elsewhere, path.join(w.dir, 'projects', w.project.id));
  const stored = w.store.get('projects', w.project.id);
  stored.access = { file: GRANT_FILE, granted: 1, proposed: 1, total: 2 };
  w.store.put('projects', stored);
  await assert.rejects(w.engine.readAccessGrants(w.project.id), /심볼릭 링크/);
  assert.equal(await w.engine.accessFor({ projectId: w.project.id }), null);
  assert.deepEqual(w.engine.accessItems(), [], 'no decision item from the linked folder');
  assert.equal(w.engine.accessNotice({ projectId: w.project.id }), '');
  await assert.rejects(w.engine.decideAccess(w.project.id, 'g-1', 'grant'));
});

test('an alias with capital letters goes into the rule exactly as written, and its other-case twin is neither the same rule nor proposed again', async t => {
  const [rule] = JSON.parse(invocation({ provider: 'claude', mode: 'workspace-write', cwd: '/w', requestedId: id() },
    { ssh: ['Lab-Box'], network: false, ids: [] }).args.find(a => a.startsWith('{"permissions"'))).permissions.allow;
  assert.equal(rule, 'Bash(ssh -- Lab-Box *)');
  assert.equal('ssh -- lab-box hostname'.startsWith('ssh -- Lab-Box '), false, 'a lower-case command does not fit (it would be another Host entry)');
  const w = await world(t);
  await w.engine.writeAccessGrants(w.project.id, data(grant('ssh', 'Lab-Box')));
  assert.deepEqual((await w.engine.accessFor({ projectId: w.project.id })).ssh, ['Lab-Box'], 'an old record in capitals still reads and applies as it is');
});

test('a Claude writing delivery carries the safe-command rules (default on, none for reviewers, codex or off) and its command log is stored', async t => {
  const w = await dispatchWorld(t);
  w.engine.folderBusy = () => null;      // 이 시험은 요청에 실리는 규칙만 본다(같은 폴더의 목표를 차례로 보내는 규칙은 one-writer-per-folder 시험)
  const claude = await w.make('claude'), reviewer = await w.make('claude', 'reviewer'), codex = await w.make('codex');
  w.engine.adapters.deliver = async (session, delivery, options) => {
    w.seen.push({ session, delivery, access: options?.access ?? null });
    return { status: 'succeeded', nativeId: session.nativeId || id(), result: '진행 중', commandLog: ['ls -la', 'git status'] };
  };
  const asking = async (session, projectId, ask = true) => {      // 실행 허가 묻기는 승인 서버가 있는 실행에서만 기본으로 켜진다: 시험에서는 직접 정한다
    const run = await w.goal(session, projectId), saved = w.store.get('runs', run.id);
    saved.askApprovals = ask;
    w.store.put('runs', saved);
    return run;
  };
  for (const session of [claude, reviewer, codex]) w.engine.change((await asking(session, w.project.id)).id, 'resume');
  await w.cycle();
  const of = session => w.seen.find(s => s.session.id === session.id);
  assert.ok(of(claude).access.safe.allow.includes('Bash(ls:*)'));
  assert.ok(of(claude).access.safe.deny.some(rule => rule.includes(w.engine.dataDir)), 'the data folder is not readable without asking');
  assert.deepEqual(of(claude).access.ssh, []);
  assert.equal(of(reviewer).access, null, 'read-only role: nothing');
  assert.equal(of(codex).access, null, 'only the Claude CLI takes these rules');
  const record = w.store.get('deliveries', of(claude).delivery.id);
  assert.deepEqual(record.commandLog, ['ls -la', 'git status']);
  assert.equal(record.accessGrantIds, undefined, 'no grants, no grant ids');
  await w.engine.setSafeCommands(w.project.id, { enabled: false });
  w.seen.length = 0;
  const again = await w.make('claude');
  w.engine.change((await asking(again, w.project.id)).id, 'resume');
  await w.cycle();
  assert.equal(of(again).access, null, 'turned off for the project');
  await w.engine.setSafeCommands(w.project.id, { enabled: true });
  w.seen.length = 0;
  const quiet = await w.make('claude'), other = w.engine.createProject({ name: 'Other' }), third = await w.make('claude');
  w.engine.change((await asking(quiet, w.project.id, false)).id, 'resume');
  w.engine.change((await asking(third, other.id)).id, 'resume');
  await w.cycle();
  assert.equal(of(quiet).access, null, 'a goal that does not ask for approvals keeps denying everything');
  assert.ok(of(third).access.safe, 'another project with approvals on gets the default set');
});
