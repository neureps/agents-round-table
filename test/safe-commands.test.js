import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, realpath } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { Store } from '../src/core/store.js';
import { Engine } from '../src/engine.js';
import { invocation } from '../src/agents/providers/cli.js';
import { EXTRA_BUILD_TOOLS, EXTRA_READ_TOOLS, SAFE_ITEMS, extraPrefix, extraWarn, parseSafe, safeRules, safeView } from '../src/goals/safe-commands.js';
import { parseGrants } from '../src/goals/access-grants.js';
import { PUBLIC_ACTOR } from '../src/core/actor.js';

// WO-12d: 안전 명령 자동 허용. 규칙 구성은 모델을 부르지 않고 인자까지만 검사한다(접두 `:*` 문법의 실제 동작 실측은 사용자 승인 뒤).
const claude = { provider: 'claude', mode: 'workspace-write', requestedId: '11111111-1111-4111-8111-111111111111', model: null, effort: null };
const settingsOf = args => JSON.parse(args[args.indexOf('--settings') + 1]).permissions;

test('the default set allows reads, git reads, version and check commands, and folder-local mkdir/touch, with prefix rules', () => {
  const { allow } = safeRules();
  for (const rule of ['Bash(ls:*)', 'Bash(cat:*)', 'Bash(grep:*)', 'Bash(pwd)', 'Bash(env)', 'Bash(date)', 'Bash(git status:*)', 'Bash(git rev-parse:*)',
    'Bash(git ls-files:*)', 'Bash(node --version)', 'Bash(npm --version)', 'Bash(python3 --version)', 'Bash(mkdir:*)', 'Bash(touch:*)'])
    assert.ok(allow.includes(rule), rule);
  // 폴더의 스크립트·설정이 실행 내용을 정하는 명령은 기본 꺼짐이다(켜면 규칙이 들어간다).
  const scripts = ['Bash(npm test:*)', 'Bash(npm run lint:*)', 'Bash(npm run test:*)', 'Bash(npm run check:*)', 'Bash(pytest -q:*)', 'Bash(git log:*)',
    'Bash(git diff:*)', 'Bash(git show:*)'];
  for (const rule of scripts) assert.equal(allow.includes(rule), false, `${rule} is off by default`);
  const all = safeRules(parseSafe({ on: ['npm-test', 'npm-run-lint', 'npm-run-test', 'npm-run-check', 'pytest', 'git-log', 'git-diff', 'git-show'] })).allow;
  for (const rule of scripts) assert.ok(all.includes(rule), `${rule} when turned on`);
  assert.equal(allow.includes('Bash(env:*)'), false, 'env only without arguments');
  assert.equal(allow.includes('Bash(find:*)') || allow.includes('Bash(rg:*)'), false, 'find and rg stay off until the deny syntax is measured');
  assert.equal(allow.includes('Bash(git branch:*)'), false, 'git branch is limited to listing forms');
  assert.ok(allow.includes('Bash(git branch -a)') && allow.includes('Bash(git branch --show-current)'));
  assert.equal(new Set(allow).size, allow.length);
});

test('nothing dangerous is in the set: no delete, privilege, network, remote, mode, move, push, reset, clean, install, container or kill rule', () => {
  const text = safeRules().allow.join('\n');
  const words = ['rm', 'sudo', 'curl', 'wget', 'ssh', 'chmod', 'mv', 'git push', 'git reset', 'git clean', 'install', 'docker', 'kill', 'bash', 'sh:', 'eval'];
  for (const word of words)
    assert.equal(new RegExp(`Bash\\(${word}`).test(text), false, word);
  assert.equal(/-g|--global|\bpip\b/.test(text), false);
});

