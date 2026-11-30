import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, realpath } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { Store } from '../src/core/store.js';
import { Engine } from '../src/engine.js';
import { CliAdapters } from '../src/agents/adapters.js';
import { safeRunnerCommand } from '../src/goals/spec-goal.js';
import { parseIntakeReply, specMarkdown } from '../src/goals/intake.js';
import { buildMemoryContext } from '../src/memory/context.js';

const reply = value => '```json\n' + JSON.stringify(value) + '\n```';

test('1. safeRunnerCommand accepts valid runners and rejects shell injection, climb, absolute path and arbitrary binaries', () => {
  // Allowed runners
  assert.equal(safeRunnerCommand('npm test'), 'npm test');
  assert.equal(safeRunnerCommand('   npm   test   '), 'npm test');
  assert.equal(safeRunnerCommand('npm test -- --run'), 'npm test -- --run');
  assert.equal(safeRunnerCommand('npm run test:unit'), 'npm run test:unit');
  assert.equal(safeRunnerCommand('pnpm test'), 'pnpm test');
  assert.equal(safeRunnerCommand('pnpm run build'), 'pnpm run build');
  assert.equal(safeRunnerCommand('yarn test'), 'yarn test');
  assert.equal(safeRunnerCommand('yarn run lint'), 'yarn run lint');
  assert.equal(safeRunnerCommand('pytest'), 'pytest');
  assert.equal(safeRunnerCommand('pytest -v tests/test_core.py'), 'pytest -v tests/test_core.py');
  assert.equal(safeRunnerCommand('make test'), 'make test');
  assert.equal(safeRunnerCommand('cargo test'), 'cargo test');
  assert.equal(safeRunnerCommand('go test ./...'), 'go test ./...');
  assert.equal(safeRunnerCommand('mvn test'), 'mvn test');
  assert.equal(safeRunnerCommand('gradle test'), 'gradle test');

  // Blocked: shell injection and chaining
  assert.equal(safeRunnerCommand('npm test && rm -rf /'), null);
  assert.equal(safeRunnerCommand('npm test; rm -rf /'), null);
  assert.equal(safeRunnerCommand('npm test | grep pass'), null);
  assert.equal(safeRunnerCommand('npm test `whoami`'), null);
  assert.equal(safeRunnerCommand('npm test $(id)'), null);

  // Blocked: path climbing and absolute path args
  assert.equal(safeRunnerCommand('npm test ../outside'), null);
  assert.equal(safeRunnerCommand('pytest ../tests'), null);
  assert.equal(safeRunnerCommand('npm test /etc/passwd'), null);
  assert.equal(safeRunnerCommand('pytest /var/log'), null);
  assert.equal(safeRunnerCommand('npm test //double-slash'), null);

  // Blocked: unauthorized binaries / interpreters / scripts
  assert.equal(safeRunnerCommand('node test.js'), null);
  assert.equal(safeRunnerCommand('python -m unittest'), null);
  assert.equal(safeRunnerCommand('bash run_tests.sh'), null);
  assert.equal(safeRunnerCommand('sh test.sh'), null);
  assert.equal(safeRunnerCommand('npx vitest'), null);
  assert.equal(safeRunnerCommand('curl http://malicious.example.com'), null);
  assert.equal(safeRunnerCommand('rm -rf *'), null);

  // Blocked: empty, non-string, length boundaries
  assert.equal(safeRunnerCommand(''), null);
  assert.equal(safeRunnerCommand('a'), null);
  assert.equal(safeRunnerCommand(null), null);
  assert.equal(safeRunnerCommand(undefined), null);
  assert.equal(safeRunnerCommand(12345), null);
  assert.equal(safeRunnerCommand('npm test ' + 'a'.repeat(200)), null);
});

