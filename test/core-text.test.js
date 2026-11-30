import test from 'node:test';
import assert from 'node:assert/strict';
import { cleanLine, trimTo, oneLine, firstLine, sha256, shaJson } from '../src/core/text.js';
import { hash } from '../src/core/util.js';

test('core/text: each helper keeps the behavior of the copies it replaced', () => {
  assert.equal(cleanLine('a\u0000b\n\n c\t d', 100), 'a b c d', 'control characters and runs of spaces become one space');
  assert.equal(cleanLine('x'.repeat(50), 10), 'x'.repeat(10));assert.equal(cleanLine(null, 10), '');
  assert.equal(trimTo('  hello world  ', 5), 'hello');assert.equal(trimTo(undefined, 5), '');
  assert.equal(oneLine('a \n b\t\tc', 100), 'a b c');assert.equal(oneLine('abcdef', 3), 'abc');
  assert.equal(firstLine('\n\n  첫 줄  \n둘째', 100), '첫 줄');assert.equal(firstLine('   \n  ', 10), '');assert.equal(firstLine('abcdef\nx', 3), 'abc');
  assert.equal(sha256('abc'), hash('abc'));assert.equal(sha256('abc'), 'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad');
  assert.equal(shaJson({ a: 1 }), hash('{"a":1}'));
  const secret = 'Bearer abcdefghijklmnopqrstuvwxyz0123456789';
  assert.doesNotMatch(cleanLine(`token ${secret}`, 200), /abcdefghijklmnopqrstuvwxyz0123456789/, 'secrets are masked like before');
});
