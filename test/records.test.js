import test from 'node:test';
import assert from 'node:assert/strict';
import { chmod, link, lstat, mkdir, mkdtemp, readFile, readdir, realpath, stat, symlink, writeFile } from 'node:fs/promises';
import { spawnSync } from 'node:child_process';
import os from 'node:os';
import path from 'node:path';
import { Store } from '../src/core/store.js';
import { Engine } from '../src/engine.js';
import { RECORDS, README_END, README_START } from '../src/goals/records.js';
import { id } from '../src/core/util.js';
import { PUBLIC_ACTOR, LOCAL_ACTOR } from '../src/core/actor.js';

// WO-15 프로젝트 기록 사본: 전달·결정·README. 모델 호출 0. 정본은 SQLite이고 기록 실패는 전달을 막지 않는다.
async function world(t) {
  const root = await realpath(await mkdtemp(path.join(os.tmpdir(), 'roundtable-records-')));
  const store = new Store(), engine = new Engine(store, { now: () => 1_792_551_600_000 });
  engine.dataDir = path.join(root, 'data');
  await mkdir(engine.dataDir, { recursive: true, mode: 0o700 });
  t.after(async () => { await engine.shutdown(); store.close(); });
  const project = engine.startIntakeSetup({ requirement: '사진 앨범 앱의 업로드 오류를 고쳐 주세요.' });
  const dir = path.join(engine.dataDir, 'projects', project.id);
  const deliver = (extra = {}) => {
    const delivery = { id: id(), runId: null, projectId: project.id, sessionId: 's1', version: 0, kind: 'intake', status: 'succeeded', body: '요청 본문',
      result: '회신 본문',
      finishedAt: 1_792_551_600_000, usage: { total_tokens: 5 }, ...extra };
    engine.store.put('deliveries', delivery);
    return delivery;
  };
  return { root, engine, store, project, dir, deliver };
}
const mode = async file => (await stat(file)).mode & 0o777;

