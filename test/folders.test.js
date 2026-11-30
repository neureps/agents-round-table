import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, realpath, rm, stat, symlink } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { Store } from '../src/core/store.js';
import { Engine } from '../src/engine.js';
import { CliAdapters } from '../src/agents/adapters.js';
import { defaultDataDirectory } from '../src/core/util.js';
import { PUBLIC_ACTOR, LOCAL_ACTOR } from '../src/core/actor.js';

// 작업 폴더로 쓸 수 없는 곳(루트·시스템·데이터 폴더·홈 폴더 자체)은 직접 적은 경로에서 거절하고, 프로젝트 폴더는 받는다. 모델 호출 없음.
async function world(t) {
  const root = await realpath(await mkdtemp(path.join(os.tmpdir(), 'roundtable-folders-')));
  const data = path.join(root, 'data'), project = path.join(root, 'project'), home = path.join(root, 'home');
  for (const dir of [data, project, home, path.join(data, 'projects'), path.join(home, 'code')]) await mkdir(dir, { recursive: true });
  const adapters = new CliAdapters();
  adapters.diagnose = async ({ provider }) => ({ provider, canTest: true, checks: [] });
  const store = new Store(), engine = new Engine(store, { adapters });
  engine.dataDir = data;
  const oldHome = process.env.HOME;
  process.env.HOME = home;      // os.homedir()가 이 값을 쓴다(POSIX)
  t.after(async () => { process.env.HOME = oldHome; await engine.shutdown(); store.close(); await rm(root, { recursive: true, force: true }); });
  return { root, data, project, home, engine, store };
}
const exists = path => stat(path).then(() => true, () => false);
const platformDefault = () => defaultDataDirectory();

test('root, system folders, the data folder (and inside it) and the home folder itself are refused; project folders are fine', async t => {
  const w = await world(t);
  for (const dir of ['/', '/etc', '/private/etc', '/usr', '/bin', '/sbin', '/System', '/Library', '/usr/local']) {
    if (!await exists(dir)) continue;
    await assert.rejects(w.engine.workFolder(dir), /작업 폴더로 쓸 수 없습니다/, dir);
  }
  await assert.rejects(w.engine.workFolder(w.data), /작업 폴더로 쓸 수 없습니다/, 'the data folder');
  await assert.rejects(w.engine.workFolder(path.join(w.data, 'projects')), /작업 폴더로 쓸 수 없습니다/, 'inside the data folder');
  await assert.rejects(w.engine.workFolder(w.home), /작업 폴더로 쓸 수 없습니다/, 'the home folder itself');
  assert.equal(await w.engine.workFolder(w.project), w.project);
  assert.equal(await w.engine.workFolder(path.join(w.home, 'code')), path.join(w.home, 'code'), 'a folder inside home is allowed');
  await assert.rejects(w.engine.workFolder(path.join(w.root, 'missing')), /작업 폴더를 찾을 수 없습니다/);
  await assert.rejects(w.engine.workFolder('relative'), /절대 작업 폴더/);
});

test('every place that takes a typed folder applies it: new agent, intake, setup answer and the local quick start', async t => {
  const w = await world(t), lead = { provider: 'claude', model: 'opus' };
  await assert.rejects(w.engine.createSession({ provider: 'claude', cwd: w.home, mode: 'workspace-write', role: 'actor' }), /작업 폴더로 쓸 수 없습니다/);
  await assert.rejects(w.engine.startIntake({ requirement: '고친다', folder: w.data, lead }), /작업 폴더로 쓸 수 없습니다/);
  const setup = w.engine.startIntakeSetup({ requirement: '고친다' });
  const item = w.engine.decisions({ defaultCwd: w.project }).items.find(i => i.kind === 'intakesetup');
  await assert.rejects(w.engine.answerDecision({ id: item.id, option: 'setup', setup: { folder: w.home, lead } }, { defaultCwd: w.project }),
    /작업 폴더로 쓸 수 없습니다/);
  assert.equal(w.store.get('projects', setup.id).intake.status, 'setup', 'nothing started');
  await assert.rejects(w.engine.quickGoal({ requestId: '5b0c1a64-8d0d-4f2b-9f2e-00000000c0de', text: '고친다', folder: w.home }, { defaultCwd: w.project }),
    /작업 폴더를 확인하세요/);
  assert.equal(w.store.all('runs').length, 0);
  const attached = await w.engine.createSession({ provider: 'claude', cwd: w.project, mode: 'workspace-write', role: 'actor' });
  assert.equal(attached.cwd, w.project, 'a project folder works');
});

