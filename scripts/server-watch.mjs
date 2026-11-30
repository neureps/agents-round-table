#!/usr/bin/env node
// 서버 밖의 작은 감시: 한 번 실행하면 4317 응답과 서버 프로세스를 보고, 죽어 있으면(처음 발견했을 때 한 번만) macOS 알림으로 알린다. 자동으로 다시 띄우지는 않는다.
// 알림 내용: 종료 시각(기록이 있으면)·종료 이유나 신호·원인 추정(server.log의 마지막 오류 종류만, 원문 없음)·다시 띄우는 한 줄 명령.
// 주기 실행(1분마다)은 이 스크립트를 부르는 쪽(LaunchAgent·cron)이 한다. 사용: node scripts/server-watch.mjs [--data-dir <폴더>] [--port 4317] [--dry-run]
import { readFile, writeFile, stat } from 'node:fs/promises';
import { execFileSync } from 'node:child_process';
import path from 'node:path';
import os from 'node:os';
import { pathToFileURL } from 'node:url';
import { lastErrorKind, readLastRun, stopText } from '../src/core/run-record.js';

export async function probeServer(port, { fetchImpl = fetch, timeoutMs = 4000 } = {}) {
  try { const r = await fetchImpl(`http://127.0.0.1:${port}/api/login/status`, { signal: AbortSignal.timeout(timeoutMs) });return r.status === 200; } catch { return false; }
}
export const kst = at => new Date(at + 9 * 3600e3).toISOString().replace('T', ' ').slice(0, 16) + ' KST';
// 알림 글을 만든다(순수 함수).
export function alertText({ lastRun, cause, release, dataName = 'data://agent-roundtable.releases' }) {
  const when = lastRun?.stoppedAt ? `종료 시각 ${kst(lastRun.stoppedAt)}` : '종료 시각 기록 없음(비정상 종료 추정)';
  const why = lastRun?.stoppedAt ? stopText(lastRun.reason) : '정상 종료 기록 없이 사라졌습니다';
  const guess = cause ? `원인 추정: 마지막 오류 종류 ${cause}` : '원인 추정: 로그에 오류 기록 없음(시스템이 끝냈거나 신호로 종료됐을 수 있습니다)';
  const run = `cd <현재 release 폴더${release ? ` ${release}` : ''}> && scripts/roundtable-up.sh`;
  return { title: '원탁 서버가 내려가 있습니다', body: `${when} · ${why}. ${guess}. 다시 띄우기: ${run}` };
}
export const DEPLOY_GRACE_MS = 5 * 60_000, RENOTIFY_MS = 10 * 60_000;
// 배포가 서버를 잠깐 내리는 동안(배포 스크립트가 데이터 폴더에 둔 deploy.lock이 5분 안)에는 알리지 않는다. 잠금이 5분을 넘으면 배포가 멈춘 것이라 보고 알린다.
async function deploying(dataDir, now) {
  const info = await stat(path.join(dataDir, 'deploy.lock')).catch(() => null);
  return Boolean(info) && now - info.mtimeMs < DEPLOY_GRACE_MS;
}
export async function watchOnce({ dataDir, port = 4317, probe = probeServer, notify = defaultNotify, now = Date.now(), dryRun = false } = {}) {
  const stateFile = path.join(dataDir, 'watch-state.json');
  const state = await readFile(stateFile, 'utf8').then(JSON.parse).catch(() => ({ down: false }));
  const up = await probe(port);
  if (up) { if (state.down) await writeFile(stateFile, JSON.stringify({ down: false, upAt: now }), { mode: 0o600 });return { up: true, notified: false }; }
  if (!state.down && await deploying(dataDir, now)) return { up: false, notified: false, deploying: true };      // 배포 중 정지는 알리지 않는다
  if (state.down) {
    // 내려간 채 10분이 넘으면 한 번 더 알린다(처음 알림을 놓쳤을 수 있다). 그 뒤로는 다시 알리지 않는다.
    if (state.renotified || now - (state.notifiedAt || now) < RENOTIFY_MS || dryRun) return { up: false, notified: false };
    const minutes = Math.floor((now - state.notifiedAt) / 60_000);
    const text = { title: '원탁 서버가 아직 내려가 있습니다', body: `${minutes}분째 내려가 있습니다. 다시 띄우기: cd <현재 release 폴더> && scripts/roundtable-up.sh` };
    await notify(text);await writeFile(stateFile, JSON.stringify({ ...state, renotified: true, renotifiedAt: now }), { mode: 0o600 });
    return { up: false, notified: true, renotified: true, text };
  }
  const lastRun = await readLastRun(path.join(dataDir, 'last-run.json'));
  const cause = lastRun?.stoppedAt ? null : await lastErrorKind(path.join(dataDir, 'server.log'));
  const text = alertText({ lastRun, cause, release: lastRun?.release });
  if (!dryRun) { await notify(text);await writeFile(stateFile, JSON.stringify({ down: true, notifiedAt: now }), { mode: 0o600 }); }
  return { up: false, notified: !dryRun, text };
}
function defaultNotify({ title, body }) {
  const esc = s => String(s).replace(/\\/g, '\\\\').replace(/"/g, '\\"');
  execFileSync('osascript', ['-e', `display notification "${esc(body)}" with title "${esc(title)}"`]);
}
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const arg = name => { const i = process.argv.indexOf(name);return i >= 0 ? process.argv[i + 1] : null; };
  const dataDir = arg('--data-dir') || process.env.ROUNDTABLE_DATA_DIR || path.join(os.homedir(), 'Library/Application Support/AgentRoundtable');
  const result = await watchOnce({ dataDir, port: Number(arg('--port')) || 4317, dryRun: process.argv.includes('--dry-run') });
  console.log(JSON.stringify({ up: result.up, notified: result.notified, ...(result.text ? { text: result.text } : {}) }));
}
