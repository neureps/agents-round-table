import { readFileSync } from 'node:fs';

// 제품 버전은 package.json 하나에서 읽는다(공급자에 보내는 client 정보에 쓴다).
export const VERSION = JSON.parse(readFileSync(new URL('../../package.json', import.meta.url), 'utf8')).version;
