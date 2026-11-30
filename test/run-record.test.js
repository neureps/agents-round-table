import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, writeFile, readFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { beginRun, endRun, lastErrorKind, stopText } from '../src/core/run-record.js';
import { lastStopLine } from '../public/views/render-home-view.js';

// 서버가 마지막으로 어떻게 멈췄는지 남기고 다음 기동 때 한 줄로 보여 준다.
test('a clean stop records its reason; the next start reports it; a start after a vanished server reports an unclean stop with only the last error kind (never the raw log)', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'rt-run-')), file = path.join(dir, 'last-run.json'), log = path.join(dir, 'server.log');
  assert.equal(await beginRun(file, { pid: 1, now: 1000 }), null, 'first start: nothing to say');
  await endRun(file, 'stop-command', 2000);
  const afterDeploy = await beginRun(file, { pid: 2, logFile: log, now: 3000 });
  assert.equal(afterDeploy.unclean, false);assert.match(afterDeploy.text, /종료 명령\(배포·재시작\)/);
  await endRun(file, 'signal SIGTERM', 3500);
  assert.match((await beginRun(file, { pid: 3, now: 4000 })).text, /signal SIGTERM로 멈췄/);
  // 사라진 서버: 종료 기록이 없다.
  await writeFile(log, '로그인 링크 ****\nfile:///x/y.js:250\nError: database is not open\n    at Store.event (file:///secret/path/store.js:250:28)\n{\n  code: \'ERR_INVALID_STATE\'\n}\nNode.js v24\n');
  const lost = await beginRun(file, { pid: 4, logFile: log, now: 5000 });
  assert.equal(lost.unclean, true);assert.equal(lost.cause, 'Error: database is not open');
  assert.doesNotMatch(JSON.stringify(lost), /secret\/path|로그인 링크/);
  assert.equal((await readFile(file, 'utf8')).includes('"pid":4'), true, 'this run is recorded');
  assert.equal(await lastErrorKind(path.join(dir, 'none.log')), null);
  assert.match(stopText('error: 시작 실패 x'), /오류로 멈췄/);
});
test('the home line shows an unclean stop as a warning with the cause kind, only for six hours after the start', () => {
  const lost = { at: null, unclean: true, text: '이전 서버는 정상 종료 기록 없이 사라졌습니다', cause: 'Error: database is not open', shownAt: 1_000_000 };
  const html = lastStopLine(lost, 1_000_000 + 60_000);
  assert.match(html, /⚠ 이전 서버는 정상 종료 기록 없이 사라졌습니다 · 마지막 오류 종류: Error: database is not open/);assert.match(html, /stall-note/);
  assert.equal(lastStopLine(lost, 1_000_000 + 7 * 3600e3), '');assert.equal(lastStopLine(null), '');
  assert.match(lastStopLine({ at: 5, unclean: false, text: '이전 서버는 종료 명령(배포·재시작)으로 멈췄습니다', shownAt: 1_000_000 }, 1_000_100), /class="hint"/);
});
