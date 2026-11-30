// 화면·서버에 남은 한글 줄 수(주석 줄 제외, public/i18n/ko 제외)를 파일별로 센다. 줄여만 간다(docs/I18N.md 7절).
// 사용: node scripts/dev/i18n-count.mjs           지금 합계를 보인다
//       node scripts/dev/i18n-count.mjs --write    기준 파일(test/fixtures/i18n-korean-lines.json)을 지금 값으로 쓴다
import { readdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';

const root = new URL('../../', import.meta.url).pathname;
export const BASELINE = path.join(root, 'test/fixtures/i18n-korean-lines.json');
const walk = async dir => (await Promise.all((await readdir(dir, { withFileTypes: true })).map(e => e.isDirectory() ? walk(path.join(dir, e.name)) : /\.(js|mjs|html|webmanifest)$/.test(e.name) ? [path.join(dir, e.name)] : []))).flat();
const comment = line => /^\s*(\/\/|\*|\/\*|<!--)/.test(line);
export async function koreanLines() {
  const out = {};
  for (const file of [...await walk(path.join(root, 'public')), ...await walk(path.join(root, 'src'))].sort()) {
    const name = path.relative(root, file).split(path.sep).join('/');
    if (name.startsWith('public/i18n/ko/')) continue;
    // 줄 끝 주석의 한글은 세지 않는다
    const count = (await readFile(file, 'utf8')).split('\n').filter(l => !comment(l) && /[가-힣]/.test(l.replace(/\s\/\/\s.*$|\s{2,}\/\/.*$/, ''))).length;
    if (count) out[name] = count;
  }
  return out;
}
export const total = (counts, top) => Object.entries(counts).filter(([f]) => f.startsWith(`${top}/`)).reduce((sum, [, n]) => sum + n, 0);
if (process.argv[1] === new URL(import.meta.url).pathname) {
  const counts = await koreanLines();
  console.log(`public ${total(counts, 'public')} · src ${total(counts, 'src')}`);
  if (process.argv.includes('--write')) await writeFile(BASELINE, JSON.stringify(counts, null, 1) + '\n');
}
