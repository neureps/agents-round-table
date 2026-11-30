import test from 'node:test';
import assert from 'node:assert/strict';
import { detectLocale } from '../public/i18n/index.js';
import { terminalLanguage, systemLocale } from '../src/core/system-language.js';

test('screen language: the address, then the saved choice, then the browser language', () => {
  const browser = languages => detectLocale({ languages });
  assert.deepEqual([browser(['ko-KR']), browser(['ko']), browser(['en-US']), browser(['ja-JP', 'ko-KR']), browser([])], ['ko', 'ko', 'en', 'en', 'ko']);
  assert.equal(detectLocale({ saved: 'ko', languages: ['en-US'] }), 'ko');
  assert.equal(detectLocale({ saved: 'en', languages: ['ko-KR'] }), 'en');
  assert.equal(detectLocale({ tab: 'ko', saved: 'en', languages: ['en-US'] }), 'ko');
  assert.equal(detectLocale({ search: '?lang=en', tab: 'ko', saved: 'ko', languages: ['ko-KR'] }), 'en');
  assert.equal(detectLocale({ search: '?lang=fr', saved: 'nonsense', languages: ['en'] }), 'en');
});

test('terminal language: ROUNDTABLE_LANG, then the system locale', () => {
  const none = () => 'fr-FR';
  assert.equal(terminalLanguage({ LANG: 'ko_KR.UTF-8' }, none), 'ko');
  assert.equal(terminalLanguage({ LANG: 'en_US.UTF-8' }, none), 'en');
  assert.equal(terminalLanguage({ LC_ALL: 'ko_KR.UTF-8', LANG: 'en_US.UTF-8' }, none), 'ko');
  assert.equal(terminalLanguage({ LANG: 'en_US.UTF-8', ROUNDTABLE_LANG: 'ko' }, none), 'ko');
  assert.equal(terminalLanguage({ LANG: 'ko_KR.UTF-8', ROUNDTABLE_LANG: 'en' }, none), 'en');
  assert.equal(terminalLanguage({ LANG: 'C.UTF-8' }, () => 'ko-KR'), 'ko', 'a C locale says nothing: ask the system');
  assert.equal(systemLocale({}, none), 'fr-FR');
});
