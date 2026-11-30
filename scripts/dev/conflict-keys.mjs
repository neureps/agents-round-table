// 서버 코드에서 409(지금은 할 수 없음)로 거절하는 문장 키를 모은다: check(…, 409)·new Fault(…, 409)·Fault(…, 409)·status: 409 호출 안의 m('키').
// 시험(test/conflict-keys.test.js)이 이 목록을 「일시적」(core/failure.js의 TRANSIENT_APPLY_KEYS)과 「의도적으로 영구」로 나눈 표와 맞춰 본다.
import { readFileSync, readdirSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const CALL = /\b(check|Fault|transient|fail|msgError)\s*\(/g;
function files(dir) {
  return readdirSync(dir, { withFileTypes: true }).flatMap(e => { const p = path.join(dir, e.name);return e.isDirectory() ? files(p) : p.endsWith('.js') ? [p] : []; });
}
// 여는 괄호에서 짝이 맞는 닫는 괄호까지(문자열·템플릿 안의 괄호는 대충 건너뛴다: 키 수집에는 충분하다).
function callBody(text, open) {
  let depth = 0, quote = null;
  for (let i = open; i < text.length; i++) {
    const c = text[i];
    if (quote) { if (c === '\\') i++;else if (c === quote) quote = null;continue; }
    if (c === "'" || c === '"' || c === '`') { quote = c;continue; }
    if (c === '(') depth++;else if (c === ')' && --depth === 0) return text.slice(open, i + 1);
  }
  return '';
}
export function conflictKeys(root = ROOT) {
  const found = new Map();
  for (const file of files(path.join(root, 'src'))) {
    const text = readFileSync(file, 'utf8');
    for (const call of text.matchAll(CALL)) {
      const body = callBody(text, call.index + call[0].length - 1);
      if (!/,\s*409\s*\)$|\b409\b\s*[,)]/.test(body)) continue;
      for (const key of body.matchAll(/\bm\('([a-zA-Z0-9_.]+)'/g)) if (!found.has(key[1])) found.set(key[1], path.relative(root, file));
    }
  }
  return found;
}
if (process.argv[1] === fileURLToPath(import.meta.url)) for (const [key, file] of [...conflictKeys()].sort()) console.log(`${key}\t${file}`);
