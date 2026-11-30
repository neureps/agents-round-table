import test from 'node:test';
import assert from 'node:assert/strict';
import { chmod, mkdir, mkdtemp, readFile, realpath, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { Store } from '../src/core/store.js';
import { Engine } from '../src/engine.js';
import { CliAdapters } from '../src/agents/adapters.js';
import { extractAccess, sshAliasesOf, accessOf } from '../src/goals/access-grants.js';
import { PUBLIC_ACTOR } from '../src/core/actor.js';

// WO-11b: 본문에서 ssh·네트워크 단서를 찾아 제안만 하고, 사용자가 결정함에서 항목별로 허용·거부한다. 모델 호출 0, 별칭은 가상 이름만 쓴다.
const CONFIG = ['Host lab-box other-box', '  HostName 192.0.2.10', 'Host *', '  ServerAliveInterval 30', 'Host wild-*', 'Host gpu-box', ''].join('\n');

test('the config is read only to match words: wildcard hosts are skipped, and only the aliases that appear in the text become candidates', () => {
  const aliases = sshAliasesOf(CONFIG);
  assert.deepEqual([...aliases].sort(), ['gpu-box', 'lab-box', 'other-box']);
  assert.deepEqual(extractAccess('lab-box에서 작업하자', aliases), [], 'a bare word never reveals whether it is an alias (no "ssh <word>" in the text)');
  const out = extractAccess('ssh gpu-box 와 lab-box에서 작업하자', aliases);
  assert.deepEqual(out.map(c => [c.kind, c.value]).sort(), [['ssh', 'gpu-box'], ['ssh', 'lab-box']], 'with "ssh <word>", config aliases in the text count');
  assert.equal(JSON.stringify(out).includes('other-box'), false, 'other-box is not in the text, so it is not exposed');
  assert.equal(extractAccess('ssh gpu-box, lab-boxes are fun, my-lab-box too', aliases).some(c => c.value === 'lab-box'), false, 'whole words only');
  const typed = extractAccess('ssh LAB-BOX 에서', aliases).map(c => c.value);
  assert.deepEqual(typed, ['LAB-BOX'], 'a typed host is kept as typed (ssh matches Host case-sensitively)');
  assert.deepEqual(extractAccess('ssh lab-box 에서', new Set(['Lab-Box'])).map(c => c.value), ['lab-box'], 'a config alias in another case is not the typed one');
  assert.equal(extractAccess('ssh Lab-Box 와 ssh lab-box').length, 1, 'the same host in two cases is one candidate');
});

test('"ssh <name>" is a candidate even without a config entry, but plain words, options and Korean text are not', () => {
  assert.deepEqual(extractAccess('맥에서 ssh lab-box 로 붙어서 nvidia-smi를 돌려').map(c => c.value), ['lab-box']);
  assert.deepEqual(extractAccess('run ssh -p 2222 -i key lab-box hostname').map(c => c.value), ['lab-box']);
  for (const text of ['ssh into the machine', 'use ssh to connect', 'ssh 연결해서 작업', 'ssh -oProxyCommand=x', 'ssh', 'ssh ; rm -rf /', 'SSH keys are fine']) {
    assert.deepEqual(extractAccess(text), [], text);
  }
  assert.equal(extractAccess('ssh lab-box and ssh lab-box again').length, 1, 'one candidate per host');
  assert.deepEqual(extractAccess(`ssh ${'x'.repeat(65)}`), [], 'too long for an alias');
});

test('only explicit network wording gives a network candidate (URLs, downloads and package installs do not), and every quote is in the text', () => {
  for (const text of ['네트워크 접근을 허용해 주세요', '인터넷에 접속해서 모델을 받는다', '외부 서버에 접속한다', 'needs network access', 'internet access is required']) {
    const out = extractAccess(text);
    assert.deepEqual(out.map(c => [c.kind, c.value]), [['network', 'all']], text);
    for (const c of out) assert.equal(text.replace(/\s+/g, ' ').includes(c.quote), true, 'quote is from the text');
  }
  for (const noise of ['모델을 다운로드하고 https://example.com/data 를 받아 와', 'pip install numpy 후 npm install', 'git clone 으로 가져온다', 'curl 로 확인', '인터넷 속도는 상관없다']) {
    assert.deepEqual(extractAccess(noise), [], noise);
  }
  assert.deepEqual(extractAccess('로컬 파일만 고친다'), []);
  const both = extractAccess('ssh lab-box 에서 인터넷에 접속해 모델을 받는다');
  assert.deepEqual(both.map(c => c.kind).sort(), ['network', 'ssh']);
  assert.equal(extractAccess('x'.repeat(10)).length, 0);
});

async function world(t) {
  const root = await realpath(await mkdtemp(path.join(os.tmpdir(), 'roundtable-propose-')));
  const folder = path.join(root, 'work'), data = path.join(root, 'data'), config = path.join(root, 'ssh-config');
  await mkdir(folder);
  await writeFile(config, CONFIG);
  const adapters = new CliAdapters(), calls = [];
  adapters.diagnose = async ({ provider }) => ({ provider, canTest: true, checks: [] });
  adapters.deliver = async (session, delivery, options) => {
    calls.push({ session, delivery, access: options?.access ?? null });
    const result = '```json\n{"fields":{},"questions":[],"complete":false}\n```';
    return { status: 'succeeded', nativeId: session.nativeId || '5b0c1a64-8d0d-4f2b-9f2e-00000000c0de', result };
  };
  const store = new Store(), engine = new Engine(store, { adapters });
  engine.dataDir = data;
  engine.sshConfigFile = config;
  t.after(async () => { await engine.shutdown(); store.close(); });
  const settle = async id => {
    while (engine.intakeJobs?.get(id)) await engine.intakeJobs.get(id);
  };
  const items = (services = {}) => engine.decisions(services).items.filter(i => i.kind === 'access');
  const file = project => path.join(data, 'projects', project.id, 'access-grants.json');
  return { root, folder, data, engine, store, calls, settle, items, file };
}
const lead = { provider: 'claude', model: 'opus' };
const REQ = '맥에서 ssh lab-box 로 붙어 그 기기의 GPU로 학습하자. 인터넷에 접속해서 모델을 받는다.';

test('an intake with ssh and network words proposes them, shows one decision item each (public too), and nothing has effect before approval', async t => {
  const w = await world(t);
  const project = await w.engine.startIntake({ requirement: REQ, folder: w.folder, lead });
  await w.settle(project.id);
  const data = JSON.parse(await readFile(w.file(project), 'utf8'));
  assert.deepEqual(data.grants.map(g => [g.kind, g.value, g.status, g.source]).sort(),
    [['network', 'all', 'proposed', 'intake'], ['ssh', 'lab-box', 'proposed', 'intake']]);
  assert.equal(accessOf(data), null, 'a proposal has no effect');
  assert.deepEqual(w.store.get('projects', project.id).access, { file: 'access-grants.json', granted: 0, proposed: 2, total: 2 });
  for (const services of [{}, { actor: PUBLIC_ACTOR }]) {
    const found = w.items(services);
    assert.equal(found.length, 2);
    // 사용자 결정: 공개 주소(폰)에서도 허용까지 할 수 있다(로그인한 본인 전용 화면).
    assert.equal(found.every(i => i.here && i.options.map(o => o.id).join() === 'grant,deny'), true);
    assert.equal(found.every(i => /허용할지 묻습니다\.$/.test(i.summary)), true, 'a one-line summary to read aloud');
    const text = found.map(i => i.detail).join('\n');
    assert.match(text, /lab-box로 ssh해 명령을 실행할 수 있게 됩니다/);
    assert.match(text, /이 기기의 모든 네트워크 접속을 허용합니다\. ssh 대상만 제한할 수 없습니다/);
    assert.match(text, /리뷰와 읽기 전용 에이전트에는 적용되지 않습니다/);
  }
  assert.equal(JSON.stringify(w.store.events(0, 5000)).includes('lab-box'), false, 'no event carries the value');
});

test('approving and refusing: a decision is final, recorded with who made it, and a refusal is never proposed again', async t => {
  const w = await world(t);
  const project = await w.engine.startIntake({ requirement: REQ, folder: w.folder, lead });
  await w.settle(project.id);
  const [ssh, net] = [w.items().find(i => /ssh/.test(i.title)), w.items().find(i => /네트워크/.test(i.title))];
  const granted = await w.engine.answerDecision({ id: ssh.id, option: 'grant' }, { actor: PUBLIC_ACTOR });
  assert.deepEqual(granted.result, { grantId: ssh.grantId, status: 'granted' });
  await w.engine.answerDecision({ id: net.id, option: 'deny' });
  const file = JSON.parse(await readFile(w.file(project), 'utf8'));
  const [a, b] = [file.grants.find(g => g.id === ssh.grantId), file.grants.find(g => g.id === net.grantId)];
  assert.deepEqual([a.status, a.decidedBy, typeof a.decidedAt], ['granted', 'public', 'number'], 'granting from the phone is allowed and recorded as public');
  assert.deepEqual([b.status, b.decidedBy], ['denied', 'local']);
  assert.deepEqual(accessOf(file).ssh, ['lab-box'], 'only the approved one counts');
  assert.equal(accessOf(file).network, false);
  assert.equal(w.items().length, 0, 'nothing is left to decide');
  await assert.rejects(w.engine.answerDecision({ id: ssh.id, option: 'deny' }), error => error.status === 409);
  await assert.rejects(w.engine.decideAccess(project.id, ssh.grantId, 'deny'), error => error.status === 409, 'the file itself refuses a second decision');
  await assert.rejects(w.engine.decideAccess(project.id, 'no-such-grant', 'grant'), error => error.status === 409);
  assert.equal(JSON.parse(await readFile(w.file(project), 'utf8')).grants.find(g => g.id === ssh.grantId).status, 'granted', 'still granted');
  const leadId = w.store.get('projects', project.id).intake.lead.sessionId;
  const run = await w.engine.createRun({ sessionId: leadId, projectId: project.id,
    goal: 'ssh lab-box 에서 인터넷에 접속해 받는다', criteria: [{ label: 'm', type: 'manual' }], decisionFlow: false });
  assert.ok(run);
  const again = JSON.parse(await readFile(w.file(project), 'utf8'));
  assert.equal(again.grants.length, 2, 'the same host and the refused network are not proposed again');
  assert.equal(again.grants.find(g => g.kind === 'network').status, 'denied');
  assert.equal(w.store.get('projects', project.id).access.granted, 1);
});

test('a goal text proposes what it mentions for its own project; answers at the same moment both persist', async t => {
  const w = await world(t);
  const project = w.engine.createProject({ name: 'Plain' });
  const session = await w.engine.createSession({ provider: 'claude', cwd: w.folder, mode: 'workspace-write', role: 'actor', name: 'a' });
  const manual = [{ label: 'm', type: 'manual' }];
  await w.engine.createRun({ sessionId: session.id, projectId: project.id, goal: 'ssh gpu-box 에서 학습', criteria: manual, decisionFlow: false });
  const file = JSON.parse(await readFile(w.file(project), 'utf8'));
  assert.deepEqual(file.grants.map(g => [g.kind, g.value, g.source]), [['ssh', 'gpu-box', 'goal-user']]);
  const other = w.engine.createProject({ name: 'Other' });
  const second = await w.engine.createSession({ provider: 'claude', cwd: w.folder, mode: 'workspace-write', role: 'actor', name: 'a2' });
  await w.engine.createRun({ sessionId: second.id, projectId: other.id, goal: '로컬 파일만 고친다', criteria: [{ label: 'm', type: 'manual' }], decisionFlow: false });
  await assert.rejects(readFile(w.file(other)), /ENOENT/, 'a goal that mentions nothing writes no file');
  await w.engine.proposeAccess(project.id, 'ssh lab-box 와 ssh other-box', 'goal-user');
  const [x, y] = w.items().filter(i => i.projectId === project.id);
  assert.equal(w.items().length, 3);
  await Promise.all([w.engine.answerDecision({ id: x.id, option: 'grant' }), w.engine.answerDecision({ id: y.id, option: 'grant' })]);
  assert.equal((await w.engine.readAccessGrants(project.id)).grants.filter(g => g.status === 'granted').length, 2, 'neither answer overwrote the other');
});

test('a broken grants file never blocks making a project or a goal, and without a data folder nothing is proposed', async t => {
  const w = await world(t);
  const first = await w.engine.startIntake({ requirement: REQ, folder: w.folder, lead });
  await w.settle(first.id);
  await chmod(w.file(first), 0o644);
  const second = await w.engine.startIntake({ requirement: REQ, folder: w.folder, lead });
  assert.ok(second.id);
  const session = await w.engine.createSession({ provider: 'claude', cwd: w.folder, mode: 'workspace-write', role: 'actor', name: 'b' });
  await chmod(w.file(first), 0o644);
  const made = await w.engine.createRun({ sessionId: session.id, projectId: first.id, goal: 'ssh lab-box', decisionFlow: false,
    criteria: [{ label: 'm', type: 'manual' }] });
  assert.ok(made);
  assert.equal(w.engine.accessItems().filter(i => i.projectId === first.id).length, 0, 'an unreadable file shows nothing to decide');
  const bare = new Engine(new Store(), { adapters: w.engine.adapters });
  t.after(async () => { await bare.shutdown(); });
  assert.deepEqual(await bare.proposeAccess('x', 'ssh lab-box', 'goal'), []);
});

test('where the clue came from is kept: the user\'s own sentence, or a goal sentence the agent wrote (shown on the card as not typed by the user)', async t => {
  const w = await world(t);
  const project = w.engine.createProject({ name: 'Plain' });
  const one = await w.engine.createSession({ provider: 'claude', cwd: w.folder, mode: 'workspace-write', role: 'actor', name: 'a1' });
  const two = await w.engine.createSession({ provider: 'claude', cwd: w.folder, mode: 'workspace-write', role: 'actor', name: 'a2' });
  const manual = [{ label: 'm', type: 'manual' }];
  await w.engine.createRun({ sessionId: one.id, projectId: project.id, goal: 'ssh lab-box 에서 학습', criteria: manual, decisionFlow: false });
  await w.engine.createRun({ sessionId: two.id, projectId: project.id, goal: 'ssh gpu-box 에서 학습', criteria: manual, decisionFlow: false,
    accessSource: 'goal-model' });
  const file = (await w.engine.readAccessGrants(project.id)).grants;
  assert.deepEqual(file.map(g => [g.value, g.source]).sort(), [['gpu-box', 'goal-model'], ['lab-box', 'goal-user']]);
  const cards = Object.fromEntries(w.items().map(i => [i.title, i.detail]));
  const cardOf = host => Object.entries(cards).find(([title]) => title.includes(host))[1];
  const modelCard = cardOf('gpu-box'), userCard = cardOf('lab-box');
  assert.match(modelCard, /이 단서는 에이전트가 쓴 목표 문장에서 나왔습니다\(사용자가 적은 것이 아님\)/);
  assert.equal(/에이전트가 쓴/.test(userCard), false, 'the user\'s own sentence carries no such note');
  const three = await w.engine.createSession({ provider: 'claude', cwd: w.folder, mode: 'workspace-write', role: 'actor', name: 'a3' });
  await w.engine.createRun({ sessionId: three.id, projectId: project.id, goal: 'ssh other-box', criteria: manual, decisionFlow: false,
    accessSource: 'goal-user; drop' });
  const other = (await w.engine.readAccessGrants(project.id)).grants.find(g => g.value === 'other-box');
  assert.equal(other.source, 'goal-user', 'only the model label is taken from a request');
});

test('host names keep their case, and a refusal also covers the same host written in another case', async t => {
  const w = await world(t);
  const project = w.engine.createProject({ name: 'Case' });
  await w.engine.proposeAccess(project.id, 'ssh Lab-Box 에서', 'goal-user');
  const [item] = w.items();
  await w.engine.answerDecision({ id: item.id, option: 'deny' });
  await w.engine.proposeAccess(project.id, 'ssh LAB-BOX 에서 다시', 'goal-user');
  const grants = (await w.engine.readAccessGrants(project.id)).grants;
  assert.deepEqual(grants.map(g => [g.value, g.status]), [['Lab-Box', 'denied']], 'stored as typed, not proposed again in another case');
});
