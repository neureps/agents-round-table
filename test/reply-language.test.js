import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, realpath } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { Store } from '../src/core/store.js';
import { Engine } from '../src/engine.js';
import { CliAdapters } from '../src/agents/adapters.js';
import { ENGLISH_REPLY_RULE, withReplyLanguage } from '../src/core/reply-language.js';
import { parseReplySummary } from '../src/goals/reply-summary.js';
import { nextActions, renderSummaryBlock } from '../public/views/reply-summary.js';
import { setLocale } from '../public/i18n/index.js';
import { projectSummary } from '../src/web/state-summary.js';

// 보내는 요청의 스냅샷(가짜 자료). 한국어 프로젝트는 에이전트가 받는 글이 한 글자도 달라지지 않는다.
async function world(t) {
  const sent = [];
  const adapters = new CliAdapters();
  adapters.deliver = async (_session, delivery) => { sent.push(delivery); return { status: 'succeeded', result: 'ok' }; };
  const store = new Store(), engine = new Engine(store, { adapters });
  t.after(async () => { await engine.shutdown(); store.close(); });
  const cwd = await realpath(await mkdtemp(path.join(os.tmpdir(), 'rt-lang-')));
  const session = await engine.createSession({ provider: 'claude', cwd, mode: 'read-only', name: 'lead', role: 'coordinator' });
  return { engine, store, session, sent };
}

test('a Korean project sends exactly the stored request; an English project adds only the reply language block', async t => {
  const w = await world(t);
  const korean = w.engine.createProject({ name: '한국어 프로젝트' }), english = w.engine.createProject({ name: 'English project', currentLocale: 'en' });
  assert.deepEqual([korean.language, english.language], [undefined, 'en']);
  const body = '[Agent Roundtable · 접수 질문]\n요청을 읽고 JSON 하나만 답하세요.';
  for (const projectId of [korean.id, english.id]) await w.engine.deliverAgent(w.session, { id: projectId + 'd', kind: 'intake', projectId, body, sessionId: w.session.id }, {});
  assert.equal(w.sent[0].body, body);
  assert.equal(w.sent[1].body, body + ENGLISH_REPLY_RULE);
  const run = { id: 'r1', projectId: english.id };w.store.put('runs', run);
  assert.equal(withReplyLanguage(w.store, { runId: 'r1', body: 'x' }).body, 'x' + ENGLISH_REPLY_RULE, 'goal deliveries find the project through the goal');
  const same = { projectId: english.id, body: 'x' + ENGLISH_REPLY_RULE };
  assert.equal(withReplyLanguage(w.store, same), same, 'never twice');
  for (const delivery of [{ body: 'x' }, { projectId: korean.id, body: 'x' }, { projectId: 'none', body: 'x' }]) assert.equal(withReplyLanguage(w.store, delivery), delivery);
});

test('the reply language can be changed on the project and applies to later requests only', async t => {
  const w = await world(t), project = w.engine.createProject({ name: 'p' });
  assert.equal(w.engine.setProjectLanguage(project.id, { language: 'en' }).language, 'en');
  assert.equal(w.engine.setProjectLanguage(project.id, { language: 'ko' }).language, undefined);
  assert.throws(() => w.engine.setProjectLanguage(project.id, { language: 'fr' }), /ko나 en/);
  assert.throws(() => w.engine.setProjectLanguage('none', { language: 'en' }), /찾을 수 없/);
  const intake = w.engine.startIntakeSetup({ requirement: 'Build a todo CLI', currentLocale: 'en' });
  assert.equal(intake.language, 'en');
  assert.equal(projectSummary(intake).language, 'en', 'the project screen gets the language, so the switch shows the right state');
  assert.match(intake.name, /^New project · /);
  assert.match(w.engine.startIntakeSetup({ requirement: '할 일 도구' }).name, /^새 프로젝트 · /);
});

test('English summary lines are read into the same stored values and shown in the screen language', () => {
  const summary = parseReplySummary('Conclusion: fixed the bug\nNext: please review and approve\nStatus: Partly done\nmore');
  assert.deepEqual(summary, { conclusion: 'fixed the bug', next: 'please review and approve', state: '부분 완료' });
  assert.equal(parseReplySummary('결론: a\n상태: 완료').state, '완료');
  assert.equal(parseReplySummary('Status: Blocked.').state, '막힘');
  setLocale('en');
  try {
    assert.match(renderSummaryBlock(summary), /badge wait">Partly done</);
    assert.ok(nextActions(summary.next).length === 1);
    assert.equal(nextActions('allow network access to review').length, 0, 'no button that leads to granting access');
  } finally { setLocale('ko'); }
});
