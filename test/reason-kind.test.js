import test from 'node:test';
import assert from 'node:assert/strict';
import { setReason, reasonKindOf, accessBlockedOf, failureCategory, accessBlockedReason } from '../src/goals/quiet-classify.js';

test('reason kind: the stored kind is read first, and a record without the field (an old one) is classified from the text exactly as before', () => {
  const old = { reason: '연결 테스트 실패: 거부됨. 다음 행동: 다시 시도' };
  assert.equal(reasonKindOf(old), failureCategory(old.reason), 'no field: the string classifier decides');
  assert.equal(accessBlockedOf({ reason: '권한이 필요합니다' }), accessBlockedReason('권한이 필요합니다'));
  for (const reason of ['', null, undefined, '알 수 없는 일', '연속 검증 진척 없음 상한에 도달했습니다.', '시간 상한에 도달했습니다.', 'JSON 파싱 실패']) assert.equal(reasonKindOf({ reason }), failureCategory(reason), String(reason));
  const run = setReason({}, '아무 말', 'access');
  assert.deepEqual([run.reasonKind, reasonKindOf(run), accessBlockedOf(run)], ['access', 'access', true], 'the field wins over the text');
  assert.deepEqual([reasonKindOf(setReason({}, '권한 거절', 'connection')), accessBlockedOf(setReason({}, '권한 거절', 'connection'))], ['connection', false], 'a stored non-access kind beats the word 권한');
});

test('reason kind: a changed reason text invalidates the stored kind, and an unknown kind is not stored', () => {
  const run = setReason({}, '연결 테스트 실패: x', 'connection');
  run.reason = '권한이 없어 막혔습니다';
  assert.equal(reasonKindOf(run), failureCategory('권한이 없어 막혔습니다'), 'the reason changed: back to the text');
  assert.equal(accessBlockedOf(run), true);
  const none = setReason({ reasonKind: 'x', reasonKindFor: 'y' }, '글', 'nonsense');
  assert.deepEqual([none.reason, 'reasonKind' in none, 'reasonKindFor' in none], ['글', false, false]);
});

test('reason kind: the sites that store a kind agree with what the text classifier said before', () => {
  assert.equal(failureCategory('연결 테스트 실패: CLI가 거절했습니다. 다음 행동: 에이전트 화면에서 연결을 확인하세요.'), 'connection');
  assert.equal(failureCategory('연속 검증 진척 없음 상한에 도달했습니다.'), 'no_progress');
  assert.equal(failureCategory('시간 상한에 도달했습니다.'), 'limit');
});
