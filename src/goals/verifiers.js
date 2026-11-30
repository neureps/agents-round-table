import path from 'node:path';
import { realpath, stat, readFile } from 'node:fs/promises';
import { execute } from '../agents/process.js';
import { check, text, integer, hash } from '../core/util.js';
import { m } from '../../public/i18n/index.js';

export function criteria(definitions) {
  check(Array.isArray(definitions) && definitions.length > 0 && definitions.length <= 30, m('srverrors.verify.count'));
  const keys = new Set();
  return definitions.map((source, index) => {
    const c = { id: source.id || `c${index + 1}`, label: text(source.label, '조건', 500), type: source.type, status: 'pending', evidence: [] };
    check(/^[a-zA-Z0-9_-]{1,40}$/.test(c.id) && !keys.has(c.id), m('srverrors.verify.id'));
    keys.add(c.id);
    check(['file', 'command', 'numeric', 'manual', 'actor', 'reviewer'].includes(c.type), m('srverrors.verify.type'));
    if (c.type === 'file') {
      c.path = text(source.path, '파일 경로', 1000);
      check(!path.isAbsolute(c.path) && !c.path.split(/[\\/]/).includes('..'), m('srverrors.verify.relative'));
      if (source.contains !== undefined) c.contains = text(source.contains, '파일 포함 문자열', 2000);
      if (source.sha256) {
        check(/^[a-f0-9]{64}$/i.test(source.sha256), m('srverrors.verify.sha'));
        c.sha256 = source.sha256.toLowerCase();
      }
    }
    if (['command', 'numeric'].includes(c.type)) {
      c.command = text(source.command, '검증 실행 파일', 1000);
      check(!c.command.includes('\0'), m('srverrors.verify.program'));
      check(
        Array.isArray(source.args) && source.args.length <= 100 && source.args.every(
          arg => typeof arg === 'string' && arg.length <= 4000 && !arg.includes('\0')
        ),
        m('srverrors.verify.args')
      );
      c.args = source.args;
      c.timeoutMs = integer(source.timeoutMs, 30000, 100, 120000);
    }
    if (c.type === 'numeric') {
      check(Number.isFinite(source.target) && ['>=', '<=', '=='].includes(source.operator), m('srverrors.verify.numeric'));
      c.target = source.target;
      c.operator = source.operator;
      c.unit = source.unit || '';
    }
    return c;
  });
}
export async function verify(c, cwd, { runner = execute, signal, timeoutMs = 120000, goalRemaining } = {}) {
  if (c.type === 'file') {
    try {
      const filename = await realpath(path.join(cwd, c.path));
      const rel = path.relative(cwd, filename);
      check(rel && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel), m('srverrors.verify.escape'));
      const meta = await stat(filename);
      check(meta.isFile() && meta.size <= 2 * 1024 * 1024, m('srverrors.verify.size'));
      const bytes = await readFile(filename);
      const digest = hash(bytes);
      const passed = (!c.sha256 || digest === c.sha256) && (c.contains === undefined || bytes.toString('utf8').includes(c.contains));
      return { passed, source: 'file', detail: `${c.path} · ${bytes.length} bytes · SHA256 ${digest}`, artifact: c.path, hash: digest };
    } catch (error) {
      return { passed: false, source: 'file', detail: error.message, ...(error.msg ? { detailMsg: error.msg } : {}) };
    }
  }
  if (['command', 'numeric'].includes(c.type)) {
    const result = await runner(c.command, c.args, { cwd, signal, timeoutMs: goalRemaining ? (c.timeoutMs || 30000) : Math.min(c.timeoutMs || 30000, timeoutMs), goalRemaining, maxBytes: 64000 });
    let passed = result.code === 0 && !result.reason;
    let value = null;
    if (c.type === 'numeric') {
      value = result.stdout.trim() ? Number(result.stdout.trim()) : NaN;
      passed &&= Number.isFinite(value) && (c.operator === '>=' ? value >= c.target : c.operator === '<=' ? value <= c.target : value === c.target);
    }
    return {
      passed,
      source: c.type,
      detail: `${c.command} ${JSON.stringify(c.args)}\nexit=${result.code}; ${result.reason || ''}\n${result.stdout}\n${result.stderr}`.slice(0, 12000),
      value: Number.isFinite(value) ? value : null,
      command: c.command,
      args: c.args,
      exitCode: result.code
    };
  }
  return null;
}
