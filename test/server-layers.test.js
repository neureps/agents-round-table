import test from 'node:test';
import assert from 'node:assert/strict';
import { readdir, readFile } from 'node:fs/promises';
import path from 'node:path';

const walk = async dir => (await Promise.all((await readdir(dir, { withFileTypes: true })).map(e => e.isDirectory() ? walk(path.join(dir, e.name)) : e.name.endsWith('.js') ? [path.join(dir, e.name)] : []))).flat();
async function graphOf() {
  const files = await walk('src'), known = new Set(files), graph = new Map();
  for (const file of files) {
    const text = await readFile(file, 'utf8'), edges = new Set();
    for (const match of text.matchAll(/(?:\bfrom\s*|\bimport\s*\(?\s*)["'](\.[^"']+)["']/g)) { const target = path.normalize(path.join(path.dirname(file), match[1]));if (known.has(target)) edges.add(target); }
    graph.set(file, [...edges]);
  }
  return { files, graph };
}

test('server imports: no cycles under src/', async () => {
  const { files, graph } = await graphOf();
  const index = new Map(), low = new Map(), stack = [], on = new Set(), cycles = [];
  const visit = v => {
    index.set(v, index.size);low.set(v, index.get(v));stack.push(v);on.add(v);
    for (const w of graph.get(v)) { if (!index.has(w)) { visit(w);low.set(v, Math.min(low.get(v), low.get(w))); } else if (on.has(w)) low.set(v, Math.min(low.get(v), index.get(w))); }
    if (low.get(v) === index.get(v)) { const group = [];let w;do { w = stack.pop();on.delete(w);group.push(w); } while (w !== v);if (group.length > 1) cycles.push(group); }
  };
  for (const file of files) if (!index.has(file)) visit(file);
  assert.deepEqual(cycles, []);
});

test('server layers: core/ imports only core/ (the store no longer knows goals or agents)', async () => {
  const { graph } = await graphOf();
  const bad = [];
  for (const [file, edges] of graph) if (file.startsWith(path.join('src', 'core') + path.sep)) for (const target of edges) if (!target.startsWith(path.join('src', 'core') + path.sep)) bad.push(`${file} -> ${target}`);
  assert.deepEqual(bad, []);
});
