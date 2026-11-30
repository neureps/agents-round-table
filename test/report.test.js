import test from 'node:test';
import assert from 'node:assert/strict';
import { report } from '../src/core/util.js';

test('report accepts a single explicit JSON fence surrounded by review prose', () => {
  const verdict = { criteria: [{ id: 'c3', passed: true, reason: 'Independently verified' }], feedback: 'Limits preserved' };
  for (const body of [JSON.stringify(verdict), '```json\n'+JSON.stringify(verdict)+'\n```', '독립 검토 PASS입니다.\n\n```json\n'+JSON.stringify(verdict)+'\n```\n후속 권고입니다.']) {
    assert.deepEqual(report(body), verdict);
  }
});

test('report rejects ambiguous, malformed and narrative-only JSON', () => {
  const valid = '```json\n{"criteria":[]}\n```';
  for (const body of [valid+'\n'+valid, 'Example: {"criteria":[]}', '```json\n{broken}\n```', '```python\n{"criteria":[]}\n```', 'null', '{"criteria":{}}']) {
    assert.deepEqual(report(body), { criteria: [] });
  }
});

test('evaluation may accept one explicit JSON report with labelled evidence blocks, without relaxing other callers', () => {
  const verdict = { criteria: [{ id: 'task', passed: true, reason: 'Verified output' }] };
  const json = '```json\n' + JSON.stringify(verdict) + '\n```';
  const evidence = ['python3 hello.py Alice', 'Hello World! Alice', 'python3 call_hello.py', 'Hello World! Bulbasaur\nHello World! Charmander\nHello World! Squirtle']
    .map(value => '```text\n' + value + '\n```').join('\n');
  assert.deepEqual(report(evidence + '\n' + json, { allowEvidenceFences: true }), verdict);
  assert.deepEqual(report(evidence + '\n' + json), { criteria: [] });
  for (const body of [json + '\n' + json, json + '\n```\nextra\n```', evidence + '\n```json\n{broken}\n```', evidence + '\n' + JSON.stringify(verdict), evidence + '\n```\n' + JSON.stringify(verdict) + '\n```']) {
    assert.deepEqual(report(body, { allowEvidenceFences: true }), { criteria: [] });
  }
  assert.deepEqual(report('```\n' + JSON.stringify(verdict) + '\n```', { allowEvidenceFences: true }), verdict);
});
