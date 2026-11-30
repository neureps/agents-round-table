import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile, readFile, readdir, stat, symlink, chmod, rm, realpath } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { readPrivateFile, checkPrivateFile, readPrivateFileSync, writePrivateFile, writePrivateFileSync, checkPrivateDirectory } from '../src/core/private-files.js';

async function folder(t) {
  const dir = await realpath(await mkdtemp(path.join(os.tmpdir(), 'roundtable-private-')));
  t.after(() => rm(dir, { recursive: true, force: true }));
  return dir;
}
const make = async (dir, name, content, mode = 0o600) => { const file = path.join(dir, name); await writeFile(file, content); await chmod(file, mode); return file; };

test('reading needs the owner, an exact 0600, a regular file, no symlink, an absolute path and a size within the limit — async and sync alike', async t => {
  const dir = await folder(t), good = await make(dir, 'good.json', '{"a":1}');
  for (const read of [file => readPrivateFile(file), async file => readPrivateFileSync(file)]) {
    const result = await read(good);assert.equal(result.text, '{"a":1}');assert.equal(result.buffer.length, 7);assert.equal(result.stat.size, 7);
    for (const mode of [0o644, 0o640, 0o604, 0o660, 0o666, 0o400, 0o700]) await assert.rejects(read(await make(dir, `m${mode}`, 'x', mode)), /0600/, `mode ${mode.toString(8)}`);
    const link = path.join(dir, 'link.json');await symlink(good, link);await assert.rejects(read(link), /심볼릭 링크/);
    await assert.rejects(read(dir), error => error.status === 403 || error.code === 'EISDIR');
    await assert.rejects(read('relative.json'), /절대 경로/);await assert.rejects(read(path.join(dir, 'missing.json')), error => error.code === 'ENOENT');
    await rm(link);for (const name of await readdir(dir)) if (name.startsWith('m')) await rm(path.join(dir, name));
  }
  const big = await make(dir, 'big.json', 'x'.repeat(65537));
  await assert.rejects(readPrivateFile(big), /너무 큽니다\(64KiB 초과\)/);await assert.rejects(async () => readPrivateFileSync(big), /너무 큽니다/);
  assert.equal((await readPrivateFile(big, { maxBytes: 1048576 })).buffer.length, 65537, 'the limit is chosen by the caller');
  await assert.rejects(readPrivateFile(await make(dir, 'edge.json', 'x'.repeat(11)), { maxBytes: 10 }), /너무 큽니다\(10바이트 초과\)/);
  assert.equal((await readPrivateFile(await make(dir, 'edge2.json', 'x'.repeat(10)), { maxBytes: 10 })).buffer.length, 10, 'exactly the limit is fine');
});

test('checkPrivateFile applies the same checks without reading the content', async t => {
  const dir = await folder(t), key = await make(dir, 'key.pem', 'KEY');
  assert.equal((await checkPrivateFile(key)).size, 3);
  await chmod(key, 0o640);await assert.rejects(checkPrivateFile(key), /0600/);await assert.rejects(checkPrivateFile(key, { maxBytes: 2, privateOnly: false }), /너무 큽니다/);
  const link = path.join(dir, 'key-link.pem');await symlink(key, link);await assert.rejects(checkPrivateFile(link, { privateOnly: false }), /심볼릭 링크/);
});

test('privateOnly:false (certificates) skips only the permission check, never the owner, file type, symlink or size checks', async t => {
  const dir = await folder(t), cert = await make(dir, 'cert.pem', 'CERT', 0o644);
  assert.equal((await readPrivateFile(cert, { privateOnly: false })).text, 'CERT');assert.equal(readPrivateFileSync(cert, { privateOnly: false }).text, 'CERT');
  await assert.rejects(readPrivateFile(cert), /0600/);
  const link = path.join(dir, 'cert-link.pem');await symlink(cert, link);await assert.rejects(readPrivateFile(link, { privateOnly: false }), /심볼릭 링크/);
  await assert.rejects(readPrivateFile(cert, { privateOnly: false, maxBytes: 2 }), /너무 큽니다/);await assert.rejects(readPrivateFile(dir, { privateOnly: false }), () => true);
});

test('writing is atomic and private: 0600, a new file (rename), no temporary left, content kinds, indent, failure keeps the original', async t => {
  const dir = await folder(t), file = path.join(dir, 'state.json');
  for (const [write, label] of [[writePrivateFile, 'async'], [async (...a) => writePrivateFileSync(...a), 'sync']]) {
    await write(file, { a: 1 });assert.equal(await readFile(file, 'utf8'), '{"a":1}', label);assert.equal((await stat(file)).mode & 0o777, 0o600, label);
    const before = (await stat(file)).ino;await write(file, { a: 2 }, { indent: 2 });assert.equal(await readFile(file, 'utf8'), '{\n  "a": 2\n}\n', label);assert.notEqual((await stat(file)).ino, before, `${label}: replaced by rename`);
    await write(file, 'plain text');assert.equal(await readFile(file, 'utf8'), 'plain text');await write(file, Buffer.from([1, 2, 3]));assert.deepEqual([...await readFile(file)], [1, 2, 3]);
    assert.deepEqual(await readdir(dir), ['state.json'], `${label}: no temporary file is left`);
    await chmod(file, 0o644);await write(file, { ok: true });assert.equal((await stat(file)).mode & 0o777, 0o600, `${label}: a loose file is replaced by a 0600 one`);
    await assert.rejects(write(path.join(dir, 'missing-folder', 'x.json'), {}), error => error.code === 'ENOENT');
    await assert.rejects(write('relative.json', {}), /절대 경로/);assert.equal(await readFile(file, 'utf8'), '{"ok":true}', `${label}: the original stays`);
  }
  assert.deepEqual(await readdir(dir), ['state.json']);
  assert.equal((await readPrivateFile(file)).text, '{"ok":true}', 'what was written can be read back by the same checks');
  const target = await make(dir, 'target.json', 'keep'), link = path.join(dir, 'link.json');await symlink(target, link);
  await writePrivateFile(link, 'new');assert.equal(await readFile(target, 'utf8'), 'keep', 'a symlink at the destination is replaced, its target is never written through');
});

test('a settings folder must be the owner’s own real directory without group or other access', async t => {
  const dir = await folder(t), sub = path.join(dir, 'auth');await mkdir(sub, { mode: 0o700 });await chmod(sub, 0o700);
  await checkPrivateDirectory(sub);
  for (const mode of [0o755, 0o750, 0o705, 0o770]) { await chmod(sub, mode);await assert.rejects(checkPrivateDirectory(sub), /0700/, mode.toString(8)); }
  await chmod(sub, 0o700);const link = path.join(dir, 'auth-link');await symlink(sub, link);await assert.rejects(checkPrivateDirectory(link), /일반 디렉터리/);
  await assert.rejects(checkPrivateDirectory(await make(dir, 'file', 'x')), /일반 디렉터리/);await assert.rejects(checkPrivateDirectory(path.join(dir, 'missing')), error => error.code === 'ENOENT');
});
