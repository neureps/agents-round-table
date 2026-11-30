import test from 'node:test';
import assert from 'node:assert/strict';
import { chatProactive } from '../src/goals/chat/proactive.js';
import { render } from '../public/i18n/index.js';

// 결함 128: 묶음 번호와 목표 번호가 「1. 1. …」처럼 겹치지 않는다. 긴 추천 글은 낱말 중간에서 끊기지 않는다.
test('a bundle row shows its number once and the goal number as a goal number; long text ends at a word', () => {
  const long = 'Accept the result. The question tool is not available in this session so the decision is recorded here for you to read and then choose an option on the card below please.';
  const items = [{ id: 'a', kind: 'confirm', title: '1. Add word count', summary: 's', detail: 'd', recommendation: long, options: [{ id: 'yes', label: 'Accept' }] }];
  const bundle = chatProactive.buildBundle({ id: 'p', name: 'P' }, items, 'pile');
  for (const [text, goal] of [[bundle.text, '1. 목표 1 · Add word count'], [render(bundle.textMsg, 'en'), '1. Goal 1 · Add word count']]) {
    assert.ok(text.includes(goal), text);
    assert.doesNotMatch(text, /1[.)] 1\. /);
  }
  const shown = bundle.rows[0].recommendation;
  assert.ok(shown.endsWith('…') && long.startsWith(shown.slice(0, -1)) && long[shown.length - 1] === ' ', shown);
});
