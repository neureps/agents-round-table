import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';

const read = file => readFile(new URL(`../public/${file}`, import.meta.url), 'utf8');

test('the sidebar menu button exists in the page, is hidden on wide screens and shown in the 720px mobile block', async () => {
  const [html, css, app] = await Promise.all([read('index.html'), read('style.css'), read('app.js')]);
  assert.match(html, /<button id="menu-toggle"[^>]*aria-expanded="false"[^>]*aria-controls="sidebar"/);
  assert.match(html, /<aside class="sidebar" id="sidebar">/);
  assert.match(css, /^\.menu-toggle\{display:none\}$/m, 'hidden by default so wide screens look the same');
  const mobile = css.slice(css.indexOf('@media (max-width:720px)'));
  assert.ok(mobile.length > 100, 'the mobile block exists');
  for (const rule of ['.menu-toggle{', 'body.menu-open .sidebar', 'main{margin-left:0}', 'min-height:44px', 'font-size:16px', 'dialog{width:calc(100vw - 24px)'])
    assert.ok(mobile.includes(rule), `the mobile block has ${rule}`);
  const base = css.slice(0, css.indexOf('@media (max-width:720px)'));
  assert.ok(!base.includes('body.menu-open'), 'the open state only exists inside the mobile block');
  assert.match(app, /classList\.toggle\('menu-open',open\)/);
  assert.match(app, /event\.key==='Escape'/);
});

test('the mobile block changes layout only: no rule outside it targets the menu and every new selector sits inside the media query', async () => {
  const css = await read('style.css');
  const start = css.indexOf('@media (max-width:720px)');
  const before = css.slice(0, start);
  assert.equal(before.includes('menu-toggle') ? before.match(/menu-toggle/g).length : 0, 1, 'one base rule hides the button');
  assert.equal((css.match(/@media \(max-width:720px\)/g) || []).length, 1);
});
