// 저장된 프로젝트의 목표마다 지금 코드로 요청 본문을 만들어 파일에 적는다(모델 호출 없음). 코드 전후의 지시문이 같은지 보는 도구다.
// 사용: node scripts/dev/prompt-render.mjs <DB 사본 파일> <프로젝트 id> <결과 파일(저장소 밖)>   두 코드에서 각각 만든 뒤 scripts/dev/prompt-render-diff.mjs로 비교한다.
// DB는 임시 폴더에 다시 복사해 열고 끝나면 지운다. 결과 파일에는 요청 본문이 들어가므로 저장소 밖에 두고 비교 뒤 지운다.
import { copyFileSync, mkdtempSync, mkdirSync, rmSync, writeFileSync, existsSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Store } from '../../src/core/store.js';
import { Engine } from '../../src/engine.js';
import { CliAdapters } from '../../src/agents/adapters.js';
import { buildChatContext } from '../../src/goals/chat/context.js';
import { intakePrompt, goalsPrompt } from '../../src/goals/intake/parse.js';
import { nextPrompt } from '../../src/goals/autopilot/common.js';
import { specDefaults } from '../../src/goals/spec-goal.js';
import { prepareHandoff } from '../../src/goals/lifecycle/handoff.js';

const [file, projectId, out] = process.argv.slice(2);
if (!file || !projectId || !out) { console.error('usage: prompt-render.mjs <database copy> <project id> <output file>'); process.exit(2); }
const dir = mkdtempSync(path.join(os.tmpdir(), 'rt-render-')), copy = path.join(dir, 'roundtable.sqlite');
for (const suffix of ['', '-wal', '-shm']) if (existsSync(file + suffix)) copyFileSync(file + suffix, copy + suffix);
const store = new Store(copy), adapters = new CliAdapters();
adapters.deliver = async () => { throw new Error('no model calls'); };
const engine = new Engine(store, { adapters, now: () => 1_800_000_000_000 });
mkdirSync(path.join(dir, 'data'));engine.dataDir = path.join(dir, 'data');
const rows = {};
try {
  if (!store.get('projects', projectId)) throw new Error('project not found');
  // 등록을 지운 에이전트의 목표도 만들 수 있게 사본에만 기록에서 되살린다.
  for (const row of store.all('meta').filter(m => m.kind === 'session-history')) if (!store.get('sessions', row.session.id)) store.put('sessions', { ...row.session, state: 'idle', transport: 'managed' });
  for (const run of store.all('runs').filter(r => r.projectId === projectId)) for (const kind of ['work', 'nudge', 'review', 'decision']) {
    try { rows[`${run.id} ${kind}`] = engine.prompt(structuredClone(run), kind); } catch (error) { rows[`${run.id} ${kind}`] = `ERROR ${error.message}`; }
  }
  // 목표 밖의 지시문: 대화 총괄 맥락, 접수·첫 목표·남은 일 확인, 사양 목표, 인계. 열쇠의 둘째 낱말이 종류다.
  const project = store.get('projects', projectId), runs = store.all('runs').filter(r => r.projectId === projectId);
  const other = async (kind, build) => { try { const value = await build();rows[`${projectId} ${kind}`] = typeof value === 'string' ? value : JSON.stringify(value) ?? ''; } catch (error) { rows[`${projectId} ${kind}`] = `ERROR ${error.message}`; } };
  await other('chat', () => buildChatContext(engine, { project, run: null, message: '' }).text);
  await other('intake', () => intakePrompt(structuredClone(project.intake), { project }));
  await other('firstgoals', () => goalsPrompt(structuredClone(project.intake), project));
  await other('nextgoals', () => nextPrompt(structuredClone(project), structuredClone(runs)));
  await other('specgoal', () => specDefaults(structuredClone(project)));
  for (const [i, run] of runs.entries()) {
    try { const made = prepareHandoff(engine, structuredClone(run), { id: 'render', instance: 'render' }, { id: 'render', kind: 'work' }, { force: true, inspect: true });rows[`${run.id} handoff`] = JSON.stringify(made); } catch (error) { rows[`${run.id} handoff`] = `ERROR ${error.message}`; }
    if (i >= 60) break;
  }
} finally { await engine.shutdown().catch(() => {});store.close();rmSync(dir, { recursive: true, force: true }); }
writeFileSync(out, JSON.stringify(rows), { mode: 0o600 });
console.log(`rendered ${Object.keys(rows).length} · errors ${Object.values(rows).filter(v => v.startsWith('ERROR ')).length}`);