test('arguments that make a safe command unsafe are denied: find -exec/-delete, rg --pre, git --output, and mkdir/touch outside the folder', () => {
  const { deny } = safeRules();
  const opted = safeRules(parseSafe({ on: ['find', 'rg'] }));
  assert.ok(opted.allow.includes('Bash(find:*)') && opted.allow.includes('Bash(rg:*)'), 'turned on by hand');
  for (const rule of ['Bash(find *-exec*)', 'Bash(find *-delete*)', 'Bash(find *-ok*)', 'Bash(find *-fprint*)', 'Bash(rg *--pre*)'])
    assert.ok(opted.deny.includes(rule), rule);
  assert.equal(safeRules().deny.some(rule => /find|rg /.test(rule)), false, 'no deny rule for what is not allowed');
  for (const rule of ['Bash(git *--output*)',
    'Bash(mkdir /*)', 'Bash(mkdir * /*)', 'Bash(mkdir *..*)', 'Bash(mkdir *~*)', 'Bash(touch /*)', 'Bash(touch *..*)', 'Bash(touch *~*)'])
    assert.ok(deny.includes(rule), rule);
  assert.equal(opted.deny.length > safeRules().deny.length, true);
});

test('the arguments carry the set for write sessions together with ssh rules, never for read-only sessions, and are unchanged when nothing is given', () => {
  const rules = safeRules();
  const args = invocation(claude, { ssh: ['lab-box'], network: false, ids: ['g1'], safe: rules }).args;
  const permissions = settingsOf(args);
  assert.deepEqual(permissions.allow.slice(0, 1), ['Bash(ssh -- lab-box *)']);
  assert.deepEqual(permissions.allow.slice(1), rules.allow);
  assert.deepEqual(permissions.deny, rules.deny);
  assert.equal(args.filter(a => a === '--settings').length, 1, 'one settings value');
  assert.deepEqual(settingsOf(invocation(claude, { ssh: [], network: false, ids: [], safe: rules }).args).allow, rules.allow);
  assert.equal(invocation({ ...claude, mode: 'read-only' }, { ssh: ['lab-box'], safe: rules }).args.includes('--settings'), false);
  assert.equal(invocation(claude, null).args.includes('--settings'), false);
  assert.equal(invocation(claude, { ssh: [], network: false, ids: [], safe: null }).args.includes('--settings'), false, 'turned off: nothing is added');
});

test('extra prefixes use an allow list: read tools and build tools (sub-command, warning) only; paths, shells, interpreters, wrappers refused', () => {
  assert.equal(extraPrefix('  cargo   test '), 'cargo test');
  assert.equal(extraPrefix('make lint'), 'make lint');
  assert.equal(extraPrefix('grep -rn TODO src'), 'grep -rn TODO src');
  assert.equal(extraWarn('make lint'), '스크립트 실행: 폴더의 빌드 파일이 실행 내용을 정합니다');
  assert.equal(extraWarn('grep x'), null);
  const bad = ['', 'rm -rf', 'sudo ls', 'curl x', 'ssh host', 'git push', 'git status', 'node x.js', 'python3 a.py', 'bash run.sh', 'npm', 'npm test',
    'make', 'cargo',
    'ls; rm', 'ls | sh', 'echo $HOME', 'cat *', 'cat ~/x', 'ls ..', 'a'.repeat(90), 'env FOO=1 ls', 'pip install x', 'npx x', 'ls "x"', null, 5,
    'timeout 5 ls', 'nice ls', 'xargs ls', 'nohup ls', 'vim x', 'vi x', 'less x', 'more x', 'man ls', 'sort -o x y', 'tee x', 'sed -i x y', 'awk 1 x',
    '/bin/ls', './ls', 'bin/ls', 'cat /etc/passwd', 'ls /tmp', 'LS', 'find . -name x', 'rg x', 'tree', 'uniq a b'];
  for (const value of bad) assert.throws(() => extraPrefix(value), /.+/, String(value));
  for (const tool of EXTRA_READ_TOOLS) assert.equal(extraPrefix(`${tool} x`), `${tool} x`, tool);
  for (const tool of EXTRA_BUILD_TOOLS) assert.throws(() => extraPrefix(tool), /하위 명령/, tool);
  for (const wrapper of ['timeout', 'nice', 'env', 'xargs', 'nohup', 'time', 'watch', 'sudo', 'script', 'stdbuf', 'command', 'exec', 'builtin'])
    assert.equal(EXTRA_READ_TOOLS.includes(wrapper) || EXTRA_BUILD_TOOLS.includes(wrapper), false, wrapper);
  const many = Array.from({ length: 21 }, (_, i) => ({ id: `e${i}`, value: `make t${i}` }));
  assert.throws(() => parseSafe({ extra: many }), /20개/);
  assert.deepEqual(safeRules(parseSafe({ extra: [{ id: 'e1', value: 'make lint' }] })).allow.at(-1), 'Bash(make lint:*)');
});

