// 서버가 마지막으로 어떻게 멈췄는지의 기록(last-run.json). 정상 종료는 종료 이유를 적고, 적지 못하고 사라진 실행은 「비정상 종료」로 읽는다.
// 원인 추정은 server.log 원문을 쓰지 않고 마지막 오류의 종류(오류 이름과 짧은 메시지)만 요약한다.
import { readFile, writeFile, rename } from 'node:fs/promises';
import { m, setMsg } from '../../public/i18n/index.js';

const KIND_RE = /^(?:[A-Za-z]*Error|[A-Za-z]*Exception)(?:\s*\[[A-Z_]+\])?:\s*(.{1,80})/;
export async function lastErrorKind(logFile, maxBytes = 200_000) {
  let text;
  try { const buf = await readFile(logFile); text = buf.subarray(Math.max(0, buf.length - maxBytes)).toString('utf8'); } catch { return null; }
  const lines = text.split('\n');
  for (let i = lines.length - 1; i >= 0; i--) {
    const m = KIND_RE.exec(lines[i].trim());
    if (m) return lines[i].trim().split(':')[0].replace(/\s+/g, ' ').slice(0, 40) + ': ' + m[1].replace(/\/[^\s]+/g, '<경로>').slice(0, 60);
  }
  return null;
}
export async function readLastRun(file) { try { return JSON.parse(await readFile(file, 'utf8')); } catch { return null; } }
async function save(file, value) { const tmp = `${file}.tmp`;await writeFile(tmp, JSON.stringify(value), { mode: 0o600 });await rename(tmp, file); }
// 시작할 때: 이전 실행의 끝을 읽어 보여 줄 한 줄로 만들고, 이번 실행을 기록한다.
export async function beginRun(file, { pid, release = null, logFile = null, now = Date.now() } = {}) {
  const prev = await readLastRun(file);
  let lastStop = null;
  if (prev) {
    if (prev.stoppedAt) lastStop = setMsg({ at: prev.stoppedAt, unclean: false, reason: prev.reason }, 'text', stopMsg(prev.reason));
    else lastStop = setMsg({ at: null, startedAt: prev.startedAt, unclean: true, reason: 'unclean', cause: await lastErrorKind(logFile) }, 'text', m('srvother.run.lost'));
  }
  await save(file, { pid, release, startedAt: now, stoppedAt: null, reason: null });
  return lastStop ? { ...lastStop, shownAt: now } : null;
}
export async function endRun(file, reason, now = Date.now()) {
  const cur = await readLastRun(file);
  if (!cur || cur.stoppedAt) return;
  await save(file, { ...cur, stoppedAt: now, reason: String(reason || 'stop').slice(0, 60) });
}
// 시작에 실패한 실행의 종료 이유(cli.js가 이 머리말로 적는다). 저장하는 글자는 그대로이고, 보일 때만 키로 바꾼다.
export const START_FAILED = 'error: 시작 실패 ';
export function stopMsg(reason) {
  if (!reason) return m('srvother.run.noReason');
  if (reason === 'stop-command') return m('srvother.run.stopCommand');
  const value = String(reason);
  if (value.startsWith('signal ')) return m('srvother.run.signal', value);
  if (value.startsWith('error')) return m('srvother.run.error', value.startsWith(START_FAILED) ? m('srvother.run.startFailed', value.slice(START_FAILED.length)) : value);
  return m('srvother.run.clean', value);
}
export const stopText = reason => String(stopMsg(reason));
