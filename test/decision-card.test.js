import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { lockCard, unlockCard } from '../public/views/decision-card.js';
import { projectViewSource } from './helpers/project-source.js';

// 첫 목표 승인 카드의 「이 목표 시작」이 실패(409)한 뒤 버튼이 잠긴 채 남던 문제: 실패하면 모두 풀고 이유를 카드 안에 보인다.
function fakeCard(buttons) {
  const children = [];
  const card = { buttons, children, ownerDocument: { createElement: tag => ({ tag, attrs: {}, dataset: {}, setAttribute(key,
    value) { this.attrs[key] = value; }, textContent: '' }) },
    querySelectorAll: selector => (selector === 'button' ? buttons : selector === 'button[data-armed]' ? buttons.filter(b => b.dataset.armed !== undefined)
      : []),
    querySelector: selector => (selector === '[data-decision-error]' ? children.find(c => c.attrs['data-decision-error'] !== undefined) ?? null : null),
    append: node => children.push(node) };
  return card;
}
const button = (label, extra = {}) => ({ label, disabled: false, dataset: {}, ...extra });

test('sending locks every button of the card, a failure unlocks them all (skip included) and shows the reason once inside the card', () => {
  const card = fakeCard([button('이 목표 시작', { dataset: { armed: '1' } }), button('건너뛰기')]);
  lockCard(card);
  assert.deepEqual(card.buttons.map(b => b.disabled), [true, true]);
  unlockCard(card, '실행이 없습니다');
  assert.deepEqual(card.buttons.map(b => b.disabled), [false, false], 'start and skip work again');
  assert.equal(card.buttons[0].dataset.armed, '', 'the "press again" confirmation starts over');
  assert.equal(card.children.length, 1);
  assert.deepEqual([card.children[0].textContent, card.children[0].attrs.role, card.children[0].className], ['실행이 없습니다', 'alert', 'warning-box']);
  lockCard(card);
  unlockCard(card, '두 번째 실패');
  assert.equal(card.children.length, 1, 'the same box is reused');
  assert.equal(card.children[0].textContent, '두 번째 실패');
  unlockCard(card);
  assert.equal(card.children[0].textContent, '두 번째 실패', 'no message leaves the last one');
  assert.doesNotThrow(() => { lockCard(null); unlockCard(null, 'x'); });
});

test('the answer handler uses them: locked while sending, unlocked with the reason on failure', async () => {
  const source = await projectViewSource();
  assert.match(source, /lockCard\(card\);\s*try\{/);
  assert.match(source, /catch\(error\)\{[\s\S]*?unlockCard\(card,error\.message\)/);
});