test('reads are denied for the data folder, hidden home entries, /etc and the ~ / $ / .. spellings that reach them, for the read tools that are on', () => {
  const context = { dataDir: '/srv/rt-data', home: '/home/me' }, rules = safeRules(parseSafe(null), context);
  for (const tool of ['cat', 'grep', 'head', 'ls', 'wc', 'tail', 'stat', 'which', 'echo', 'file']) {
    for (const piece of ['*~*', '*$*', '*..*', '*/etc*', '*/srv/rt-data*', '*/home/me/.*']) assert.ok(rules.deny.includes(`Bash(${tool}${piece})`),
      `${tool}${piece}`);
  }
  // 우회 표기: 맨 ~, ~user, '~', 홈 재귀, ${HOME}, 탭 구분, 상위 경로 — 모두 위 패턴 중 하나에 걸린다(공백 없는 패턴이라 탭에도 맞는다).
  const glob = pattern => new RegExp(`^${pattern.replace(/[.+^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*')}$`);
  const denied = command => rules.deny.some(rule => glob(rule.slice(5, -1)).test(command));
  for (const bypass of ['cat ~', 'cat ~root/.ssh/id_rsa', "cat '~'/.ssh/id_rsa", 'grep -r key ~', 'cat ${HOME}/.ssh/id_rsa', 'cat $HOME/.ssh/id_rsa',
    'cat\t~/.ssh/id_rsa',
    'cat ../../me/.ssh/id_rsa', 'ls /etc', 'cat /etc/passwd', 'cat /srv/rt-data/auth/x', 'head -n1 /home/me/.aws/credentials',
    'tail /home/me/.config/x', 'ls ..'])
    assert.ok(denied(bypass), bypass);
  for (const fine of ['cat README.md', 'ls src', 'grep -rn TODO src', 'head -n 5 docs/a.md', 'wc -l package.json']) assert.equal(denied(fine), false, fine);
  assert.equal(rules.deny.some(rule => rule.startsWith('Bash(pwd') || rule.startsWith('Bash(date') || rule.startsWith('Bash(env')), false);
  const noCat = safeRules(parseSafe({ off: ['cat'] }), context);
  assert.equal(noCat.deny.some(rule => rule.startsWith('Bash(cat')), false, 'no deny for a tool that is not allowed');
  const plain = safeRules(parseSafe(null), {});
  assert.equal(plain.deny.some(rule => rule.includes('rt-data')), false);
  assert.ok(plain.deny.includes('Bash(cat*/etc*)'), '/etc is always denied');
  const extra = safeRules(parseSafe({ extra: [{ id: 'e1', value: 'diff a b' }] }), context);
  assert.ok(extra.deny.includes('Bash(diff*~*)') && extra.deny.includes('Bash(diff*/etc*)'), 'an added read tool gets the same deny');
});

