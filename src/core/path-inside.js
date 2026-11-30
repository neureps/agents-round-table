// 경로 포함 판정 한 벌. 결과가 다른 두 변형은 이름으로 구분한다.
import path from 'node:path';
// p가 root와 같거나 그 아래인가(path.relative 기준, 정규화되지 않은 경로도 처리).
export const isInside = (p, root) => { const rel = path.relative(root, p);return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel)); };
// a가 b와 같거나 b + 구분자로 시작하는가(이미 정규화된 절대 경로끼리 문자열로 비교. root가 '/'이면 isInside와 결과가 다르다).
export const withinPrefix = (a, b) => a === b || a.startsWith(b + path.sep);
