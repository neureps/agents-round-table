import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { VERSION } from '../src/core/version.js';

test('the product version comes from package.json and the sidebar footer shows its major and minor number', async () => {
  const pkg = JSON.parse(await readFile(new URL('../package.json', import.meta.url), 'utf8'));
  assert.equal(VERSION, pkg.version);
  const [major, minor] = VERSION.split('.');
  const html = await readFile(new URL('../public/index.html', import.meta.url), 'utf8');
  assert.ok(html.includes(`<small>v${major}.${minor}</small>`), 'the footer text and package.json agree');
});
