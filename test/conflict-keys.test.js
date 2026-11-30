import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { conflictTable } from '../scripts/dev/conflict-table.mjs';
import { TRANSIENT_APPLY_KEYS, isTransientApplyError } from '../src/core/failure.js';
import { CATALOGS, m } from '../public/i18n/index.js';
import { Fault } from '../src/core/util.js';

// 2026-11-30 공개 전: 바쁨 거절을 문구로 판정하다 문구를 바꾸자 방해금지가 다시 시도하지 않았다. 서버가 409로 거절하는 모든 문장 키는
// 「일시적」(다음 틱에 다시 시도)과 「의도적으로 영구」 중 하나로 정해져 있어야 한다. 새 키는 정하기 전까지 이 시험이 실패한다.
const fixture = JSON.parse(readFileSync(new URL('./fixtures/conflict-keys.json', import.meta.url), 'utf8'));
test('every 409 refusal key in the server code is classified, and the table matches the code', () => {
  const now = conflictTable();
  const unclassified = [...now.transient, ...now.permanent].filter(key => !fixture.transient.includes(key) && !fixture.permanent.includes(key));
  assert.deepEqual(unclassified, [], 'new 409 keys: add them to TRANSIENT_APPLY_KEYS (src/core/failure.js) if retrying later is right, then run node scripts/dev/conflict-table.mjs --write');
  assert.deepEqual(now, fixture, 'the classification changed: check it and run node scripts/dev/conflict-table.mjs --write');
});
test('every key on the transient list exists in both catalogs', () => {
  for (const key of TRANSIENT_APPLY_KEYS) { assert.ok(key in CATALOGS.ko, `ko ${key}`);assert.ok(key in CATALOGS.en, `en ${key}`); }
});
test('a connection test in progress, an uncertain Reviewer test and a Coordinator still judging are waited for, not given up', () => {
  for (const key of ['srvgoals.create.reviewerTestUncertain', 'srvgoals.change.testing', 'srvgoals.change.guideRunning'])
    assert.equal(isTransientApplyError(new Fault(m(key), 409)), true, key);
});
