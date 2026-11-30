// 방해금지 중 거절된 도구 요청에서, 앱이 아는 것(도구·명령 원문·경로)으로 「필요한 접근」 후보(needs)를 만든다.
// 후보는 사용자가 결정함에서 「정책에 더하고 다시 시작」을 눌러야 정책에 더해진다. 등록할 수 없는 모양이면 그 이유를 같이 돌려준다.
import path from 'node:path';
import { accessSync, constants, realpathSync } from 'node:fs';
import { cleanLine } from '../../core/text.js';
import { parseAllowedCommand } from './allowed-commands.js';
import { m } from '../../../public/i18n/index.js';
import { msgFields } from './labels.js';

const READ_TOOLS = new Set(['Read', 'Glob', 'Grep', 'LS', 'NotebookRead']);
const NET_TOOLS = new Set(['WebFetch', 'WebSearch']);
const SHELL_SYNTAX = /[|&;<>$`(){}*?~"'\\\n]/;
const MAX_KEPT = 8;
const resolveExe = name => {
  if (path.isAbsolute(name)) return name;
  for (const dir of String(process.env.PATH || '').split(path.delimiter)) {
    if (!dir) continue;
    const candidate = path.join(dir, name);
    try { accessSync(candidate, constants.X_OK); return realpathSync(candidate); } catch { /* 다음 후보 */ }
  }
  return null;
};
// → { original, need: {kind, value} | null, problem: string | null }
export function needFromDenial(tool, input = {}, { english = false } = {}) {
  const name = String(tool || '');
  if (name === 'Bash' || name === 'bash' || name === 'Shell') {
    const command = typeof input?.command === 'string' ? input.command.trim() : '';
    if (!command) return { original: '', need: null, ...msgFields('problem', m('srvquiet.denied.noCommand')) };
    const original = cleanLine(command, 300);
    const SHELL_NEED = { kind: 'shell', value: 'workFolder' };      // 한 줄 허용 명령으로 등록할 수 없는 명령은 「작업 폴더 셸 허용」을 켜야 쓸 수 있다(사용자가 직접 켠다)
    if (SHELL_SYNTAX.test(command)) return { original, need: SHELL_NEED, ...msgFields('problem', m('srvquiet.denied.shellSyntax')) };
    const [first, ...rest] = command.split(/\s+/), exe = resolveExe(first);
    if (!exe) return { original, need: SHELL_NEED, ...msgFields('problem', m('srvquiet.denied.noExecutable', cleanLine(first, 60))) };
    const parsed = parseAllowedCommand([exe, ...rest].join(' '));
    if (parsed.error) return { original, need: SHELL_NEED, ...msgFields('problem', parsed.errorMsg || parsed.error) };
    return { original, need: { kind: 'allowedCommand', value: parsed.canonical }, problem: null };
  }
  if (READ_TOOLS.has(name)) {
    const target = String(input?.file_path ?? input?.path ?? '').trim();
    if (!target || !path.isAbsolute(target)) return { original: cleanLine(target, 300), need: null, ...msgFields('problem', m('srvquiet.denied.noReadPath')) };
    const dir = name === 'Read' ? path.dirname(target) : target;
    return { original: cleanLine(target, 300), need: { kind: 'readFolder', value: cleanLine(dir, 300) }, problem: null };
  }
  if (NET_TOOLS.has(name)) {
    let host = '';
    try { host = new URL(String(input?.url ?? '')).host; } catch { /* 주소가 아님 */ }
    const web = english ? 'Web access' : '웹 접근', what = host || cleanLine(input?.query ?? '', 80) || web;      // 값은 에이전트·총괄도 읽는다
    return { original: cleanLine(what, 300), need: { kind: 'network', value: cleanLine(`${web}: ${what}`, 200) }, problem: null };
  }
  return { original: cleanLine(JSON.stringify(input ?? {}), 300), need: null, ...msgFields('problem', m('srvquiet.denied.otherTool', cleanLine(name, 40))) };
}
// 목표에 쌓아 두는 거절 후보(같은 원문은 한 번, 최대 8개).
export function keepDenial(list, entry, at) {
  const kept = [...(Array.isArray(list) ? list : [])];
  if (kept.some(row => row.original === entry.original && row.tool === entry.tool)) return kept;
  kept.push({ tool: cleanLine(entry.tool, 40), original: entry.original, need: entry.need, problem: entry.problem, ...(entry.problemMsg ? { problemMsg: entry.problemMsg } : {}), at });
  return kept.slice(-MAX_KEPT);
}

// 방해금지에서 거절된 목표의 사유 글: 「CLI의 권한 설정을 확인하세요」는 방해금지 거절에 맞지 않는다.
// 옛 문장(CLI의 권한 설정 …)이 저장된 기록도 함께 알아본다.
const CLI_HINT = /승인이 필요한 도구가 거절됐습니다(?::[^.]*)?\.?\s*(?:CLI의 권한 설정을 확인하세요\.?|결정함이나 자율 정책에서 허용한 뒤 「다시 시도」를 누르세요\.?)/;
export function quietReasonText(run, text) {
  const raw = String(text ?? '');
  const denied = run?.quietDeniedAccess;
  if (!CLI_HINT.test(raw)) return raw;
  if (!denied?.length) return raw.replace(CLI_HINT, '방해금지 정책에 없는 접근입니다. 결정함에서 허용하면 다시 시작합니다.');
  return raw.replace(CLI_HINT, `방해금지 정책에 없는 접근: ${denied.map(d => d.original).filter(Boolean).slice(0, 3).join(', ')}. 결정함에서 허용하면 다시 시작합니다.`);
}
