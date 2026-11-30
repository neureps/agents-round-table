import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { renderIdeExplorer } from '../public/views/render-ide-shell.js';
import { setLocale } from '../public/i18n/index.js';

// 화면의 작은 머리글(eyebrow)은 한국어 화면에서 한국어이고, 영어 화면은 대문자 영어 그대로다.
const html = readFileSync(new URL('../public/index.html', import.meta.url), 'utf8');
test('every static small heading has a catalog key and Korean text', () => {
  const found = [...html.matchAll(/class="eyebrow"([^>]*)>([^<]*)</g)];
  assert.ok(found.length >= 10);
  for (const [, attrs, text] of found) {
    assert.match(attrs, /data-i18n="/, text);
    assert.match(text, /[가-힣]/, text);
    assert.doesNotMatch(text.replace('AI', ''), /[A-Z]{3,}/, text);
  }
});
test('the IDE workspace heading follows the screen language', () => {
  assert.match(renderIdeExplorer({}, {}), /<span>워크스페이스<\/span>/);
  setLocale('en');
  try { assert.match(renderIdeExplorer({}, {}), /<span>WORKSPACE<\/span>/); } finally { setLocale('ko'); }
});
