import test from 'node:test';
import assert from 'node:assert/strict';
import { normalizeNeeds, needsGap, codexIgnores } from '../src/goals/quiet/needs.js';
import { chatActions } from '../src/goals/chat/actions.js';
import { renderChatActions } from '../public/views/render-project-chat.js';

const who = provider => ({ provider });
const project = worker => ({ id: 'p', roles: { preset: 'lead', lead: who('claude'), worker: who(worker), reviewer: who('claude') }, autonomyPolicy: { folder: '/w' } });
const asked = [{ kind: 'safeCommand', value: 'node --test' }, { kind: 'allowedCommand', value: 'node bin/url-check.js --strict urls.txt' }];

test('105: with a Codex worker, command permissions are only a note: no gap, no allow card, no failure card', () => {
  assert.ok(needsGap(project('codex'), asked).every(n => codexIgnores(project('codex'), n)));
  assert.ok(!asked.some(n => codexIgnores(project('claude'), n)), 'unchanged for a Claude worker');
  assert.equal(codexIgnores(project('codex'), { kind: 'allowedCommand', value: 'git push origin main' }), false, 'a hard stop is still explained');
  assert.equal(codexIgnores(project('codex'), { kind: 'readFolder', value: '/data' }), false);
  const verdict = chatActions.checkChatAction.call({}, project('codex'), { type: 'request_access' }, { needs: asked }, []);
  assert.match(verdict.note, /Codex는 명령을 따로 허용하지 않습니다/);assert.equal(verdict.error, undefined);
  const html = renderChatActions([{ id: 'a', status: 'noted', summary: verdict.note }]);
  assert.match(html, /참고/);assert.doesNotMatch(html, /data-chat-action-apply/);
  const row = { id: 'r', projectId: 'p', type: 'request_access', status: 'pending_click', summary: 's', args: { needs: asked } };
  assert.deepEqual(chatActions.chatActionItems.call({ store: { where: () => [row], peek: () => project('codex') } }), [], 'an already open card is withdrawn');
});

test('106: a Korean aside after a command becomes its note; the command itself is kept', () => {
  assert.deepEqual(normalizeNeeds([{ kind: 'safeCommand', value: 'node --test (작업 폴더 안 로컬 테스트, 네트워크 없음)' }]), [{ kind: 'safeCommand', value: 'node --test', note: '작업 폴더 안 로컬 테스트, 네트워크 없음' }]);
  assert.equal(normalizeNeeds([{ kind: 'allowedCommand', value: '/usr/bin/grep -E (a|b) <read>' }])[0].value, '/usr/bin/grep -E (a|b) <read>');
});
