import test from 'node:test';
import assert from 'node:assert/strict';
import { clip, newestIds, foldOld, fit } from '../src/goals/prompt-budget.js';
import { nextPrompt, NEXT_REASON_RULE } from '../src/goals/autopilot/common.js';
import { oldNextPrompt } from './fixtures/next-prompt-before-step8.mjs';

const run = (n, extra = {}) => ({ id: `r${n}`, version: 1 + (n % 3), createdAt: 1000 + n, goal: `목표 ${n} 제목\n설명 ${'가'.repeat(n * 40)}`, status: n % 4 ? 'completed' : 'blocked', reason: '이유 '.repeat(n * 3),
  criteria: [{ id: 'c', type: 'command', label: '검증', status: 'passed', evidence: [{ source: 'actor', detail: `근거 ${n}` }, { source: 'actor', detail: `마지막 근거 ${n}` }] }], ...extra });
const project = (runCount, extra = {}) => ({ id: 'p', name: '프로젝트', intake: { folder: '/w', spec: { done: '끝', limits: '실험 14회' }, sources: {}, attachments: [{ id: 'a', name: 'b.md' }] },
  continuation: { items: [{ id: 'i1', title: '끝난 항목', status: 'verified', runId: 'r1', description: 'd'.repeat(500), reason: 'r'.repeat(500) }, { id: 'i2', title: '열린 항목', status: 'unresolved', description: 'd'.repeat(2000), verification: { v: 1 }, approval: { a: 1 }, reason: 'q'.repeat(900), exclusion: null }], documentRecords: [{ id: 'a', name: 'b.md' }] },
  ...extra, runs: Array.from({ length: runCount }, (_, i) => run(i + 1)) });

test('8: nextPrompt through prompt-budget is byte-identical to the old nextPrompt for 0, 1, 6, 7, 25 goals, with and without deferred candidates and a lost source', () => {
  for (const count of [0, 1, 6, 7, 25]) for (const variant of [{}, { quietPlanNarrowed: { deferred: ['후보 A', '후보 B'] } }, { lost: true }]) {
    const p = project(count, variant.quietPlanNarrowed ? { quietPlanNarrowed: variant.quietPlanNarrowed } : {});
    if (variant.lost) p.intake.sources = { done: { lost: true } };
    const runs = p.runs;
    const now = nextPrompt(p, runs);
    assert.ok(now.includes(NEXT_REASON_RULE), 'the plain-words rule for reason is the one addition since step 8');
    assert.equal(now.replace(`\n${NEXT_REASON_RULE}`, ''), oldNextPrompt(p, runs), `${count} goals ${JSON.stringify(Object.keys(variant))}`);
  }
});
test('8: over the hard limit nextPrompt fails exactly as before (same status and message)', () => {
  const p = project(1);p.intake.spec = { done: '가'.repeat(250000) };
  const errors = fn => { try { fn();return null; } catch (error) { return [error.status, error.message]; } };
  assert.deepEqual(errors(() => nextPrompt(p, p.runs)), errors(() => oldNextPrompt(p, p.runs)));
  assert.equal(errors(() => nextPrompt(p, p.runs))[0], 409);
});

test('8: clip, newestIds and foldOld behave as the inline code did; fit joins, is deterministic, shrinks only when over budget from the last shrinkable section, and notes it', () => {
  assert.equal(clip('abcdef', 3), 'abc…');assert.equal(clip('abc', 3), 'abc');assert.equal(clip(undefined, 3), '');
  const items = [3, 1, 2, 5, 4].map(n => ({ id: `x${n}`, createdAt: n }));
  assert.deepEqual([...newestIds(items, 2)].sort(), ['x4', 'x5']);
  assert.deepEqual(foldOld(items, newestIds(items, 2), i => `D${i.id}`, i => `F${i.id}`), ['Fx3', 'Fx1', 'Fx2', 'Dx5', 'Dx4'], 'order is kept');
  const sections = ['머리', { key: '근거', text: '가'.repeat(100), shrink: t => t.slice(0, 20) }, { key: '꼬리', text: '꼬리 문장' }];
  assert.equal(fit(sections, { max: 1000, message: 'm' }), `머리\n${'가'.repeat(100)}\n꼬리 문장`, 'within budget: untouched, joined by newline');
  const small = fit(sections, { max: 60, message: 'm' });
  assert.ok(small.length <= 150 && small.includes('가'.repeat(20)) && !small.includes('가'.repeat(21)) && small.endsWith('(요청이 길어 다음 부분을 줄였습니다: 근거)'), small);
  assert.equal(fit(sections, { max: 60, message: 'm' }), small, 'deterministic');
  assert.throws(() => fit(['가'.repeat(100)], { max: 10, message: '너무 깁니다' }), error => error.status === 409 && error.message === '너무 깁니다');
  assert.equal(fit(['a', 'b'], { max: 3, message: 'm' }), 'a\nb', 'exactly at the limit is allowed');
  assert.throws(() => fit(['a', 'b'], { max: 2, message: 'm' }), /m/);
});

import { cap } from '../src/goals/prompt-budget.js';
test('8: cap equals (value || "").slice(0, n) for strings, empty and missing values', () => {
  for (const value of ['', 'abc', '가'.repeat(9000), undefined, null]) for (const n of [0, 3, 8000]) assert.equal(cap(value, n), (value || '').slice(0, n));
});
