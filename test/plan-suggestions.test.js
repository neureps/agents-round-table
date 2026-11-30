import test from 'node:test';
import assert from 'node:assert/strict';
import { suggestedPlanFiles, suggestionChoice } from '../src/goals/plan-suggestions.js';
import { parseIntakeReply } from '../src/goals/intake.js';

test('model files are individually bounded, normalized and omit attachments, secrets and model artifacts', () => {
  const values = ['docs\\report.md', 'docs/report.md', '../escape.md', '/tmp/out.txt', 'source.md', 'weights.gguf',
    'key=secret.txt', 'reports/summary.json', null, 'a/.hidden.txt'];
  assert.deepEqual(suggestedPlanFiles(values, [{ name: 'source.md' }]), ['docs/report.md', 'reports/summary.json']);
  assert.deepEqual(suggestedPlanFiles('x'), []);
  assert.equal(suggestedPlanFiles(Array.from({ length: 40 }, (_, i) => `out/${i}.md`)).length, 28);
});

test('intake parsing retains valid suggestions only for the plan-approval flow', () => {
  const input = { requirement: '요구 사항', questions: [], spec: {}, planApprovalRequired: true, attachments: [{ name: 'source.md' }] };
  const body = JSON.stringify({ firstGoals: [{ title: '보고서', description: '결과', files: ['out/report.md','source.md','model.safetensors','/bad.md'] }] });
  assert.deepEqual(parseIntakeReply(body,input).firstGoals[0].files, ['out/report.md']);
  assert.equal(parseIntakeReply(body,{...input,planApprovalRequired:false}).firstGoals[0].files, undefined);
  assert.deepEqual(suggestionChoice({ files: ['out/report.md'] }, { planApprovalRequired: false }), {});
});
