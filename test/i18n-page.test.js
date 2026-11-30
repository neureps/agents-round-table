import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { CATALOGS, applyStaticText } from '../public/i18n/index.js';
import page from '../public/i18n/ko/page.js';
import { assertEnglish } from './helpers/i18n-english.js';

// index.html의 고정 문구: 한글이 든 글자와 속성은 모두 data-i18n / data-i18n-attr로 표시돼 있어야 한다.
const html = await readFile(new URL('../public/index.html', import.meta.url), 'utf8');
const HANGUL = /[가-힣]/;
const VOID = new Set(['meta', 'link', 'input', 'br', 'hr', 'img']);
const SHOWN = ['title', 'aria-label', 'placeholder', 'alt'];
// 일부러 남기는 한글(요소 이름 + 속성). meta의 apple 앱 이름은 화면에 그리는 글이 아니라 홈 화면에 추가할 때의 이름이고 applyStaticText 대상이 아니다.
const ALLOWED = ['meta[apple-mobile-web-app-title] content'];

function parse(source) {
  const root = { name: '#root', attrs: {}, children: [] }, stack = [root];
  for (const [token] of source.matchAll(/<!--[\s\S]*?-->|<[^>]*>|[^<]+/g)) {
    if (token.startsWith('<!')) continue;
    if (token.startsWith('</')) {
      // 브라우저처럼 안쪽에 안 닫힌 요소는 함께 닫는다(index.html의 #workspace는 </main>에서 닫힌다).
      const at = stack.map(e => e.name).lastIndexOf(token.slice(2, -1).trim());
      assert.ok(at > 0, token);
      stack.length = at;
    } else if (token.startsWith('<')) {
      const name = /^<([a-z0-9]+)/i.exec(token)[1];
      const attrs = Object.fromEntries([...token.slice(name.length + 1).matchAll(/\s([a-zA-Z0-9-]+)(?:="([^"]*)")?/g)].map(m => [m[1], m[2] ?? '']));
      const element = { name, attrs, children: [] };
      stack.at(-1).children.push(element);
      if (!VOID.has(name) && !token.endsWith('/>')) stack.push(element);
    } else stack.at(-1).children.push(token);
  }
  return root;
}
const elements = node => node.children.filter(c => typeof c !== 'string').flatMap(c => [c, ...elements(c)]);
const pairs = el => Object.fromEntries((el.attrs['data-i18n-attr'] || '').split(';').filter(Boolean).map(p => p.split(':').map(x => x.trim())));

test('every Korean text and shown attribute in index.html has a data-i18n key', () => {
  const missing = [];
  for (const el of elements(parse(html)).filter(e => !e.attrs.lang || e.name === 'html')) {      // lang이 붙은 항목은 언어의 자기 이름(「한국어」「English」)이다
    for (const text of el.children.filter(c => typeof c === 'string' && HANGUL.test(c))) if (!el.attrs['data-i18n']) missing.push(`<${el.name} ${el.attrs.id || ''}> ${text.trim()}`);
    for (const [name, value] of Object.entries(el.attrs)) {
      if (!HANGUL.test(value) || (SHOWN.includes(name) && pairs(el)[name])) continue;
      const label = `${el.name}[${el.attrs.name || el.attrs.id || ''}] ${name}`;
      if (!ALLOWED.includes(label)) missing.push(`${label}: ${value}`);
    }
  }
  assert.deepEqual(missing, []);
});

test('data-i18n sits only on elements whose single content is that text, so replacing the text drops no child', () => {
  for (const el of elements(parse(html)).filter(e => e.attrs['data-i18n'])) {
    assert.ok(el.children.length === 1 && typeof el.children[0] === 'string', el.attrs['data-i18n']);
  }
});

test('page keys and index.html match both ways, and each pair names an attribute the element has', () => {
  const used = new Set();
  for (const el of elements(parse(html))) {
    const text = el.attrs['data-i18n'];
    if (text) { used.add(text); if (text.startsWith('page.')) assert.equal(el.children[0], page[text], text); }
    for (const [name, key] of Object.entries(pairs(el))) {
      used.add(key);
      assert.ok(name in el.attrs, `${name} ${key}`);
      if (key.startsWith('page.')) assert.equal(el.attrs[name], page[key], key);
    }
  }
  assert.deepEqual([...used].filter(key => !(key in CATALOGS.ko)), []);
  assert.deepEqual(Object.keys(page).filter(key => !used.has(key)), []);
});

test('index.html shows no Korean once the static texts are applied in English', () => {
  const render = () => {
    const tree = parse(html), all = elements(tree);
    const nodes = all.map(el => ({
      el, dataset: { i18n: el.attrs['data-i18n'], i18nAttr: el.attrs['data-i18n-attr'] },
      set textContent(value) { el.children = [String(value)]; },
      setAttribute(name, value) { el.attrs[name] = String(value); },
    }));
    const before = globalThis.document;
    globalThis.document = { documentElement: {} };
    try {
      applyStaticText({ querySelectorAll: selector => nodes.filter(n => n.el.attrs[selector.slice(1, -1)] !== undefined) });
    } finally { globalThis.document = before; }
    const draw = node => typeof node === 'string' ? node : node.attrs.lang && node.name !== 'html' ? ''      // 언어의 자기 이름
      : `<${node.name} ${SHOWN.filter(a => a in node.attrs).map(a => `${a}="${node.attrs[a]}"`).join(' ')}>${node.children.map(draw).join('')}</${node.name}>`;
    return tree.children.map(draw).join('');
  };
  assertEnglish(render, /프로그램 종료/);
});
