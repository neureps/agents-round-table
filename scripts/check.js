import { readdir } from 'node:fs/promises';
import { spawnSync } from 'node:child_process';

// 하위 폴더까지 모두 검사한다(src/goals, src/web/routes, public/views 등).
for (const folder of ['src', 'public', 'scripts', 'test']) {
  for (const filename of await readdir(folder, { recursive: true })) if (/\.(js|mjs)$/.test(filename)) {
    const result = spawnSync(process.execPath, ['--check', `${folder}/${filename}`], { stdio: 'inherit' });
    if (result.status !== 0) process.exit(result.status || 1);
  }
}
const keys = spawnSync(process.execPath, ['scripts/dev/public-state-keys.mjs', '--check'], { stdio: 'inherit' });
if (keys.status !== 0) process.exit(keys.status || 1);
console.log('JavaScript syntax checks passed');
