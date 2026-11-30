import test from 'node:test';
import assert from 'node:assert/strict';
import os from 'node:os';
import path from 'node:path';
import { mkdtemp, mkdir, writeFile, readFile, stat, symlink, realpath } from 'node:fs/promises';
import { execFileSync } from 'node:child_process';
import { Store } from '../src/core/store.js';
import { Engine } from '../src/engine.js';
import { candidatePaths, outsideReadsView, isSecretFileName } from '../src/goals/outside-files.js';
import { renderIntakePage, outsideReadsPanel } from '../public/views/render-intake-page.js';
import { projectSummary } from '../src/web/state-summary.js';
import { PUBLIC_ACTOR } from '../src/core/actor.js';

async function world(t) {
  const store = new Store(':memory:'), engine = new Engine(store);
  t.after(() => engine.shutdown('abort'));
  const root = await realpath(await mkdtemp(path.join(os.tmpdir(), 'rt-out-'))), work = path.join(root, 'work'), away = path.join(root, 'away');
  await mkdir(work);await mkdir(away);
  const home = await realpath(os.homedir());
  const project = { id: 'p1', name: 'P', createdAt: 1, intake: { status: 'waiting', round: 1, folder: work, requirement: '', questions: [], spec: {}, sources: {}, outsideReads: [] } };
  const put = patch => { Object.assign(project.intake, patch);store.put('projects', project); };
  return { store, engine, work, away, root, home, project, put };
}

test('candidate paths come only from what the user wrote, ~ is expanded, and only the denied name matches', () => {
  const home = '/Users/you';
  assert.deepEqual(candidatePaths(['읽어줘 ~/Project/w/R.md 그리고 /etc/hosts', '`/opt/x/R.md`.'], 'R.md', home), ['/Users/you/Project/w/R.md', '/opt/x/R.md']);
  assert.deepEqual(candidatePaths(['no paths here'], 'R.md', home), []);
  assert.equal(isSecretFileName('.env'), true);assert.equal(isSecretFileName('server.pem'), true);assert.equal(isSecretFileName('credentials.json'), true);assert.equal(isSecretFileName('RESPONSIBILITIES.md'), false);
});

test('record, move to the work folder (0600, git excluded), and regenerate: copying alone sends nothing, the original path never leaves the server', async t => {
  const w = await world(t), source = path.join(w.away, 'RESPONSIBILITIES.md');
  await writeFile(source, '# 책임\n총괄은 …');
  execFileSync('git', ['init', '-q'], { cwd: w.work });
  w.put({ requirement: `모델 만들어줘. ${source} 를 참고해` });
  w.engine.recordOutsideReads(w.project, [{ tool: 'Read', target: 'RESPONSIBILITIES.md' }]);w.put({});
  const rec = w.project.intake.outsideReads[0];
  assert.deepEqual([rec.name, rec.status, rec.canMove, rec.path], ['RESPONSIBILITIES.md', 'denied', true, undefined], 'S5: the original path is not in the project record');
  assert.equal(w.store.get('meta', `outside-read-path:p1:${rec.id}`).path, source, 'it lives in a server-only meta row');
  assert.equal(w.store.get('projects', 'p1').intake.requirement.includes(source), true, 'the user\'s own request text keeps their words; only the record has no path');
  w.engine.recordOutsideReads(w.project, [{ tool: 'Read', target: 'RESPONSIBILITIES.md' }]);assert.equal(w.project.intake.outsideReads.length, 1, 'no duplicate for the same name');
  const deliveriesBefore = w.store.all('deliveries').length;
  const moved = await w.engine.moveOutsideFile('p1', rec.id);
  const copy = path.join(w.work, '.roundtable', 'attachments', 'RESPONSIBILITIES.md');
  assert.equal(await readFile(copy, 'utf8'), '# 책임\n총괄은 …');assert.equal((await stat(copy)).mode & 0o777, 0o600);
  assert.match(await readFile(path.join(w.work, '.git', 'info', 'exclude'), 'utf8'), /^\.roundtable\/$/m);
  assert.equal(execFileSync('git', ['status', '--porcelain'], { cwd: w.work, encoding: 'utf8' }).trim(), '', 'the copy is not a repository change');
  const after = moved.intake.outsideReads[0];assert.deepEqual([after.status, after.movedRel, after.applied, after.size], ['moved', '.roundtable/attachments/RESPONSIBILITIES.md', false, Buffer.byteLength('# 책임\n총괄은 …')]);
  assert.equal(w.store.all('deliveries').length, deliveriesBefore, 'copying alone does not resend the round');
  assert.equal(w.engine.movedFilesBlock(moved.intake).includes('.roundtable/attachments/RESPONSIBILITIES.md'), true, 'the prompt lists the copy');
  const view = outsideReadsView(moved.intake);assert.equal(JSON.stringify(view).includes(source), false, 'the original path is not in the view');
  const summary = projectSummary(w.store.get('projects', 'p1')).intake.outsideReads;assert.equal(JSON.stringify(summary).includes(source), false, 'nor in the state summary');assert.equal(summary[0].name, 'RESPONSIBILITIES.md');assert.equal('path' in summary[0], false);
  assert.deepEqual(await w.engine.checkOutsideChanges('p1'), { [rec.id]: false });
  await writeFile(source, '# 바뀜');assert.deepEqual(await w.engine.checkOutsideChanges('p1'), { [rec.id]: true }, 'a changed original is reported, not overwritten');
  assert.equal(await readFile(copy, 'utf8'), '# 책임\n총괄은 …');
});

