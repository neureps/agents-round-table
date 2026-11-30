import test from 'node:test';
import assert from 'node:assert/strict';
import { doctorText, nodeOk } from '../src/doctor-report.js';

test('doctor text: each item has a check mark; a missing CLI gets what is missing and how to install it', () => {
  const text = doctorText({ node: 'v25.9.0', os: 'darwin', dataDir: '/d', adapters: [
    { provider: 'claude', installed: true, version: '2.1 (Claude Code)' }, { provider: 'codex', installed: false, version: null }] });
  assert.match(text, /✓ Node v25\.9\.0/);
  assert.match(text, /✓ Claude Code 2\.1/);
  assert.match(text, /✗ Codex — 찾을 수 없습니다\. npm install -g @openai\/codex/);
  assert.ok(!text.includes('{'), 'no JSON');
});
test('doctor text: old Node and no installed agent are called out; nodeOk compares 24.19', () => {
  const text = doctorText({ node: 'v22.1.0', os: 'linux', dataDir: '/d', adapters: [{ provider: 'claude', installed: false }, { provider: 'codex', installed: false }] });
  assert.match(text, /✗ Node v22\.1\.0/);
  assert.match(text, /하나는 설치해야/);
  assert.deepEqual([nodeOk('v24.18.9'), nodeOk('v24.19.0'), nodeOk('v25.0.0'), nodeOk('x')], [false, true, true, false]);
});
