// 대화 전용 총괄이 쓸 수 있는 도구의 범위(C4): 읽기만, 그리고 작업 폴더·읽기 폴더·프로젝트 기록 폴더 안에서만 읽는다.
// 공급자의 읽기 전용 모드(Claude --tools Read,Glob,Grep, Codex read-only 샌드박스)가 먼저 막고, 이 판정은 스트림에 나타난 도구 요청을 한 번 더 본다:
// 쓰기·명령 실행·그 밖의 도구, 허용 범위 밖의 경로, 비밀 규칙(core/secret-rules.js)에 걸리는 경로를 읽으면 대화를 중단하고 기록한다.
import os from 'node:os';
import path from 'node:path';
import { hardStopCheck, outsideFolderPaths } from '../hard-stop.js';
import { isSecretName } from '../../core/secret-rules.js';
import { m } from '../../../public/i18n/index.js';

// 읽기 도구 이름(공급자마다 다르다). 이 밖의 도구는 모두 거절한다.
const READ_TOOLS = new Set(['read', 'glob', 'grep', 'ls', 'view', 'read_file', 'list_directory', 'search_file_content', 'read_many_files', 'find', 'list_dir', 'file_search']);
const toolName = tool => String(tool ?? '').toLowerCase().replace(/^mcp__[^_]+__/, '');

// 스트림 항목(entry.tool, entry.target)을 도구 입력으로 바꾼다. Gemini는 인자를 JSON 글자로 낸다.
export function chatToolInput(entry) {
  const target = String(entry?.target ?? '');
  if (target.startsWith('{')) { try { const parsed = JSON.parse(target);if (parsed && typeof parsed === 'object') return parsed; } catch { /* 경로 글자로 본다 */ } }
  return { file_path: target };
}

const refuse = msg => ({ allow: false, why: String(msg), whyMsg: msg });
// { allow: true } 또는 { allow: false, why }. roots는 허용 범위(작업 폴더 cwd, 읽기 폴더·기록 폴더 readRoots)다.
export function chatToolVerdict({ tool, input, cwd, readRoots = [], home = os.homedir() }) {
  const name = toolName(tool);
  if (!READ_TOOLS.has(name)) return refuse(m('srvcards.chat.readOnlyTool', String(tool).slice(0, 40)));
  const policy = { readRoots, tmpDirs: [], home };
  // 비밀 이름의 파일은 허용된 폴더 안에서도 열지 않는다(.env, credentials, id_rsa, *.pem …; 예시·템플릿 파일은 허용).
  for (const value of [input?.file_path, input?.path, input?.absolute_path, input?.notebook_path, input?.target_file, input?.dir_path, ...(Array.isArray(input?.paths) ? input.paths : [])]) {
    if (typeof value !== 'string' || !value) continue;
    const base = path.basename(value);
    if (isSecretName(base, { templates: true })) return refuse(m('srvcards.chat.secretName', base.slice(0, 80)));
  }
  const secret = hardStopCheck({ tool: name === 'read_file' ? 'Read' : tool, input, cwd, policy });
  if (secret?.id === 'secret') return refuse(m('srvcards.chat.secretPath', secret.whyMsg && String(secret.whyMsg).length <= 120 ? secret.whyMsg : String(secret.why).slice(0, 120)));
  const outside = outsideFolderPaths({ input, cwd, policy });
  if (outside.length) return refuse(m('srvcards.chat.outside', String(outside[0]).slice(0, 120)));
  return { allow: true };
}
