import test from 'node:test';
import assert from 'node:assert/strict';
import { readdir, readFile } from 'node:fs/promises';
import path from 'node:path';
import { esc } from '../public/shared/esc.js';
import * as format from '../public/shared/format.js';

test('esc: one implementation in public/shared/esc.js, no view defines its own copy', async () => {
  assert.equal(esc(`<a href="x">'&'</a>`), '&lt;a href=&quot;x&quot;&gt;&#39;&amp;&#39;&lt;/a&gt;');assert.equal(esc(null), '');assert.equal(esc(5), '5');
  assert.equal(format.esc, esc, 'format.js re-exports the same function');
  const walk = async dir => (await Promise.all((await readdir(dir, { withFileTypes: true })).map(e => e.isDirectory() ? walk(path.join(dir, e.name)) : e.name.endsWith('.js') ? [path.join(dir, e.name)] : []))).flat();
  const copies = [];
  for (const file of await walk('public')) {
    if (file === path.join('public', 'shared', 'esc.js')) continue;
    if (/replace\(\/\[&<>"'\]\/g/.test(await readFile(file, 'utf8'))) copies.push(file);
  }
  assert.deepEqual(copies, [], 'files with their own escape implementation');
});
