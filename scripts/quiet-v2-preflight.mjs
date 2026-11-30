// 방해금지 v2 배포 전 점검: 새 코드가 이 DB 사본으로 기동되는지 본다(운영 파일에는 쓰지 않는다).
// 사용법: node scripts/quiet-v2-preflight.mjs <DB 사본의 절대 경로> [--json]
//   · 운영 DB를 직접 열지 말고 사본에 돌린다: `sqlite3 -readonly <운영 DB> ".backup '<사본>'"` 또는 scripts/backup-db.mjs가 만든 백업.
//   · 사본을 임시 폴더로 한 번 더 복사해 거기서 열므로 넘긴 사본도 바뀌지 않는다.
// 확인하는 것: integrity_check · store.recover(옛 방해금지 모양 정리 포함) · 프로젝트 목록과 상태 요약 · 결정함 계산 · 방해금지 상태가 v2 모양인지.
// 종료 코드: 0 통과, 1 실패(이유를 출력). 결과의 마지막 줄은 `PASS` 또는 `FAIL`.
import { DatabaseSync, backup } from 'node:sqlite';
import { mkdtemp, rm, stat } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

const args = process.argv.slice(2), json = args.includes('--json'), source = args.find(a => !a.startsWith('--'));
const fail = message => { console.error(`점검 실패: ${message}`);console.log('FAIL');process.exit(1); };
if (!source || !path.isAbsolute(source)) fail('사용법: quiet-v2-preflight.mjs <DB 사본의 절대 경로> [--json]');
if (!(await stat(source).then(() => true, () => false))) fail(`파일이 없습니다: ${source}`);
const tmp = await mkdtemp(path.join(os.tmpdir(), 'quiet-v2-preflight-')), copy = path.join(tmp, 'roundtable.sqlite');
const report = { source, checks: [], projects: [], counts: {} };
const check = (name, ok, detail = '') => { report.checks.push({ name, ok, detail });return ok; };
try {
  const original = new DatabaseSync(source, { readOnly: true });
  await backup(original, copy);
  original.close();
  const raw = new DatabaseSync(copy);
  const integrity = raw.prepare('PRAGMA integrity_check').all().map(row => Object.values(row)[0]);
  check('integrity_check', integrity.length === 1 && integrity[0] === 'ok', integrity.join(';'));
  const before = {};
  try {
    for (const row of raw.prepare("SELECT id, data FROM projects").all()) {
      const q = JSON.parse(row.data).quietMode;
      before[row.id] = q ? { enabled: q.enabled === true, state: q.state ?? null, hasPolicyRevision: Number.isSafeInteger(q.policyRevision), keys: Object.keys(q).sort() } : null;
    }
  } catch { /* 표 이름이 다르면 아래 recover 뒤 검사가 대신한다 */ }
  raw.close();

  const { openJournaledStore } = await import('../src/journal/journal.js');
  const { Engine } = await import('../src/engine.js');
  const { projectSummary, runSummary } = await import('../src/web/state-summary.js');
  const { quietEnabled } = await import('../src/goals/quiet-v2.js');
  const store = openJournaledStore(copy);
  check('recover', true);
  const engine = new Engine(store);
  engine.dataDir = path.join(tmp, 'data');
  const projects = store.all('projects'), runs = store.all('runs'), deliveries = store.all('deliveries');
  report.counts = { projects: projects.length, runs: runs.length, sessions: store.all('sessions').length, deliveries: deliveries.length, uncertainDeliveries: deliveries.filter(d => d.status === 'uncertain').length,
    skippedRuns: runs.filter(r => r.status === 'skipped').length, stoppedHardRuns: runs.filter(r => r.status === 'stopped_hard').length, quietDecisions: store.where('meta', 'kind', 'quiet-decision').length };
  for (const project of projects) {
    const q = project.quietMode, shape = q ? { enabled: q.enabled === true, state: q.state, generation: q.generation, policyRevision: q.policyRevision ?? null } : null;
    let summary = null;
    try { summary = projectSummary(project);JSON.stringify(summary); } catch (error) { check(`projectSummary ${project.id.slice(0, 8)}`, false, error.message); }
    const v2 = !q || (q.enabled === false ? 'state' in q : quietEnabled(project));
    check(`quietMode v2 shape ${project.id.slice(0, 8)}`, Boolean(v2), JSON.stringify(shape));
    report.projects.push({ id: project.id.slice(0, 8), name: String(project.name).slice(0, 40), intake: project.intake?.status ?? null, quiet: shape, before: before[project.id] ?? null,
      goals: runs.filter(r => r.projectId === project.id).length, summaryOk: Boolean(summary) });
  }
  let decisions = null;
  try { decisions = engine.decisions();JSON.stringify(decisions);check('decisions()', true, `${decisions.items.length} items`); } catch (error) { check('decisions()', false, error.message); }
  try { for (const run of runs.slice(0, 200)) JSON.stringify(runSummary(run));check('runSummary', true, `${Math.min(runs.length, 200)} runs`); } catch (error) { check('runSummary', false, error.message); }
  await engine.shutdown();store.close();
} catch (error) {
  check('startup', false, error.message);
} finally {
  await rm(tmp, { recursive: true, force: true });
}
const failed = report.checks.filter(c => !c.ok);
if (json) console.log(JSON.stringify(report, null, 2));
else {
  console.log(`DB 사본: ${source}`);
  console.log(`개수: ${JSON.stringify(report.counts)}`);
  for (const p of report.projects) console.log(`프로젝트 ${p.id} ${p.name} · 접수 ${p.intake} · 목표 ${p.goals}개 · 방해금지 ${p.quiet ? JSON.stringify(p.quiet) : '없음'}${p.before && !p.before.hasPolicyRevision && p.before.enabled ? ' (옛 모양 → 꺼진 것으로 읽음)' : ''}`);
  for (const c of report.checks) console.log(`${c.ok ? '통과' : '실패'} · ${c.name}${c.detail ? ` — ${c.detail}` : ''}`);
}
console.log(failed.length ? 'FAIL' : 'PASS');
process.exit(failed.length ? 1 : 0);
