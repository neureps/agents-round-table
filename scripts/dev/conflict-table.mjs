// 409 거절 키의 판정 표(test/fixtures/conflict-keys.json)를 지금 판정으로 다시 쓴다: node scripts/dev/conflict-table.mjs --write
// 새 409 키가 생기면 시험이 실패한다. 일시적(방해금지·대화 지시가 다음 틱에 다시 시도)이어야 하면 src/core/failure.js의 TRANSIENT_APPLY_KEYS에 넣고, 아니면 이 명령으로 표에 영구로 적는다.
import { writeFileSync } from 'node:fs';
import { conflictKeys } from './conflict-keys.mjs';
import { isTransientApplyError } from '../../src/core/failure.js';
import { Fault } from '../../src/core/util.js';
import { m } from '../../public/i18n/index.js';
export const judged = key => isTransientApplyError(new Fault(m(key, 'x', 'y', 'z', 1, 2), 409));
export function conflictTable() {
  const keys = [...conflictKeys().keys()].sort();
  return { transient: keys.filter(judged), permanent: keys.filter(key => !judged(key)) };
}
if (process.argv.includes('--write')) writeFileSync(new URL('../../test/fixtures/conflict-keys.json', import.meta.url), `${JSON.stringify(conflictTable(), null, 1)}\n`);
