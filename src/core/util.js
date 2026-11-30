import { randomUUID, randomBytes, createHash } from 'node:crypto';
import { realpath, stat } from 'node:fs/promises';
import path from 'node:path';
import { realpathSync } from 'node:fs';
import os from 'node:os';
import { isMsg, m } from '../../public/i18n/index.js';

export const id = () => randomUUID();
export const secret = () => randomBytes(32).toString('base64url');
export const hash = value => createHash('sha256').update(value).digest('hex');
export const uuid = value => typeof value === 'string' && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(value);
export class Fault extends Error {
  // message: 한국어 문장, 또는 m('errors.…', 값)(public/i18n). 키를 주면 msg에 남겨 화면이 자기 언어로 풀 수 있다.
  constructor(message, status = 400, data = null) {
    super(isMsg(message) ? String(message) : message);
    if (isMsg(message)) this.msg = message;
    this.status = status;
    if (data) this.data = data;      // 오류 응답에 함께 실을 값(예: 409와 현재 결정 목록)
  }
}
export function check(condition, message, status = 400) { if (!condition) throw new Fault(message, status); }
// 상태 코드가 없는 오류에도 키를 남긴다(message는 한국어 문장).
export const msgError = msg => Object.assign(new Error(String(msg)), { msg });
// 다른 문장에 넣거나 저장할 오류 문구: 길이 제한(limit) 안의 문장에 키가 있으면 키를, 아니면 잘린 문자열을 돌려준다.
export function errorPart(error, limit = Infinity) {
  const full = String(error?.message ?? error);
  return isMsg(error?.msg) && full.length <= limit ? error.msg : full.slice(0, limit);
}
export function text(value, name, max = 16000) {
  check(typeof value === 'string' && value.trim().length > 0 && value.length <= max, m('srvother.util.textInvalid', name));
  return value.trim();
}
export function integer(value, fallback, min, max) {
  const n = value ?? fallback;
  check(Number.isInteger(n) && n >= min && n <= max, m('srvother.util.intRange', min, max));
  return n;
}
// 사용자가 적은 폴더 경로를 한 모양으로: 앞뒤 공백을 떼고, 「~」·「~/…」는 이 사용자의 홈으로 풀고, 끝의 「/」를 뗀다. 폴더를 받는 곳은 모두 이 함수를 쓴다.
export function expandFolder(value) {
  if (typeof value !== 'string') return value;
  let text = value.trim();
  if (text === '~' || text.startsWith('~/') || text.startsWith(`~${path.sep}`)) text = path.join(os.homedir(), text.slice(1));
  while (text.length > 1 && (text.endsWith('/') || text.endsWith(path.sep)) && text !== path.parse(text).root) text = text.slice(0, -1);
  return text;
}
// 비교에 쓰는 동기 정규화: 있는 폴더면 directory()와 같은 실제 경로, 없으면 펼친 글자 그대로.
export function canonicalFolder(value) {
  const folder = expandFolder(value);
  if (typeof folder !== 'string' || !path.isAbsolute(folder)) return folder;
  try { return realpathSync(folder); } catch { return folder; }
}
export async function directory(given) {
  const value = expandFolder(given);
  check(typeof value === 'string' && path.isAbsolute(value), m('srvother.util.absoluteFolder'));
  const canonical = await realpath(value).catch(() => { throw new Fault(m('srvother.util.folderMissing')); });
  check((await stat(canonical)).isDirectory(), m('srvother.util.notFolder'));
  return canonical;
}
// 운영 앱이 쓰는 기본 위치(환경변수로 바꾸지 않은 위치)
export function defaultDataDirectory() {
  if (process.platform === 'darwin') return path.join(os.homedir(), 'Library', 'Application Support', 'AgentRoundtable');
  if (process.platform === 'win32') return path.join(process.env.LOCALAPPDATA || os.homedir(), 'AgentRoundtable');
  return path.join(process.env.XDG_DATA_HOME || path.join(os.homedir(), '.local', 'share'), 'agent-roundtable');
}
// 복사해 붙여 넣는 명령에 들어가는 값은 작은따옴표로 감싼다(값 안의 '는 '\'' 로). 공백·;·$( )·` 가 있어도 그대로 한 인자다.
export const shellQuote = value => `'${String(value).replaceAll("'", "'\\''")}'`;
// 이 데이터 폴더를 가리키는 명령 문자열. 운영 기본 폴더면 그대로, 아니면 ROUNDTABLE_DATA_DIR=<폴더>를 앞에 붙인다.
// 격리 점검의 종료·상태 명령을 접두사 없이 쓰면 운영 앱을 가리키므로 화면·출력이 찍는 명령은 항상 이 함수를 거친다.
export function dataDirCommand(dataDir, command, operatingDir = defaultDataDirectory()) {
  const dir = path.resolve(dataDir);
  return dir === path.resolve(operatingDir) ? command : `ROUNDTABLE_DATA_DIR=${shellQuote(dir)} ${command}`;
}
export function dataDirectory() {
  return process.env.ROUNDTABLE_DATA_DIR ? path.resolve(process.env.ROUNDTABLE_DATA_DIR) : defaultDataDirectory();
}
// The whole reply as a JSON object (a bare object or one explicit ```json fence), or null. Unlike report() it does not require criteria.
export function jsonReply(body) {
  try {
    const clean = String(body || '').trim();
    let parsed;
    try {
      parsed = JSON.parse(clean);
    }
    catch {
      const fences = [...clean.matchAll(/^```([^\r\n]*)\r?\n([\s\S]*?)^```[ \t]*$/gm)];
      if (fences.length !== 1 || !['', 'json'].includes(fences[0][1].trim().toLowerCase())) return null;
      parsed = JSON.parse(fences[0][2]);
    }
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : null;
  } catch {
    return null;
  }
}
export function report(body, { allowEvidenceFences = false } = {}) {
  try {
    const clean = body.trim();
    let parsed;
    try {
      parsed = JSON.parse(clean);
    }
    catch {
      // Evaluation can include labelled evidence, but report candidates must
      // remain unambiguous; never extract arbitrary JSON from narrative text.
      const fences = [...clean.matchAll(/^```([^\r\n]*)\r?\n([\s\S]*?)^```[ \t]*$/gm)];
      const labels = fences.map(fence => fence[1].trim().toLowerCase());
      const selected = fences.length === 1 && ['', 'json'].includes(labels[0])
        ? fences[0]
        : allowEvidenceFences && labels.filter(label => label === 'json').length === 1 && labels.every(Boolean)
          ? fences[labels.indexOf('json')]
          : null;
      if (!selected) return { criteria: [] };
      parsed = JSON.parse(selected[2]);
    }
    return parsed && Array.isArray(parsed.criteria) ? parsed : { criteria: [] };
  } catch {
    return { criteria: [] };
  }
}
