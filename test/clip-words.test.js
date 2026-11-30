import test from 'node:test';
import assert from 'node:assert/strict';
import { clipWords } from '../public/shared/clip-words.js';
import { deniedCommand, COMMAND_CHARS } from '../src/goals/denied-retry.js';
import { workStatusStrip } from '../public/views/work-status-strip.js';
import { setLocale } from '../public/i18n/index.js';

// 결함 125: 멈춤 배너와 거절 명령 인용이 말 중간에서 잘리고 다음 문장이 붙어 보였다.
const command = 'node --test; echo "test exit=$?"; node wc.mjs README.md; echo "count exit=$?"; node wc.mjs missing.txt';

test('long text is cut at a word boundary with an ellipsis; short text is untouched', () => {
  assert.equal(clipWords('short text', 20), 'short text');
  assert.equal(clipWords('one two three four', 12), 'one two…');
  assert.equal(clipWords('abcdefghijklmnop', 8), 'abcdefg…');
  const quoted = deniedCommand([{ tool: 'Bash', target: command }]);
  assert.ok(quoted.length <= COMMAND_CHARS && quoted.endsWith('…'), quoted);
  assert.ok(command.startsWith(`${quoted.slice(0, -1)} `), 'the cut falls between words');
});

test('the stop banner marks the cut reason before the next sentence', () => {
  setLocale('en');
  try {
    const reason = 'A command was denied: “node --test”. Roundtable blocks some command forms (for example variables or chained commands).';
    const strip = workStatusStrip({ view: 'goals', selectedProject: 'p', selectedRun: 'r', receivedAt: Date.now(),
      state: { projects: [{ id: 'p', name: 'p' }], runs: [{ id: 'r', projectId: 'p', status: 'blocked', goal: 'Add a CLI', version: 1, reason }], deliveries: [], sessions: [] } });
    const [before] = strip.text.split(' · ');
    assert.match(before, /\S… [A-Z]/, strip.text);
    assert.ok(reason.startsWith(`${before.slice(0, before.indexOf('…'))} `), strip.text);
  } finally { setLocale('ko'); }
});