test('refusals: secret names, links, folders, sensitive folders, too big, no known path, public requests; nothing is copied', async t => {
  const w = await world(t);
  await writeFile(path.join(w.away, '.env'), 'K=1');await writeFile(path.join(w.away, 'real.md'), 'x');await symlink(path.join(w.away, 'real.md'), path.join(w.away, 'link.md'));await mkdir(path.join(w.away, 'dir.md'));
  await writeFile(path.join(w.away, 'big.md'), 'x'.repeat(1024 * 1024 + 1));await writeFile(path.join(w.away, 'bin.md'), Buffer.from([0x61, 0, 0x62]));
  const add = (name, p, extra = {}) => { w.project.intake.outsideReads.push({ id: name, name, round: 1, at: 1, status: 'denied', canMove: Boolean(p), ...extra });if (p) w.store.put('meta', { id: `outside-read-path:p1:${name}`, kind: 'outside-read-path', projectId: 'p1', recordId: name, path: p });w.put({}); };
  add('.env', path.join(w.away, '.env'));add('link.md', path.join(w.away, 'link.md'));add('dir.md', path.join(w.away, 'dir.md'));add('big.md', path.join(w.away, 'big.md'));add('bin.md', path.join(w.away, 'bin.md'));add('nopath.md', null);
  add('ssh.md', path.join(w.home, '.ssh', 'config'));add('ok.md', path.join(w.away, 'real.md'));
  for (const [name, pattern] of [['.env', /비밀 이름/], ['link.md', /일반 파일/], ['dir.md', /일반 파일/], ['big.md', /너무 큽니다/], ['bin.md', /텍스트 문서/], ['nopath.md', /경로를 찾지 못했습니다/], ['ssh.md', /민감한 위치|찾을 수 없습니다/]])
    await assert.rejects(w.engine.moveOutsideFile('p1', name), error => pattern.test(error.message), name);
  await assert.rejects(w.engine.moveOutsideFile('p1', 'ok.md', { actor: PUBLIC_ACTOR }), error => error.status === 403);
  await assert.rejects(stat(path.join(w.work, '.roundtable')), 'nothing was copied');
});

test('regenerate only after a copy, replaces this round\'s open questions, steps the round back and starts one request; a second press is refused while it runs', async t => {
  const w = await world(t);
  w.put({ round: 2, questions: [{ id: 'old', status: 'open', round: 2, question: '?', options: [], blocking: true }, { id: 'kept', status: 'answered', round: 1, question: '!', answer: 'a' }],
    outsideReads: [{ id: 'r', name: 'R.md', round: 2, at: 1, status: 'denied', canMove: true }] });
  assert.throws(() => w.engine.regenerateIntakeRound('p1'), error => error.status === 409 && /새 파일이 없습니다/.test(error.message));
  w.project.intake.outsideReads[0].status = 'moved';w.project.intake.outsideReads[0].movedRel = '.roundtable/attachments/R.md';w.put({});
  let started = 0;w.engine.intakeRound = () => { started++; };
  const done = w.engine.regenerateIntakeRound('p1');
  assert.equal(started, 1);assert.deepEqual(done.intake.questions.map(q => q.id), ['kept']);assert.equal(done.intake.round, 1);assert.equal(done.intake.outsideReads[0].applied, true);
  assert.throws(() => w.engine.regenerateIntakeRound('p1'), error => error.status === 409);
});

