// 프로젝트 화면 소스를 읽는 시험용 도우미: views/project.js는 조립 파일이고 구현은 views/project/ 아래에 있다. 둘을 이어 붙여 돌려준다.
import { readdir, readFile } from 'node:fs/promises';

export async function projectViewSource(publicDir = new URL('../../public/', import.meta.url)) {
  const dir = new URL('views/project/', publicDir), names = (await readdir(dir)).filter(name => name.endsWith('.js')).sort();
  const parts = [await readFile(new URL('views/project.js', publicDir), 'utf8')];
  for (const name of names) parts.push(await readFile(new URL(name, dir), 'utf8'));
  return parts.join('\n');
}
