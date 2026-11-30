// git이 추적하지 않는 파일을 지우는 일인가(D8, 반드시 멈출 일 판정이 쓴다). 돌려주는 값: true(추적하지 않는 파일이 있다), false(모두 추적되거나 지울 것이 없다), null(확인할 수 없다).
// 보수적으로 본다: git 저장소가 아니거나 git이 실패·시간초과면 null이고 판정기는 멈춘다.
import { execFileSync } from 'node:child_process';
import { existsSync, statSync } from 'node:fs';
import path from 'node:path';

const run = (dir, args) => execFileSync('git', ['-C', dir, ...args], { encoding: 'utf8', timeout: 5000, maxBuffer: 1 << 20, stdio: ['ignore', 'pipe', 'ignore'] });
export function gitUntracked(abs) {
  try {
    if (!existsSync(abs)) return false;      // 없는 것은 지워지지 않는다
    const dir = statSync(abs).isDirectory() ? abs : path.dirname(abs);
    run(dir, ['rev-parse', '--show-toplevel']);
    if (!statSync(abs).isDirectory()) {
      try { run(dir, ['ls-files', '--error-unmatch', '--', abs]);return false; } catch { return true; }
    }
    // 폴더: 추적하지 않는 파일(새 파일)이나 무시된 파일이 하나라도 있으면 true
    const others = run(abs, ['ls-files', '--others', '--directory', '--no-empty-directory', '--', '.']).trim();
    const ignored = run(abs, ['ls-files', '--others', '--ignored', '--exclude-standard', '--directory', '--no-empty-directory', '--', '.']).trim();
    return Boolean(others || ignored);
  } catch { return null; }
}