test('each refusal says why; default data folder, the running program\'s repository, /home-style parents and system data folders are refused', async t => {
  const w = await world(t);
  const why = async (dir, pattern) => assert.rejects(w.engine.workFolder(dir), pattern, dir);
  await why(w.data, /\(프로그램의 데이터 폴더\)/);
  await why(w.home, /\(홈 폴더 자체\)/);
  const usr = '/usr';
  if (await exists(usr)) await why(usr, /\(시스템 폴더\)/);
  if (await exists('/')) await why('/', /\(루트\)/);
  const dataHome = defaultDataDirectory();      // HOME을 임시 폴더로 바꿨으므로 기본 데이터 위치도 그 아래다(XDG_DATA_HOME이 있으면 그쪽)
  await mkdir(dataHome, { recursive: true });
  await why(dataHome, /\(프로그램의 데이터 폴더\)/);
  const repo = path.resolve(path.dirname(new URL(import.meta.url).pathname), '..');
  await why(repo, /\(실행 중인 프로그램의 저장소\)/);
  await why(path.join(repo, 'public'), /\(실행 중인 프로그램의 저장소\)/);
  // macOS의 /home은 /System/Volumes/Data/home으로 풀려 시스템 폴더로 거절된다: 이유는 달라도 거절이어야 한다.
  for (const parent of ['/home', '/root', '/Users']) if (await exists(parent)) await why(parent, /작업 폴더로 쓸 수 없습니다/);
  for (const dir of ['/var/lib', '/var/log', '/run']) if (await exists(dir)) await why(dir, /\(시스템 폴더\)/);
  if (await exists('/usr/local')) {
    await why('/usr/local', /\(시스템 폴더\)/);
  }
});

test('a data folder reached through a link is still the data folder: what is inside its real place is refused', async t => {
  const w = await world(t), link = path.join(w.root, 'data-link');
  await symlink(w.data, link);
  w.engine.dataDir = link;
  await assert.rejects(w.engine.workFolder(path.join(w.data, 'projects')), /\(프로그램의 데이터 폴더\)/);
  await assert.rejects(w.engine.workFolder(path.join(link, 'projects')), /\(프로그램의 데이터 폴더\)/, 'and through the link itself');
});