test('the card offers exactly three fixed choices (no read-permission choice), then the refresh button after the copy, then "new attachment" when the original changed', () => {
  const denied = outsideReadsPanel({ outsideReads: [{ id: 'a', name: 'R.md', status: 'denied', canMove: true }] });
  for (const text of ['문서 본문 붙여넣기', '요약해서 전달', '작업 폴더로 옮기기']) assert.match(denied, new RegExp(text));
  assert.doesNotMatch(denied, /읽기 권한|허용/);assert.match(denied, /data-outside-move="a"/);
  assert.match(outsideReadsPanel({ outsideReads: [{ id: 'a', name: 'R.md', status: 'denied', canMove: false }] }), /<button type="button" disabled>작업 폴더로 옮기기/);
  const moved = outsideReadsPanel({ outsideReads: [{ id: 'a', name: 'R.md', status: 'moved', movedRel: '.roundtable/attachments/R.md', applied: false }] });
  assert.match(moved, /data-outside-regenerate>새로고침\(다시 질문 만들기\)/);assert.match(moved, /복사만으로 다시 보내지는 않습니다/);assert.doesNotMatch(moved, /data-outside-move/);
  const applied = { outsideReads: [{ id: 'a', name: 'R.md', status: 'moved', movedRel: 'x', applied: true }] };
  assert.doesNotMatch(outsideReadsPanel(applied, {}), /원본이 바뀌었습니다/);assert.match(outsideReadsPanel(applied, { a: true }), /원본이 바뀌었습니다.*data-outside-move="a">새로 첨부/);
  const page = renderIntakePage({ id: 'p', name: 'P', intake: { status: 'waiting', round: 1, questions: [], spec: {}, outsideReads: [{ id: 'a', name: 'R.md', status: 'denied', canMove: true }] } }, { items: [] });
  assert.match(page, /data-intake-outside/);
});


test('S4: a worktree (.git is a file) gets the exclude entry at the real git path; when git cannot say where, nothing is copied', async t => {
  const w = await world(t), source = path.join(w.away, 'N.md');await writeFile(source, '메모');
  execFileSync('git', ['init', '-q', w.away + '/main'], {});
  await writeFile(path.join(w.away, 'main', 'a.txt'), 'x');execFileSync('git', ['-C', w.away + '/main', '-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-q', '--allow-empty', '-m', 'i'], {});
  execFileSync('git', ['-C', w.away + '/main', 'worktree', 'add', '-q', w.work + '/wt', '-b', 'b'], {});
  const tree = path.join(w.work, 'wt');
  assert.equal((await stat(path.join(tree, '.git'))).isFile(), true, 'a worktree has a .git file');
  const p = w.project;p.intake.folder = tree;p.intake.requirement = `읽어줘 ${source}`;w.put({});
  w.engine.recordOutsideReads(p, [{ tool: 'Read', target: 'N.md' }]);w.put({});
  const moved = await w.engine.moveOutsideFile('p1', p.intake.outsideReads[0].id);
  assert.equal(moved.intake.outsideReads[0].excluded, true);
  assert.equal(execFileSync('git', ['status', '--porcelain'], { cwd: tree, encoding: 'utf8' }).trim(), '', 'the copy is not a change in the worktree');
  const broken = await world(t), brokenSource = path.join(broken.away, 'B.md');await writeFile(brokenSource, 'x');
  await mkdir(path.join(broken.work, 'bad'));await writeFile(path.join(broken.work, 'bad', '.git'), 'gitdir: /nonexistent/place\n');
  const q = broken.project;q.intake.folder = path.join(broken.work, 'bad');q.intake.requirement = `읽어줘 ${brokenSource}`;broken.put({});
  broken.engine.recordOutsideReads(q, [{ tool: 'Read', target: 'B.md' }]);broken.put({});
  await assert.rejects(broken.engine.moveOutsideFile('p1', q.intake.outsideReads[0].id), error => error.status === 409 && /git 제외 파일 위치/.test(error.message));
  await assert.rejects(stat(path.join(broken.work, 'bad', '.roundtable')), 'not copied without a working exclude');
});

test('S9: sensitive folders are matched after resolving the parent (links into ~/.aws) and ignoring case on macOS', async t => {
  const w = await world(t), { symlink } = await import('node:fs/promises');
  const fakeHome = path.join(w.root, 'home');await mkdir(path.join(fakeHome, '.aws'), { recursive: true });await writeFile(path.join(fakeHome, '.aws', 'notes.md'), 'x');
  const link = path.join(w.away, 'innocent');await symlink(path.join(fakeHome, '.aws'), link);
  const previous = process.env.HOME;process.env.HOME = fakeHome;t.after(() => { process.env.HOME = previous; });
  const add = (name, p) => { w.project.intake.outsideReads.push({ id: name, name: path.basename(p), round: 1, at: 1, status: 'denied', canMove: true });w.store.put('meta', { id: `outside-read-path:p1:${name}`, kind: 'outside-read-path', projectId: 'p1', path: p });w.put({}); };
  add('direct', path.join(fakeHome, '.aws', 'notes.md'));add('viaLink', path.join(link, 'notes.md'));
  if (process.platform === 'darwin') { await mkdir(path.join(fakeHome, '.GnuPG'), { recursive: true });await writeFile(path.join(fakeHome, '.GnuPG', 'k.md'), 'x');add('cased', path.join(fakeHome, '.gnupg', 'k.md')); }
  const cases = ['direct', 'viaLink', ...(process.platform === 'darwin' ? ['cased'] : [])];
  for (const name of cases) await assert.rejects(w.engine.moveOutsideFile('p1', name), error => /민감한 위치|찾을 수 없습니다/.test(error.message), name);
});
