import { m } from '../../public/i18n/index.js';
import { open, lstat, realpath } from 'node:fs/promises';
import { constants } from 'node:fs';
import path from 'node:path';
import { check, hash } from '../core/util.js';

export async function artifactBytes(run, criterion) {
  check(typeof criterion.path === 'string' && !path.isAbsolute(criterion.path), m('srvgoals.artifact.notAllowed'), 404);
  const pieces = criterion.path.split(/[\\/]/);
  check(pieces.length && pieces.every(p => p && p !== '.' && p !== '..' && !p.startsWith('.')), m('srvgoals.artifact.notAllowed'), 404);
  const root = await realpath(run.cwd), file = path.join(root, ...pieces);
  let current = root;
  for (const part of pieces) {
    current = path.join(current, part);
    const entry = await lstat(current).catch(() => null);
    check(entry && !entry.isSymbolicLink(), m('srvgoals.artifact.unverified'), 404);
  }
  const canonical = await realpath(file).catch(() => null), relative = canonical && path.relative(root, canonical);
  check(relative && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative), m('srvgoals.artifact.unverified'), 404);
  const handle = await open(canonical, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK).catch(() => null);
  check(handle, m('srvgoals.artifact.unverified'), 404);
  try {
    const info = await handle.stat();
    check(info.isFile() && info.nlink === 1 && info.size <= 2 * 1024 * 1024, m('srvgoals.artifact.sizeOrType'), 409);
    const buffer = Buffer.alloc(2 * 1024 * 1024 + 1); let length = 0;
    while (length < buffer.length) {
      const { bytesRead } = await handle.read(buffer, length, buffer.length - length, length);
      if (!bytesRead) break;
      length += bytesRead;
    }
    const bytes = buffer.subarray(0, length), proof = criterion.evidence.at(-1);
    check(bytes.length <= 2 * 1024 * 1024 && proof?.hash && hash(bytes) === proof.hash, m('srvgoals.artifact.changed'), 409);
    return bytes;
  } finally { await handle.close(); }
}