test('the saved field: absent means on with every item, unknown ids are dropped, off items leave the set, a turned-off project has no rules', () => {
  assert.deepEqual(parseSafe(undefined), { enabled: true, off: [], on: [], extra: [] });
  assert.deepEqual(parseSafe({ on: ['find', 'cat', 'nope'] }).on, ['find'], 'only opt-in items can be listed as on');
  assert.deepEqual(parseSafe({ enabled: true, off: ['cat', 'nope', 'cat'] }).off, ['cat']);
  assert.equal(safeRules(parseSafe({ off: ['cat'] })).allow.includes('Bash(cat:*)'), false);
  assert.equal(safeRules(parseSafe({ enabled: false })), null);
  assert.equal(safeRules(parseSafe({ off: SAFE_ITEMS.map(i => i.id) })), null);
  assert.throws(() => parseSafe([]));
  assert.throws(() => parseSafe({ enabled: 'yes' }));
  const view = safeView(parseSafe({ off: ['mkdir'] }));
  assert.equal(view.groups.flatMap(g => g.items).find(i => i.id === 'mkdir').on, false);
  assert.equal(view.groups.flatMap(g => g.items).length, SAFE_ITEMS.length);
  assert.deepEqual(parseGrants({ version: 1, grants: [], safe: { off: ['ls'] } }).safe.off, ['ls']);
  assert.equal('safe' in parseGrants({ version: 1, grants: [] }), false, 'old files stay as they are');
});

async function world(t) {
  const root = await realpath(await mkdtemp(path.join(os.tmpdir(), 'roundtable-safe-')));
  const dataDir = path.join(root, 'data');
  await mkdir(dataDir, { recursive: true, mode: 0o700 });
  const store = new Store(), engine = new Engine(store, {});
  engine.dataDir = dataDir;
  t.after(async () => { await engine.shutdown(); store.close(); });
  return { engine, project: engine.createProject({ name: 'Album' }) };
}

test('settings per project: switch, item, add and remove persist beside the grants, records name no values, and the rules follow', async t => {
  const { engine, project } = await world(t), id = project.id, run = { projectId: id, askApprovals: true };
  assert.equal((await engine.safeCommands(id)).enabled, true);
  const context = { dataDir: engine.dataDir, home: os.homedir() };
  assert.deepEqual(await engine.safeFor(run), safeRules(undefined, context), 'no file: the default set');
  assert.equal(await engine.safeFor({ projectId: id, askApprovals: false }), null, 'a goal that does not ask for approvals keeps denying everything');
  assert.equal(await engine.safeFor({ askApprovals: true }), null, 'a goal without a project gets none');
  assert.equal(await engine.safeFor({ projectId: id }), null);
  assert.equal(await engine.safeFor(run, { readOnly: true }), null, 'read-only deliveries get none');
  await engine.setSafeCommands(id, { item: { id: 'cat', on: false } });
  assert.equal((await engine.safeFor(run)).allow.includes('Bash(cat:*)'), false);
  await engine.setSafeCommands(id, { item: { id: 'cat', on: true } });
  const items = view => view.groups.flatMap(g => g.items);
  assert.deepEqual(items(await engine.safeCommands(id)).filter(i => i.note).map(i => [i.id, i.on, i.note]),
    [['rg', false, '실측 뒤 켜짐'], ['find', false, '실측 뒤 켜짐'], ['git-log', false, '저장소 설정(pager·external diff·textconv)이 실행 내용을 정합니다'],
      ['git-diff', false, '저장소 설정(pager·external diff·textconv)이 실행 내용을 정합니다'],
      ['git-show', false, '저장소 설정(pager·external diff·textconv)이 실행 내용을 정합니다'],
      ['npm-test', false, '폴더의 스크립트·설정이 실행 내용을 정합니다'], ['npm-run-lint', false, '폴더의 스크립트·설정이 실행 내용을 정합니다'],
      ['npm-run-test', false, '폴더의 스크립트·설정이 실행 내용을 정합니다'], ['npm-run-check', false, '폴더의 스크립트·설정이 실행 내용을 정합니다'],
      ['pytest', false, '폴더의 스크립트·설정이 실행 내용을 정합니다']]);
  assert.equal((await engine.safeFor(run)).allow.includes('Bash(find:*)'), false);
  await engine.setSafeCommands(id, { item: { id: 'find', on: true } });
  assert.ok((await engine.safeFor(run)).deny.includes('Bash(find *-exec*)'));
  assert.ok((await engine.safeFor(run)).allow.includes('Bash(find:*)'), 'turned on by hand');
  await engine.setSafeCommands(id, { item: { id: 'find', on: false } });
  assert.equal((await engine.safeFor(run)).allow.includes('Bash(find:*)'), false);
  const added = await engine.setSafeCommands(id, { add: 'make lint' }, { actor: PUBLIC_ACTOR });
  assert.equal(added.extra[0].value, 'make lint');
  assert.equal(added.extra[0].addedBy, 'public');
  await assert.rejects(engine.setSafeCommands(id, { add: 'make lint' }), error => error.status === 409);
  await assert.rejects(engine.setSafeCommands(id, { add: 'rm -rf' }), /추가할 수 없습니다/);
  await assert.rejects(engine.setSafeCommands(id, { item: { id: 'zzz', on: false } }));
  await assert.rejects(engine.setSafeCommands(id, {}));
  assert.ok((await engine.safeFor(run)).allow.includes('Bash(make lint:*)'));
  await engine.setSafeCommands(id, { remove: added.extra[0].id });
  await assert.rejects(engine.setSafeCommands(id, { remove: added.extra[0].id }), error => error.status === 409);
  await engine.setSafeCommands(id, { enabled: false });
  assert.equal(await engine.safeFor(run), null);
  assert.equal((await engine.safeCommands(id)).enabled, false);
  const events = JSON.stringify(engine.store.events(0, 1000));
  assert.equal(events.includes('make lint'), false, 'event records carry no command text');
  // 허용 제안·철회가 같은 파일을 다시 써도 설정이 사라지지 않는다.
  await engine.addAccessGrant(id, { kind: 'ssh', value: 'lab-box' });
  assert.equal((await engine.safeCommands(id)).enabled, false);
  await engine.proposeAccess(id, 'ssh lab-box 에서 돌려', 'intake');
  assert.equal((await engine.safeCommands(id)).enabled, false);
});

