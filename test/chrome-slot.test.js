import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, writeFile, chmod, rm, readFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { chromeDump } from './helpers/chrome-slot.js';

async function fakeChrome(t, script) {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'rt-fake-chrome-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'chrome');
  await writeFile(file, `#!/bin/sh\nCOUNT="${dir}/count"\nN=$(cat "$COUNT" 2>/dev/null || echo 0)\nN=$((N+1))\necho $N > "$COUNT"\n${script}\n`);
  await chmod(file, 0o755);
  return { file, count: async () => Number(await readFile(path.join(dir, 'count'), 'utf8')) };
}

test('chromeDump retries a dump that was taken before the page wrote its result, and returns the first complete one', async t => {
  const fake = await fakeChrome(t, 'if [ "$N" -lt 2 ]; then echo \'<pre id="result">waiting</pre>\'; else echo \'<pre id="result">{"ok":true}</pre>\'; fi');
  const out = await chromeDump(fake.file, [], { attemptMs: 5000, tries: 3 });
  assert.match(out.stdout, /\{"ok":true\}/);assert.equal(await fake.count(), 2);
});

test('chromeDump failure message carries attempt, why, elapsed time, load average, stderr tail and the dump head', async t => {
  const fake = await fakeChrome(t, 'echo \'<pre id="result">waiting</pre>\'; echo "renderer slow" >&2');
  await assert.rejects(chromeDump(fake.file, [], { attemptMs: 5000, tries: 2 }), error => {
    assert.match(error.message, /attempt 1: DOM dumped before the page finished/);assert.match(error.message, /attempt 2:/);
    assert.match(error.message, /\(\d+ms, load [\d.]+\/[\d.]+\/[\d.]+ -> [\d.]+\/[\d.]+\/[\d.]+\)/);assert.match(error.message, /stderr: renderer slow/);assert.match(error.message, /dump: <pre id="result">waiting<\/pre>/);
    return true;
  });
});

test('chromeDump does not retry an abnormal exit that would fail the same way, and reports its exit code', async t => {
  const fake = await fakeChrome(t, 'echo boom >&2; exit 7');
  await assert.rejects(chromeDump(fake.file, [], { attemptMs: 5000, tries: 3 }), /attempt 1: exit 7 .*stderr: boom/);
  assert.equal(await fake.count(), 1);
});

test('chromeDump retries a timeout (killed after attemptMs) and succeeds on the next attempt', async t => {
  const fake = await fakeChrome(t, 'if [ "$N" -lt 2 ]; then sleep 5; else echo \'<pre id="result">{"late":1}</pre>\'; fi');
  const out = await chromeDump(fake.file, [], { attemptMs: 400, tries: 3 });
  assert.match(out.stdout, /late/);assert.equal(await fake.count(), 2);
});