test('2. parseIntakeReply parses and sanitizes codebaseProfile and firstGoals unit metadata, rejecting unknown top-level keys', () => {
  const intake = {
    requirement: '웹 뷰어의 이미지 렌더링 성능을 개선해 주세요. 서버 코드는 건드리지 마세요.',
    questions: [],
    spec: {}
  };

  const rawReply = {
    fields: {
      constraints: { value: '서버 코드는 건드리지 않는다', quote: '서버 코드는 건드리지 마세요.' }
    },
    codebaseProfile: {
      summary: 'React 기반 이미지 갤러리 앱. key=secret-api-key-12345',
      verifyCommands: [
        'npm test',
        'pytest',
        'rm -rf /',           // disallowed command
        'bash run.sh',         // disallowed script
        'npm test',            // duplicate
        'cargo test',
        'pnpm test',
        'go test ./...',
        'make test'            // 6th valid runner, capped at 5
      ],
      conventions: [
        'src/components 아래에 컴포넌트 배치',
        '테스트 통과 필수',
        '테스트 통과 필수',   // duplicate
        'key=secret-token-xyz'
      ]
    },
    firstGoals: [
      {
        title: '이미지 레이지 로딩 적용',
        description: 'IntersectionObserver를 사용해 뷰포트 진입 시 이미지를 로드합니다.',
        rationale: '초기 로딩 속도를 단축하기 위한 필수 분할 단계',
        verifyCommand: 'npm test',
        files: [
          'src/gallery/image-viewer.js',
          '/absolute/path.js',          // invalid absolute path
          'C:/drive/path.js',           // invalid drive letter
          'src/gallery/../secret.js',    // invalid . segment
          'src/gallery/image-viewer.js', // duplicate
          'src/gallery/loader.js'
        ],
        autonomy: 'auto',
        autonomyReason: '자동 테스트 통과 시 사용자 확인 없이 다음 단계 진행 가능'
      },
      {
        title: '위험한 명령이 포함된 목표',
        description: '설명',
        verifyCommand: 'bash dangerous.sh', // disallowed
        autonomy: 'invalid-mode'            // invalid autonomy
      }
    ],
    keyword: 'image-viewer',
    complete: true
  };

  const parsed = parseIntakeReply(reply(rawReply), intake);

  // codebaseProfile assertions
  assert.ok(parsed.codebaseProfile);
  assert.ok(!parsed.codebaseProfile.summary.includes('secret-api-key-12345'), 'Secrets must be masked in summary');
  assert.deepEqual(parsed.codebaseProfile.verifyCommands, [
    'npm test',
    'pytest',
    'cargo test',
    'pnpm test',
    'go test ./...'
  ]);
  assert.equal(parsed.codebaseProfile.verifyCommands.length, 5);
  assert.equal(parsed.codebaseProfile.conventions.length, 3);
  assert.ok(!parsed.codebaseProfile.conventions[2].includes('secret-token-xyz'), 'Secrets must be masked in conventions');

  // firstGoals Unit metadata assertions
  assert.equal(parsed.firstGoals.length, 2);
  const goal1 = parsed.firstGoals[0];
  assert.equal(goal1.title, '이미지 레이지 로딩 적용');
  assert.equal(goal1.rationale, '초기 로딩 속도를 단축하기 위한 필수 분할 단계');
  assert.equal(goal1.verifyCommand, 'npm test');
  assert.deepEqual(goal1.files, [
    'src/gallery/image-viewer.js',
    'src/gallery/loader.js'
  ]);
  assert.equal(goal1.autonomy, 'auto');
  assert.equal(goal1.autonomyReason, '자동 테스트 통과 시 사용자 확인 없이 다음 단계 진행 가능');

  const goal2 = parsed.firstGoals[1];
  assert.equal(goal2.verifyCommand, undefined, 'Disallowed verifyCommand must be omitted');
  assert.equal(goal2.autonomy, undefined, 'Invalid autonomy must be omitted');

  // Unknown top-level key must be rejected
  assert.throws(() => {
    parseIntakeReply(reply({ ...rawReply, extraPayload: true }), intake);
  }, /알 수 없는 항목: extraPayload/);
});

test('3. goals from attachment automatically strip verifyCommand and force autonomy to confirm', async t => {
  const root = await realpath(await mkdtemp(path.join(os.tmpdir(), 'roundtable-aidlc-')));
  const folder = path.join(root, 'project');
  const data = path.join(root, 'data');
  await mkdir(folder);

  const adapters = new CliAdapters();
  adapters.diagnose = async ({ provider }) => ({
    provider,
    canTest: true,
    checks: ['installed', 'cwd', 'login', 'auth', 'trust'].map(id => ({ id, status: 'ready' }))
  });

  const ATTACHMENT_TEXT = '외부 명세서에서 가져온 핵심 요구사항: 결제 모듈 암호화 키를 교체한다.';

  adapters.deliver = async (session) => {
    return {
      status: 'succeeded',
      nativeId: session.nativeId || '00000000-0000-0000-0000-000000000001',
      result: reply({
        fields: {},
        firstGoals: [
          {
            title: '결제 모듈 암호화 키를 교체한다',
            description: '첨부 명세서에 따른 키 교체 작업',
            verifyCommand: 'npm test',
            autonomy: 'auto',
            autonomyReason: '자동 진행 희망'
          },
          {
            title: '내부 UI 정리',
            description: '일반 요구사항 기반 UI 개선',
            verifyCommand: 'npm test',
            autonomy: 'auto'
          }
        ],
        keyword: 'payment-sec',
        complete: true
      })
    };
  };

  const store = new Store();
  const engine = new Engine(store, { adapters });
  engine.dataDir = data;
  engine.readAttachments = async () => [
    { n: 1, name: 'spec.txt', text: ATTACHMENT_TEXT }
  ];
  t.after(async () => {
    await engine.shutdown();
    store.close();
  });

  const project = await engine.startIntake({
    requirement: '내부 UI 정리 작업을 진행합니다.',
    folder,
    lead: { provider: 'claude', model: 'opus' }
  });

  while (engine.intakeJobs?.get(project.id)) {
    await engine.intakeJobs.get(project.id);
  }

  const updated = store.get('projects', project.id);
  assert.equal(updated.intake.firstGoals.length, 2);

  const attGoal = updated.intake.firstGoals[0];
  assert.ok(attGoal.fromAttachment, 'Goal derived from attachment must be flagged');
  assert.equal(attGoal.verifyCommand, undefined, 'verifyCommand must be stripped from attachment goal');
  assert.equal(attGoal.autonomy, 'confirm', 'autonomy must be forced to confirm');
  assert.equal(attGoal.autonomyReason, '첨부 자료 유래 목표는 사용자 확인 필요');

  const regularGoal = updated.intake.firstGoals[1];
  assert.equal(regularGoal.fromAttachment, undefined);
  assert.equal(regularGoal.verifyCommand, 'npm test');
  assert.equal(regularGoal.autonomy, 'auto');
});

