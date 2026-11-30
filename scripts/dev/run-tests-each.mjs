// 시험 파일을 하나씩 따로 돌리고 파일마다 강제 시간 제한(기본 150초)을 건다. 시험이 실패하면서 정리를 못 해 프로세스가 끝나지 않는 파일이 있어도
// 전체 실행이 멈추지 않고 그 파일만 "TIMEOUT"으로 보인다(macOS에는 timeout 명령이 없다).
// 사용: node scripts/dev/run-tests-each.mjs [node 실행 파일=현재 node] [파일 이름 일부=전체]   실패·시간 초과가 있으면 종료 코드 1.
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readdirSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const repo = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const node = process.argv[2] || process.execPath, only = process.argv[3] || '', limitMs = Number(process.env.TEST_FILE_TIMEOUT_MS) || 150000;
const data = mkdtempSync(path.join(os.tmpdir(), 'roundtable-tests-'));      // 시험이 쓰는 데이터 폴더(운영 폴더는 쓰지 않는다)
// 시험을 띄운 창에서 물려받은 앱 연결·운영 설정 환경변수는 지운다(fixture로 새지 않게).
const env = { ...process.env, ROUNDTABLE_DATA_DIR: data, ROUNDTABLE_ENV_FILE: path.join(data, 'none.env') };
const inherited = /^CODEX_(APP_TOOLS_PIPE_PATH|THREAD_ID|SESSION_ID|MCP_NODE_PATH|HOME)$/, operator = /^ROUNDTABLE_(?!DATA_DIR$|ENV_FILE$)/;
for (const key of Object.keys(env)) if (inherited.test(key) || operator.test(key)) delete env[key];
env.ROUNDTABLE_NO_OPEN = '1';      // 시험이 띄우는 임시 서버가 사용자의 브라우저를 열지 않게 한다
let pass = 0, fail = 0, skipped = 0, bad = 0, files = 0, timeouts = 0;
for (const file of readdirSync(path.join(repo, 'test')).filter(f => f.endsWith('.test.js') && f.includes(only)).sort()) {
  const run = spawnSync(node, ['--test', `test/${file}`],
    { cwd: repo, encoding: 'utf8', timeout: limitMs, killSignal: 'SIGKILL', env });
  const failed = Number(/^ℹ fail (\d+)/m.exec(run.stdout)?.[1] ?? NaN), passed = Number(/^ℹ pass (\d+)/m.exec(run.stdout)?.[1] ?? 0);
  files++;
  pass += passed;
  if (!Number.isNaN(failed)) fail += failed;
  skipped += Number(/^ℹ skipped (\d+)/m.exec(run.stdout)?.[1] ?? 0);
  const timeout = run.error?.code === 'ETIMEDOUT' || run.signal === 'SIGKILL';
  if (timeout) timeouts++;
  if (timeout || failed !== 0 || run.status !== 0) {
    bad++;
    console.log(`${timeout ? 'TIMEOUT' : 'FAIL   '} ${file} pass=${passed} fail=${Number.isNaN(failed) ? '?' : failed}`);
  }
}
rmSync(data, { recursive: true, force: true });
console.log(`${bad ? `${bad}개 파일 실패` : '모두 통과'} (파일 ${files}, 통과 ${pass}, 실패 ${fail}, skip ${skipped}, timeout ${timeouts})`);
process.exit(bad ? 1 : 0);
