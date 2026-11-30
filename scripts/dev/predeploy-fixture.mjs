// 배포 전 실제 호출 점검의 준비물(모델 호출 없음): 운영과 분리된 임시 폴더에 가짜 작업 폴더·읽기 폴더·데이터 폴더와
// 접수 확정 상태의 가짜 프로젝트(열린 결정 2건)를 만든다. 사용: node scripts/dev/predeploy-fixture.mjs <빈 임시 폴더>
// 서버는 따로 띄운다: ROUNDTABLE_DATA_DIR=<폴더>/data ROUNDTABLE_PORT=4421 ROUNDTABLE_RESOURCE_PORT=4422 ROUNDTABLE_JOIN_PORT=4423 ROUNDTABLE_OBSERVATION_PORT=4424 ROUNDTABLE_NO_TUNNEL=1 node src/cli.js serve --no-open
import { mkdir, writeFile, readdir } from 'node:fs/promises';
import { randomBytes } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import path from 'node:path';
import { Store } from '../../src/core/store.js';
import { Engine } from '../../src/engine.js';
import { CliAdapters } from '../../src/agents/adapters.js';
import { id } from '../../src/core/util.js';

const root = path.resolve(process.argv[2] || '');
if (!process.argv[2]) { console.error('사용: node scripts/dev/predeploy-fixture.mjs <빈 임시 폴더>'); process.exit(2); }
if (/AgentRoundtable|Application Support/.test(root)) { console.error('운영 데이터 폴더 근처는 쓰지 않습니다.'); process.exit(2); }
const existing = await readdir(root).catch(() => null);
if (existing && existing.length) { console.error('빈 폴더가 아닙니다: 다른 폴더를 쓰세요.'); process.exit(2); }
const work = path.join(root, 'work'), reference = path.join(root, 'reference'), data = path.join(root, 'data');
const marker = `PREDEPLOY-MARKER-${randomBytes(6).toString('hex')}`;
for (const dir of [work, path.join(work, 'src'), path.join(reference, 'notes'), data]) await mkdir(dir, { recursive: true });
await writeFile(path.join(work, 'README.md'), '# 점검용 가짜 앱\n검색 화면을 만든다(가짜 데이터).\n');
await writeFile(path.join(work, 'src', 'app.txt'), 'hello\n');
await writeFile(path.join(reference, 'notes', 'marker.txt'), `${marker}\n`);
// Codex는 git 저장소가 아닌 폴더(관리 폴더 제외)에서 시작하지 않는다(「Not inside a trusted directory」): 작업 폴더를 저장소로 만든다.
const git = (...args) => execFileSync('git', ['-C', work, '-c', 'user.email=check@example.com', '-c', 'user.name=check', ...args], { stdio: 'ignore' });
git('init', '-q');git('add', '-A');git('commit', '-q', '-m', 'init');

const store = new Store(path.join(data, 'roundtable.sqlite')), engine = new Engine(store, { adapters: new CliAdapters() });
engine.dataDir = data;
const project = engine.createProject({ name: '점검 가짜 앱' });
project.intake = { status: 'confirmed', revision: 1, planApprovalRequired: true, folder: work, spec: { outcome: '검색 화면을 만든다(가짜 데이터)' }, sources: {}, questions: [],
  firstGoals: [{ title: '가짜 첫 목표', description: '점검용' }, { title: '가짜 둘째 목표', description: '점검용' }], goalChoices: [{ id: id(), index: 0, status: 'proposed' }, { id: id(), index: 1, status: 'proposed' }] };
store.put('projects', project);
await engine.shutdown();store.close();
const plan = {
  root, work, reference, data, projectId: project.id, marker,
  server: `ROUNDTABLE_DATA_DIR=${data} ROUNDTABLE_PORT=4421 ROUNDTABLE_RESOURCE_PORT=4422 ROUNDTABLE_JOIN_PORT=4423 ROUNDTABLE_OBSERVATION_PORT=4424 ROUNDTABLE_NO_TUNNEL=1 node src/cli.js serve --no-open`,
  next: ['서버를 띄운 뒤 총괄(Claude, claude-haiku-5-5, 읽기 전용)을 등록하고 프로젝트 역할·자율 정책의 읽기 폴더에 reference 경로를 넣는다', '점검 항목 1~7은 docs/design/PREDEPLOY-PLAN.md']
};
await writeFile(path.join(root, 'fixture.json'), JSON.stringify(plan, null, 2) + '\n');
console.log(JSON.stringify(plan, null, 2));
