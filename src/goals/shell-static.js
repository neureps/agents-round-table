// 셸 명령의 「정해진 값」 변수를 판정용으로 펼친다(실행되는 명령은 그대로다). 같은 명령 안의 `for v in a b; do … done` 목록과 `NAME='값'`·`NAME=값;` 리터럴 대입만 다룬다.
// 값이 정해지지 않는 변수(환경·명령 치환 등)는 건드리지 않아, 판정기가 그대로 「풀 수 없는 경로」로 거절한다.
const WORD = /^[A-Za-z0-9_./:@%+,=~-]+$/;
const sq = value => `'${String(value).replace(/'/g, `'\\''`)}'`;
const esc = value => value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

// $name · ${name} → 값. 큰따옴표로 감싼 "$name" 전체는 홑따옴표 리터럴로 바꾼다.
function substitute(text, name, value) {
  const n = esc(name), quoted = sq(value);
  return text.replace(new RegExp(`"\\$\\{?${n}\\}?"`, 'g'), () => quoted)
    .replace(new RegExp(`\\$\\{${n}\\}|\\$${n}(?![A-Za-z0-9_])`, 'g'), () => (WORD.test(value) ? value : quoted));
}

export function expandStaticShell(command) {
  let text = typeof command === 'string' ? command : '';
  if (!/\$|\bfor\b/.test(text)) return text;
  // 1) for 목록(중첩 없음): 항목은 따옴표·변수·글롭이 없는 낱말만
  for (let guard = 0; guard < 4; guard++) {
    const match = /\bfor\s+([A-Za-z_][A-Za-z0-9_]*)\s+in\s+([^;&|<>$`*?()'"\\\n]+?)\s*;\s*do\s+([\s\S]*?)\s*;?\s*done\b/.exec(text);
    if (!match) break;
    const items = match[2].trim().split(/\s+/).filter(Boolean);
    if (!items.length || items.length > 20 || !items.every(item => WORD.test(item)) || /\bfor\s+[A-Za-z_]/.test(match[3])) break;
    const body = items.map(item => substitute(match[3], match[1], item).replace(/\s*;\s*$/, '')).join('; ');
    text = `${text.slice(0, match.index)}${body}${text.slice(match.index + match[0].length)}`;
  }
  // 2) 리터럴 대입: 문장 머리의 NAME='값' / NAME="값(변수·백틱 없음)" / NAME=낱말 (뒤에 ; && 줄바꿈)
  const assign = /(^|[;&\n]\s*|&&\s*)([A-Za-z_][A-Za-z0-9_]*)=('[^']*'|"[^"$`\\]*"|[A-Za-z0-9_./:@%+,=~-]*)(?=\s*(?:;|&&|\n|$))/g;
  const found = [];
  for (let m; (m = assign.exec(text));) found.push({ name: m[2], value: m[3].startsWith("'") || m[3].startsWith('"') ? m[3].slice(1, -1) : m[3], end: m.index + m[0].length });
  for (const { name, value, end } of found) text = `${text.slice(0, end)}${substitute(text.slice(end), name, value)}`;
  return text;
}