test('a Claude delivery records what ran: Bash commands cut to 80 characters with secrets masked, other tools skipped, capped at 60', async () => {
  const { CliAdapters } = await import('../src/agents/adapters.js');
  const { id } = await import('../src/core/util.js');
  const native = id(), tool = (name, input) => ({ type: 'assistant', message: { content: [{ type: 'tool_use', name, input }] } });
  const long = `ls ${'a'.repeat(200)}`, many = Array.from({ length: 70 }, (_, i) => tool('Bash', { command: `echo ${i}` }));
  const events = [{ type: 'system', session_id: native }, tool('Bash', { command: 'git status\nsecond line' }), tool('Bash', { command: long }),
    tool('Bash', { command: 'curl -H "Authorization: Bearer sk-ant-api03-abcdefghijklmnopqrstuvwxyz0123456789" x' }), tool('Read', { file_path: '/x' }),
    { type: 'assistant', message: { content: 'text only' } }, ...many, { type: 'result', session_id: native, result: 'done', is_error: false }];
  const runner = async (cmd, args, opts) => {
    for (const event of events) opts.onLine(JSON.stringify(event));
    return { code: 0, spawned: true, stdout: '', stderr: '' };
  };
  const adapter = new CliAdapters({ authenticate: async () => ({ env: {}, source: 'test' }), runner });
  const result = await adapter.deliver({ provider: 'claude', requestedId: native, mode: 'workspace-write', cwd: '/tmp' }, { body: 'x' });
  assert.equal(result.status, 'succeeded');
  assert.equal(result.commandLog.length, 60);
  assert.equal(result.commandLog[0], 'git status');
  assert.equal(result.commandLog[1].length, 80);
  assert.equal(result.commandLog.some(line => line.includes('sk-ant-api03')), false, 'secrets are masked');
  assert.equal(result.commandLog.some(line => line.includes('/x')), false);
});
