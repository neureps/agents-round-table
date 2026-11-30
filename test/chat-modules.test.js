import test from 'node:test';
import assert from 'node:assert/strict';
import { projectChat } from '../src/goals/project-chat.js';
import { chatBinding } from '../src/goals/chat/binding.js';
import { chatSend } from '../src/goals/chat/send.js';
import { chatView } from '../src/goals/chat/view.js';
import { chatSession } from '../src/goals/chat/session.js';
import { chatActions } from '../src/goals/chat/actions.js';
import { chatProactive } from '../src/goals/chat/proactive.js';
import { chatBundleEnrich } from '../src/goals/chat/bundle-enrich.js';
import { chatInstructionCheck } from '../src/goals/chat/instruction-check.js';

test('chat modules: the assembled mixin has every method once and the engine still sees the same method names', () => {
  const all = [chatBinding, chatSend, chatView, chatSession, chatActions, chatProactive, chatBundleEnrich, chatInstructionCheck].flatMap(part => Object.keys(part));
  assert.equal(new Set(all).size, all.length);assert.deepEqual(Object.keys(projectChat).sort(), [...all].sort());
  assert.deepEqual([...all].sort(), ['answerChatAction', 'answerChatActionItem', 'answerChatFail', 'applyChatAction', 'buildBundle', 'bundleItems', 'bundleTrigger', 'cancelChatAction', 'chatActionAlreadyDone', 'chatActionItems', 'chatActionsOf', 'chatActionsTick', 'chatAutoResend', 'chatBindingCurrent', 'chatBindingFailure', 'chatBundleEnrichTick', 'chatBundleHeld', 'chatBundleRequest', 'chatBundlesOf', 'chatDecisionList', 'chatFailItems', 'chatFailedActions', 'chatInstructionCheckTick', 'chatNotesOf', 'chatOpenItems', 'chatProactiveTick', 'chatReadScope', 'chatRefreshInstance', 'chatRoleFingerprint', 'chatSessionIdFor', 'chatSessionPreparing', 'chatStreamCheck', 'checkChatAction', 'checkInstruction', 'closeProjectChatUncertain', 'detectGoalEnds', 'dispatchProjectChat', 'drainProjectChatQueue', 'enrichBundle', 'ensureChatSession', 'projectChatView', 'recordChatAction', 'registerChatActions', 'resolveProjectChatTarget', 'sendProjectChat', 'tryChatAction', 'writeBundle']);
});