test('a refused folder is not offered in the lists or chips (local, public, quick options), and typing it or using it as the default is refused', async t => {
  const w = await world(t), old = await realpath(w.home);
  w.store.put('sessions', { id: 'old', cwd: old, role: 'actor', provider: 'claude', createdAt: Date.now() });      // 옛 규칙으로 만들어진 기록
  w.store.put('sessions', { id: 'ok', cwd: w.project, role: 'actor', provider: 'claude', createdAt: Date.now() - 5 });
  assert.deepEqual(w.engine.recentFolders(null), [w.project], 'the old record is left out of the recent folders');
  assert.deepEqual(w.engine.quickOptions(w.project).folders, [w.project], 'and out of the quick-start chips');
  assert.deepEqual(w.engine.quickOptions(w.home).folders, [w.project], 'even when it is the default folder');
  const lead = { provider: 'claude', model: 'opus' };
  w.engine.startIntakeSetup({ requirement: '고친다' });
  for (const publicReq of [false, true]) {
    const item = w.engine.decisions({ actor: publicReq ? PUBLIC_ACTOR : LOCAL_ACTOR, defaultCwd: w.home }).items.find(i => i.kind === 'intakesetup');
    const shown = item.setup.folders.map(f => item.setup.names[f]);
    assert.deepEqual(shown, [path.basename(w.project)], `the setup list (${publicReq ? 'public' : 'local'}) has only the allowed folder`);
  }
  const item = w.engine.decisions({ defaultCwd: w.project }).items.find(i => i.kind === 'intakesetup');
  await assert.rejects(w.engine.answerDecision({ id: item.id, option: 'setup', setup: { folder: old, lead } }, { defaultCwd: w.project }), /\(홈 폴더 자체\)/);
  const quick = w.engine.quickGoal({ requestId: '5b0c1a64-8d0d-4f2b-9f2e-00000000c0de', text: '고친다', folder: old }, { defaultCwd: w.project });
  await assert.rejects(quick, /작업 폴더를 확인하세요/);
  w.store.put('sessions', { id: 'only-old', cwd: old, role: 'actor', provider: 'claude', createdAt: Date.now() + 5 });
  w.store.remove('sessions', 'ok');
  const noPick = w.engine.quickGoal({ requestId: '5b0c1a64-8d0d-4f2b-9f2e-00000000beef', text: '고친다' }, { defaultCwd: old });
  await assert.rejects(noPick, /작업 폴더를 정할 수 없습니다/, 'with nothing allowed left there is no default to fall back to');
});

test('a folder that holds a protected folder is refused without naming a path; project folders beside the data folder are fine', async t => {
  const w = await world(t), up = path.join(w.root, 'holder');
  const holderData = path.join(up, 'data'), holderRepo = path.resolve(path.dirname(new URL(import.meta.url).pathname), '..');
  await mkdir(holderData, { recursive: true });
  w.engine.dataDir = holderData;
  const parentOfData = w.engine.workFolder(up);
  await assert.rejects(parentOfData, error => /이 폴더 안에 보호 폴더/.test(error.message) && !error.message.includes(w.root), 'the parent of the data folder');
  await mkdir(path.join(up, 'sibling'));
  assert.equal(await w.engine.workFolder(path.join(up, 'sibling')), path.join(up, 'sibling'), 'a sibling of the data folder is fine');
  const parentOfRepo = path.dirname(holderRepo);
  await assert.rejects(w.engine.workFolder(parentOfRepo), /이 폴더 안에 보호 폴더|홈 폴더 자체|사용자 폴더들이 모인 폴더|시스템 폴더/, 'the parent of the running program\'s repository');
  const defaultRoot = platformDefault();
  await mkdir(defaultRoot, { recursive: true });
  await assert.rejects(w.engine.workFolder(path.dirname(defaultRoot)), /이 폴더 안에 보호 폴더/, 'the folder that holds the default data location');
  for (const dir of ['/var', '/private/var']) if (await exists(`${dir}/lib`)) await assert.rejects(w.engine.workFolder(dir), /이 폴더 안에 보호 폴더|시스템 폴더/, dir);
});

test('under /usr/local only the system install folders are refused, other folders there are allowed', async t => {
  const w = await world(t);
  for (const dir of ['bin', 'lib', 'sbin', 'share', 'etc']) {
    if (await exists(`/usr/local/${dir}`)) await assert.rejects(w.engine.workFolder(`/usr/local/${dir}`), /작업 폴더로 쓸 수 없습니다/, dir);
  }
  // 허용되는 쪽은 실제 폴더가 필요하므로 규칙 함수로 직접 본다.
  const { folderRefusal } = await import('../src/goals/folders.js');
  assert.equal(folderRefusal('/usr/local/src/album'), null, 'a project under /usr/local');
  assert.equal(folderRefusal('/usr/local/opt/tool'), null);
  const system = ['/usr/local/bin/x', '/usr/local/lib', '/usr/local/share/doc', '/usr/local/etc', '/usr/local/sbin', '/usr/local'];
  for (const dir of system) assert.ok(folderRefusal(dir), dir);
});
