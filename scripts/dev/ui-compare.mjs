// ui-smoke.mjs 결과 비교: node scripts/dev/ui-compare.mjs <기준선 A> <기준선 B> <새 결과>
// 기준선 A·B는 같은 코드로 두 번 돌린 결과이고, 둘 사이에 다른 줄은 잡음으로 보고 뺀다.
// 글 차이, 사라진 컨트롤(0이어야 한다), 새로 생긴 컨트롤, 보임·접힘이 바뀐 컨트롤을 화면 단위로 보여 준다.
import { readFile } from 'node:fs/promises';

const [baseA, baseB, current] = await Promise.all(process.argv.slice(2, 5).map(async file => JSON.parse(await readFile(file, 'utf8'))));
const lines = view => String(view.text).split('\n');
const keys = view => new Set((view.controls || []).map(c => c.slice(0, c.lastIndexOf('|'))));
const flags = view => {
  const map = new Map();
  for (const c of view.controls || []) {
    const at = c.lastIndexOf('|'), key = c.slice(0, at);
    map.set(key, [...(map.get(key) || []), c.slice(at + 1)]);
  }
  return map;
};
const only = (a, b) => new Set([...a].filter(x => !b.has(x)));
const differ = (a, b) => [...a].filter(x => !b.has(x));
let different = 0, removed = 0;
for (const [name, a] of Object.entries(baseA)) {
  if (name === 'problems' || !a || typeof a !== 'object' || !('controls' in a)) continue;
  const now = current[name];
  if (!now) {
    console.log('MISSING capture in new result:', name);
    different++;
    continue;
  }
  const noise = new Set([...differ(lines(a), new Set(lines(baseB[name]))), ...differ(lines(baseB[name]), new Set(lines(a)))]);
  const textDiff = [...differ(lines(a), new Set(lines(now))), ...differ(lines(now), new Set(lines(a)))].filter(x => !noise.has(x)).length;
  const gone = only(keys(a), keys(now)), added = only(keys(now), keys(a));
  const before = flags(a), after = flags(now);
  const moved = [...before].filter(([key, f]) => after.has(key) && after.get(key).join() !== f.join()).map(([key]) => key);
  if (!textDiff && !gone.size && !added.size && !moved.length) continue;
  different++;
  removed += gone.size;
  console.log(`## ${name} words±${textDiff} removed=${gone.size} added=${added.size} visibilityChanged=${moved.length}`);
  if (gone.size) console.log('   REMOVED controls:', [...gone].slice(0, 20).join(', '));
  if (added.size) console.log('   added controls:', [...added].slice(0, 20).join(', '));
}
console.log(different ? `${different} differing capture(s), ${removed} removed control(s)` : 'identical');
process.exitCode = removed ? 1 : 0;