test('a finished delivery is copied to deliveries/<id>.md with a header and masked request and reply, owner-only', async t => {
  const w = await world(t);
  const d = w.deliver({ body: '토큰은 sk-abcdef1234567890 이고 password=hunter2 입니다', result: 'Authorization: Bearer abc.def.ghi 로 접속했습니다' });
  await w.engine.recordsFlush();
  const file = path.join(w.dir, 'deliveries', `${d.id}.md`), text = await readFile(file, 'utf8');
  assert.match(text, /^# 전달 /);
  assert.match(text, /- 종류: intake\n- 상태: succeeded/);
  assert.equal(/sk-abcdef|hunter2|abc\.def\.ghi/.test(text), false, 'secrets are masked');
  assert.match(text, /\[redacted\]/);
  assert.equal(await mode(file), 0o600);
  assert.equal(await mode(path.join(w.dir, 'deliveries')), 0o700);
  assert.equal(await mode(w.dir), 0o700);
  const queued = w.deliver({ status: 'running', finishedAt: undefined });
  await w.engine.recordsFlush();
  assert.equal((await readdir(path.join(w.dir, 'deliveries'))).includes(`${queued.id}.md`), false, 'a running delivery is not copied');
  w.store.put('deliveries', { ...queued, status: 'abandoned' });      // 시험 뒤 정리가 막히지 않게
});

test('a link as the project folder or as a subfolder is refused, the delivery itself goes on, and the failure is an event and a README line without a path',
  async t => {
  const w = await world(t);
  const target = path.join(w.root, 'elsewhere');
  await mkdir(target);
  await mkdir(path.join(w.engine.dataDir, 'projects'), { recursive: true });
  await symlink(target, w.dir);
  const d = w.deliver();
  assert.equal(w.store.get('deliveries', d.id).status, 'succeeded', 'the delivery was stored');
  await w.engine.recordsFlush();
  assert.deepEqual(await readdir(target), [], 'nothing was written through the link');
  const failed = w.store.events?.().filter?.(e => e.kind === 'project.records_failed') ?? [];
  assert.ok(w.engine.recordErrors.get(w.project.id), 'the failure is remembered');
  assert.equal(JSON.stringify(failed).includes(w.root), false, 'no path in the event');
  const w2 = await world(t);
  await mkdir(w2.dir, { recursive: true, mode: 0o700 });
  const other = path.join(w2.root, 'other');
  await mkdir(other);
  await symlink(other, path.join(w2.dir, 'deliveries'));
  w2.deliver();
  await w2.engine.recordsFlush();
  assert.deepEqual(await readdir(other), [], 'a linked subfolder is refused too');
});

test('decisions.md gets one line per decision; access and approval decisions carry only the kind and the ID, notes are masked', async t => {
  const w = await world(t);
  await w.engine.recordDecision({ projectId: w.project.id, kind: 'access', grantId: 'g-123', id: 'access:1', title: 'ssh evilbox 허용',
    options: [{ id: 'grant', label: '허용' }] }, 'grant', { by: 'local' });
  await w.engine.recordDecision({ projectId: w.project.id, kind: 'intakegoal', id: 'x', title: '업로드 오류 수정', options: [{ id: 'create', label: '이 목표 시작' }] },
    'create',
    { by: 'public', note: 'password=hunter2 로 시험' });
  await w.engine.recordAuto(w.store.get('projects', w.project.id), 'fill:2', 'auto');
  const text = await readFile(path.join(w.dir, 'decisions.md'), 'utf8');
  assert.match(text, /^# 결정 기록/);
  const lines = text.split('\n').filter(line => line.startsWith('- '));
  assert.equal(lines.length, 3);
  assert.match(lines[0], /접근 허용 · 허용 · local · ID g-123/);
  assert.equal(text.includes('evilbox'), false, 'the grant value is not written');
  assert.match(lines[1], /첫 목표 · 이 목표 시작 · public · 업로드 오류 수정 · 메모: password=\[redacted\]/);
  assert.equal(text.includes('hunter2'), false);
  assert.match(lines[2], /자동 진행 · fill:2 · auto/);
  assert.equal(await mode(path.join(w.dir, 'decisions.md')), 0o600);
});

test('the folder size limit skips new records without deleting old ones, and a delivery over 1MB is cut with a note', async t => {
  const w = await world(t);
  const first = w.deliver();
  await w.engine.recordsFlush();
  const used = await w.engine.recordBytes(w.project.id, { fresh: true });
  w.engine.recordSoftBytes = used + 50;
  const second = w.deliver({ result: 'x'.repeat(5000) });
  await w.engine.recordsFlush();
  const files = await readdir(path.join(w.dir, 'deliveries'));
  assert.deepEqual(files, [`${first.id}.md`], 'the old file stays and the new record is skipped');
  assert.equal(w.engine.recordErrors.get(w.project.id).what, 'capacity');
  assert.equal(files.includes(`${second.id}.md`), false);
  w.engine.recordSoftBytes = undefined;
  w.engine.recordErrors.clear();
  const big = w.deliver({ result: 'yy '.repeat(RECORDS.deliveryBytes) });
  await w.engine.recordsFlush();
  const text = await readFile(path.join(w.dir, 'deliveries', `${big.id}.md`), 'utf8');
  assert.ok(Buffer.byteLength(text) < RECORDS.deliveryBytes, 'cut');
  assert.match(text, /너무 길어 뒷부분을 생략/);
});

test('README rewrites only the auto region, keeps the person\'s notes, appends a region when the markers are gone, and never follows a link', async t => {
  const w = await world(t);
  await w.engine.refreshReadme(w.project.id);
  const file = path.join(w.dir, 'README.md'), first = await readFile(file, 'utf8');
  assert.ok(first.includes(README_START) && first.includes(README_END));
  assert.match(first, /## 목표\n\n- \(아직 없음\)/);
  assert.match(first, /## 메모/);
  await writeFile(file, first.replace('(이 아래에 직접 적은 글은 자동 갱신이 지우지 않습니다)', '내가 적은 메모'), { mode: 0o600 });
  w.engine.now = () => 1_792_551_600_000 + 60_000;
  await w.engine.refreshReadme(w.project.id);
  const second = await readFile(file, 'utf8');
  assert.ok(second.includes('내가 적은 메모'), 'user notes survive');
  assert.equal(second.split(README_START).length, 2, 'one region only');
  await writeFile(file, '# 내 README\n\n직접 쓴 글\n', { mode: 0o600 });
  await w.engine.refreshReadme(w.project.id);
  const third = await readFile(file, 'utf8');
  assert.ok(third.startsWith('# 내 README\n\n직접 쓴 글') && third.includes(README_START), 'a region is appended after the person\'s text');
  const w2 = await world(t);
  await mkdir(w2.dir, { recursive: true, mode: 0o700 });
  const secret = path.join(w2.root, 'secret.md');
  await writeFile(secret, '비밀', { mode: 0o600 });
  await symlink(secret, path.join(w2.dir, 'README.md'));
  assert.equal(await w2.engine.refreshReadme(w2.project.id), null);
  assert.equal(await readFile(secret, 'utf8'), '비밀', 'the link target was not read or written');
  assert.ok(w2.engine.recordErrors.get(w2.project.id));
});

test('decisions.md and README are written or read only as plain files with one name: a symbolic link or a hard link is refused and the outside file is ' +
  'untouched', async t => {
  const w = await world(t);
  await mkdir(w.dir, { recursive: true, mode: 0o700 });
  const outside = path.join(w.root, 'outside.txt');
  await writeFile(outside, '바깥 파일', { mode: 0o600 });
  await symlink(outside, path.join(w.dir, 'decisions.md'));
  assert.equal(await w.engine.recordDecisionLine(w.project.id, '시각 · 종류'), null, 'a symbolic link is refused (O_NOFOLLOW)');
  assert.equal(await readFile(outside, 'utf8'), '바깥 파일');
  const w2 = await world(t);
  await mkdir(w2.dir, { recursive: true, mode: 0o700 });
  const outside2 = path.join(w2.root, 'outside2.txt');
  await writeFile(outside2, '두 번째 바깥 파일', { mode: 0o600 });
  await link(outside2, path.join(w2.dir, 'decisions.md'));
  assert.equal(await w2.engine.recordDecisionLine(w2.project.id, '시각 · 종류'), null, 'a hard link is refused');
  assert.equal(await readFile(outside2, 'utf8'), '두 번째 바깥 파일', 'nothing was appended to the outside file');
  assert.ok(w2.engine.recordErrors.get(w2.project.id));
  const w3 = await world(t);
  await mkdir(w3.dir, { recursive: true, mode: 0o700 });
  const outside3 = path.join(w3.root, 'secret.md');
  await writeFile(outside3, '읽어서는 안 되는 비밀', { mode: 0o600 });
  await link(outside3, path.join(w3.dir, 'README.md'));
  assert.equal(await w3.engine.refreshReadme(w3.project.id), null, 'a hard-linked README is not read');
  assert.equal(await readFile(outside3, 'utf8'), '읽어서는 안 되는 비밀');
});

test('the failure event carries only the code and no message; the actor is the real one; an access decision keeps no note; automatic steps and approvals ' +
  'reach decisions.md', async t => {
  const w = await world(t);
  await mkdir(path.dirname(w.dir), { recursive: true });
  await writeFile(w.dir, '폴더 자리에 파일');      // 프로젝트 폴더 자리가 파일이라 만들 수 없다
  w.deliver();
  await w.engine.recordsFlush();
  const event = w.store.latestEvents(50).filter(e => e.kind === 'project.records_failed').at(-1);
  assert.deepEqual(Object.keys(event.data).sort(), ['code', 'projectId', 'what'], 'no message, no path');
  assert.equal(JSON.stringify(event).includes(w.root), false);
  const ok = await world(t);
  await ok.engine.recordDecision({ projectId: ok.project.id, kind: 'intakegoal', id: 'i', title: '목표', options: [{ id: 'create', label: '시작' }] }, 'create',
    { by: 'public' });
  await ok.engine.recordDecision({ projectId: ok.project.id, kind: 'access', grantId: 'g-9', id: 'a', title: 'ssh box',
    options: [{ id: 'grant', label: '허용' }] }, 'grant',
    { by: 'local', note: '비밀-메모-xyz' });
  await ok.engine.recordAutoGoalStart(ok.store.get('projects', ok.project.id), { title: '자동으로 시작한 목표' });
  const text = await readFile(path.join(ok.dir, 'decisions.md'), 'utf8');
  assert.match(text, /· 시작 · public · 목표/);
  assert.match(text, /· 허용 · local · ID g-9\n/, 'the access line ends with the ID, no memo');
  assert.equal(text.includes('비밀-메모-xyz'), false);
  assert.match(text, /첫 목표 · 이 목표 시작 · auto · 자동으로 시작한 목표/);
});

test('a secret that straddles the cut line is masked before the cut, and a delivery id that is not a plain id is not copied', async t => {
  const w = await world(t);
  const edge = `${'x '.repeat(149990)}password=hunter2secretvalue and the rest`;      // 비밀이 30만자 근처에 걸친다
  const d = w.deliver({ result: edge });
  w.deliver({ id: '../escape', result: 'x' });
  await w.engine.recordsFlush();
  const text = await readFile(path.join(w.dir, 'deliveries', `${d.id}.md`), 'utf8');
  assert.equal(text.includes('hunter2'), false);
  assert.deepEqual((await readdir(path.join(w.dir, 'deliveries'))).filter(name => name.includes('escape')), []);
});

test('decisions.md or README that is a FIFO is refused without waiting for a reader', async t => {
  const w = await world(t);
  await mkdir(w.dir, { recursive: true, mode: 0o700 });
  assert.equal(spawnSync('mkfifo', [path.join(w.dir, 'decisions.md')]).status, 0);
  assert.equal(spawnSync('mkfifo', [path.join(w.dir, 'README.md')]).status, 0);
  const started = Date.now();
  assert.equal(await w.engine.recordDecisionLine(w.project.id, '시각 · 종류'), null);
  assert.equal(await w.engine.refreshReadme(w.project.id), null);
  assert.ok(Date.now() - started < 3000, 'opening a FIFO did not block');
});

test('a decision answered on the public address is written to decisions.md as public, and one answered locally as local', async t => {
  const w = await world(t);
  await w.engine.proposeAccess(w.project.id, 'ssh lab-box 에서 확인해 주세요', 'goal-user');
  const card = w.engine.decisions().items.find(i => i.kind === 'access');
  await w.engine.answerDecision({ id: card.id, option: 'grant' }, { actor: PUBLIC_ACTOR });
  await w.engine.proposeAccess(w.project.id, 'ssh gpu-box 에서 확인해 주세요', 'goal-user');
  const second = w.engine.decisions().items.find(i => i.kind === 'access');
  await w.engine.answerDecision({ id: second.id, option: 'deny' }, { actor: LOCAL_ACTOR });
  await w.engine.recordsFlush();
  const lines = (await readFile(path.join(w.dir, 'decisions.md'), 'utf8')).split('\n').filter(line => line.startsWith('- '));
  assert.match(lines[0], /접근 허용 · 허용 · public · ID /);
  assert.match(lines[1], /접근 허용 · 허용 안 함 · local · ID /);
  assert.equal(lines.join('\n').includes('lab-box') || lines.join('\n').includes('gpu-box'), false, 'no alias in the record');
});
