// 민감한 위치(자격 정보가 있는 폴더)의 파일을 첨부·복사하지 않기 위한 공용 검사(첨부 경로와 「작업 폴더로 옮기기」가 같은 목록을 쓴다).
// 부모 폴더를 realpath로 푼 뒤(링크로 ~/.aws를 가리키는 폴더 포함), macOS에서는 대소문자를 무시하고, 풀기 전 경로와 푼 뒤 경로를 모두 본다.
import os from 'node:os';
import path from 'node:path';
import { realpath } from 'node:fs/promises';
import { SENSITIVE_DIRS, ANY_DEPTH_DIRS, GIT_SECRET_FILES } from './secret-rules.js';
export { SENSITIVE_DIRS, ANY_DEPTH_DIRS };      // 규칙은 secret-rules.js에 있다

const fold = value => (process.platform === 'darwin' ? value.toLowerCase() : value);
// 민감한 위치이면 그 폴더 이름(사유), 아니면 null.
export async function sensitiveLocation(file) {
  const home = await realpath(os.homedir()).catch(() => os.homedir()), resolved = path.join(await realpath(path.dirname(file)).catch(() => path.dirname(file)), path.basename(file));
  for (const candidate of [file, resolved]) for (const base of new Set([os.homedir(), home])) {
    const rel = fold(path.relative(base, candidate));
    const hit = SENSITIVE_DIRS.find(dir => { const d = fold(dir);return rel === d || rel.startsWith(`${d}${path.sep}`); });
    if (hit) return hit;
  }
  return null;
}

// 첨부·복사할 수 없는 숨김 위치: ① 홈 바로 아래 숨김 폴더(예외 없음, ~/.local도), ② 어느 깊이의 ANY_DEPTH_DIRS, ③ .git 안의 config·credentials. 그 밖의 프로젝트 안 숨김 폴더는 허용(이름 규칙·SENSITIVE_DIRS는 호출한 쪽이 따로 본다). 사유(폴더 이름)나 null.
export async function hiddenDirRefusal(file) {
  const home = await realpath(os.homedir()).catch(() => os.homedir());
  for (const candidate of [file, path.join(await realpath(path.dirname(file)).catch(() => path.dirname(file)), path.basename(file))]) {
    for (const base of new Set([os.homedir(), home])) {
      const rel = path.relative(base, candidate), underHome = rel && !rel.startsWith('..') && !path.isAbsolute(rel);
      const all = (underHome ? rel : candidate).split(path.sep).filter(Boolean), parts = all.slice(0, -1);
      if (underHome && parts[0]?.startsWith('.')) return parts[0];
      for (const part of parts) if (ANY_DEPTH_DIRS.some(dir => fold(dir) === fold(part))) return part;
      const git = parts.findIndex(part => fold(part) === '.git');
      if (git >= 0 && GIT_SECRET_FILES.has(fold(all.at(-1)))) return '.git';
    }
  }
  return null;
}
