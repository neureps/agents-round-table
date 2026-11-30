import test from 'node:test';
import assert from 'node:assert/strict';
import { isInside, withinPrefix } from '../src/core/path-inside.js';
import { parseJson } from '../src/core/text.js';

test('path-inside: the two variants keep their own results', () => {
  assert.equal(isInside('/a/b', '/a'), true);assert.equal(isInside('/a', '/a'), true);assert.equal(isInside('/ab', '/a'), false);assert.equal(isInside('/a/../b', '/a'), false, 'normalizes before comparing');
  assert.equal(withinPrefix('/a/b', '/a'), true);assert.equal(withinPrefix('/a', '/a'), true);assert.equal(withinPrefix('/ab', '/a'), false);
  assert.equal(isInside('/x', '/'), true);assert.equal(withinPrefix('/x', '/'), false, 'the string variant does not treat / as a parent (kept as before)');
});
test('parseJson (now in core/text.js): fenced or bare JSON objects only', () => {
  assert.deepEqual(parseJson('```json\n{"a":1}\n```'), { a: 1 });assert.deepEqual(parseJson('{"a":1}'), { a: 1 });assert.equal(parseJson('[1]'), null);assert.equal(parseJson('nope'), null);
});
