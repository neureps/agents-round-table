// 공개 주소의 /api/state 응답이 보낼 수 있는 필드 이름의 허용 목록을 만든다(D32, 사용자 결정 2026-11-22: 허용 목록 방식).
// 화면 코드(public/**/*.js)에 한 번이라도 나오는 식별자만 허용한다: 화면이 읽지 않는 필드는 공개 응답에서 빠지고, 서버에 새 필드가 생겨도 화면이 쓰기 전에는 공개되지 않는다.
// 사용: node scripts/dev/public-state-keys.mjs [--check]   (--check: 저장된 파일이 소스와 같은지만 본다)
import { readdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';

const root = new URL('../../', import.meta.url).pathname, OUT = path.join(root, 'src/web/public-state-keys.json');
const walk = async dir => (await Promise.all((await readdir(dir, { withFileTypes: true })).map(e => e.isDirectory() ? walk(path.join(dir, e.name)) : e.name.endsWith('.js') ? [path.join(dir, e.name)] : []))).flat();
export async function collectKeys() {
  const words = new Set();
  // 언어 파일(public/i18n/)과 문구 키(t('home.title'))의 낱말은 뺀다: 문장·키 속 낱말이 공개 응답의 허용 필드가 되면 안 된다.
  const words_ = async file => (await readFile(file, 'utf8')).replace(/\bt\((['`])[a-z]+\.(?:[A-Za-z0-9.]|\$\{[^}]*\})+\1/g, 't(');
  for (const file of (await walk(path.join(root, 'public'))).filter(f => !/[\\/]i18n[\\/]/.test(f))) for (const m of (await words_(file)).matchAll(/[A-Za-z_$][A-Za-z0-9_$]*/g)) words.add(m[0]);
  return [...words].sort();
}
if (process.argv[1] === new URL(import.meta.url).pathname) {
  const keys = await collectKeys(), text = JSON.stringify(keys) + '\n';
  if (process.argv.includes('--check')) { const stored = await readFile(OUT, 'utf8').catch(() => '');if (stored !== text) console.error('src/web/public-state-keys.json이 public/ 소스와 다릅니다. `node scripts/dev/public-state-keys.mjs`로 다시 만드세요(손으로 고치지 않습니다).');process.exit(stored === text ? 0 : 1); }
  await writeFile(OUT, text);
  console.log(`${keys.length} keys`);
}