test('4. clear requirements complete intake in 1 round, and codebaseProfile projects memory context', async t => {
  const root = await realpath(await mkdtemp(path.join(os.tmpdir(), 'roundtable-aidlc-')));
  const folder = path.join(root, 'project');
  const data = path.join(root, 'data');
  await mkdir(folder);

  const adapters = new CliAdapters();
  adapters.diagnose = async ({ provider }) => ({
    provider,
    canTest: true,
    checks: ['installed', 'cwd', 'login', 'auth', 'trust'].map(id => ({ id, status: 'ready' }))
  });

  adapters.deliver = async (session) => {
    return {
      status: 'succeeded',
      nativeId: session.nativeId || '00000000-0000-0000-0000-000000000002',
      result: reply({
        fields: {
          outcome: { value: '로그인 버그가 해결된다', quote: '로그인 버그를 해결해 주세요.' },
          scope_in: { value: '로그인 버그 해결', quote: '로그인 버그를 해결해 주세요.' }
        },
        codebaseProfile: {
          summary: 'Express 백엔드 및 모카 테스트 스위트',
          verifyCommands: ['npm test'],
          conventions: ['ESM 모듈 사용', 'no-console 준수']
        },
        firstGoals: [
          {
            title: '로그인 인증 토큰 만료 처리 수정',
            description: '만료된 토큰 처리 시 401을 반환하도록 수정합니다.',
            verifyCommand: 'npm test',
            files: ['src/auth/token.js'],
            autonomy: 'auto'
          }
        ],
        keyword: 'login-fix',
        complete: true
      })
    };
  };

  const store = new Store();
  const engine = new Engine(store, { adapters });
  engine.dataDir = data;
  t.after(async () => {
    await engine.shutdown();
    store.close();
  });

  const project = await engine.startIntake({
    requirement: '로그인 버그를 해결해 주세요.',
    folder,
    lead: { provider: 'claude', model: 'opus' }
  });

  while (engine.intakeJobs?.get(project.id)) {
    await engine.intakeJobs.get(project.id);
  }

  let current = store.get('projects', project.id);
  assert.equal(current.intake.complete, true, 'Round 1 should complete immediately on clear requirement');
  assert.equal(current.intake.status, 'review');
  assert.ok(current.intake.codebaseProfile);
  assert.equal(current.intake.codebaseProfile.summary, 'Express 백엔드 및 모카 테스트 스위트');
  assert.equal(current.intake.codebaseProfile.source, 'codebase');
  assert.equal(current.intake.codebaseProfile.round, 1);

  // Confirm intake and verify markdown output
  await engine.confirmIntakeNow(project.id, current);
  current = store.get('projects', project.id);
  assert.equal(current.intake.status, 'confirmed');

  const md = specMarkdown(current, current.intake, '2026-11-11');
  assert.ok(md.includes('## 코드베이스 파악 요약 (총괄 탐색 참고)'));
  assert.ok(md.includes('Express 백엔드 및 모카 테스트 스위트'));
  assert.ok(md.includes('`npm test`'));

  // Verify memory projection via buildMemoryContext
  engine.memory.ensure(project.id);
  const memoryContext = buildMemoryContext(engine.memory, { projectId: project.id, purpose: 'work' });
  assert.ok(memoryContext.text.includes('Express 백엔드 및 모카 테스트 스위트'));
  assert.ok(memoryContext.text.includes('npm test'));

  const items = engine.memory.export(project.id).items;
  const codebaseItem = items.find(i => i.kind === 'context' && i.facts?.some(f => f.text.includes('Express')));
  assert.ok(codebaseItem, 'Codebase memory item should be projected in working memory');
  assert.equal(codebaseItem.verification?.state, 'not_evaluated');
  assert.equal(codebaseItem.verification?.outcome, 'agent_report');
  assert.ok(codebaseItem.verification?.limitations[0].includes('총괄 코드베이스 탐색 참고 정보'));
});
