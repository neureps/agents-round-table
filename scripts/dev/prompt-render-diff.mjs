// prompt-render.mjs의 결과 두 개를 비교한다. 본문은 출력하지 않고 건수와, 늘어난 줄 중 --expect로 준 줄과 같은 것의 수·위치만 센다.
// 사용: node scripts/dev/prompt-render-diff.mjs <전 결과> <후 결과> [--expect "<새로 들어가도 되는 한 줄>"]
import { readFileSync } from 'node:fs';

// 만들 때마다 달라지는 값(메모리 맥락 번호 16자리 등)은 같은 말로 바꾸고 비교한다.
const stable = rows => Object.fromEntries(Object.entries(rows).map(([k, v]) => [k, v.replace(/\b[0-9a-f]{16}\b/g, '<id>').replace(/\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/g, '<uuid>')]));
const [before, after] = process.argv.slice(2, 4).map(f => stable(JSON.parse(readFileSync(f, 'utf8'))));
const at = process.argv.indexOf('--expect'), expected = at > 0 ? process.argv[at + 1] : null;
const keys = new Set([...Object.keys(before), ...Object.keys(after)]);
const kinds = {};
let same = 0, onlyExpected = 0, other = 0;
for (const key of keys) {
  const kind = key.split(' ')[1], a = before[key], b = after[key], row = kinds[kind] ??= { total: 0, same: 0, expected: 0, other: 0, lines: new Set() };
  row.total++;
  if (a === b) { same++;row.same++;continue; }
  const lines = (b ?? '').split('\n'), found = lines.flatMap((line, i) => (line === expected ? [i + 1] : []));
  if (found.length === 1 && lines.filter(line => line !== expected).join('\n') === a) { onlyExpected++;row.expected++;row.lines.add(`${found[0]}/${lines.length}`); } else { other++;row.other++; }
}
console.log(`texts ${keys.size} · identical ${same} · only the expected line added ${onlyExpected} · other differences ${other}`);
for (const [kind, row] of Object.entries(kinds)) console.log(`  ${kind}: ${row.total} · identical ${row.same} · expected line ${row.expected} (line/total ${[...row.lines].slice(0, 6).join(', ') || '-'}) · other ${row.other}`);
process.exit(other ? 1 : 0);
