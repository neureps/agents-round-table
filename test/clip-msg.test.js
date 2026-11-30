import test from 'node:test';
import assert from 'node:assert/strict';
import { Store } from '../src/core/store.js';
import { Engine } from '../src/engine.js';
import { clipKeep } from '../src/core/clip-msg.js';
import { localizeResponse } from '../public/shared/localize.js';
import { setLocale, m } from '../public/i18n/index.js';

// 영어 화면에서 길어서 잘린 카드 문장이 한국어로 남던 결함: 잘려도 키를 함께 보낸다.
const long = 'This goal publishes files outside this computer with git push. The repository address and the needed permissions are still missing, so you need to decide.';
const shownIn = (locale, row) => { setLocale(locale);try { return localizeResponse(structuredClone(JSON.parse(JSON.stringify(row)))); } finally { setLocale('ko'); } };

test('a clipped card sentence reads in the screen language and the Korean text is unchanged', () => {
  const msg = m('srvcards.hard.summary', '2. Commit and push the slug tool', long), cut = String(msg).slice(0, 160);
  const kept = clipKeep(cut, msg);
  assert.equal(String(kept), cut);
  const row = { summary: String(kept), summaryMsg: kept };
  assert.equal(shownIn('ko', row).summary, cut);
  const english = shownIn('en', row).summary;
  assert.doesNotMatch(english, /[가-힣]/);
  assert.match(english, /Commit and push the slug tool.*git push/);
});

test('text that is not a front cut of the sentence, or holds a secret, gets no key', () => {
  const msg = m('srvcards.hard.summary', 'title', long);
  assert.equal(clipKeep('다른 글', msg), '다른 글');
  const secret = m('srvcards.hard.summary', 'title', `token=ghp_${'a'.repeat(36)} ${long}`);
  assert.equal(typeof clipKeep(String(secret).slice(0, 20), secret), 'string');
});

test('the decision inbox row for a long chat instruction reads in English', async t => {
  const store = new Store(), engine = new Engine(store);
  t.after(async () => { await engine.shutdown(); store.close(); });
  const project = engine.createProject({ name: 'p', currentLocale: 'en' });
  const summaryMsg = m('srvcards.action.accessSummary', 1, m('srvcards.clip', m('srvcards.dot', m('srvcards.hard.heldPlan'), m('srvcards.hard.heldPlan'))), '', '');
  store.put('meta', { id: 'chat-action:x:0', kind: 'chat-action', projectId: project.id, n: 0, type: 'request_access', status: 'pending_click', summary: String(summaryMsg), summaryMsg, userText: 'go', args: { needs: [{ kind: 'shell', value: 'workFolder' }] }, at: 1 });
  const [item] = shownIn('en', engine.chatActionItems());
  assert.doesNotMatch(item.summary, /[가-힣]/, item.summary);
});
