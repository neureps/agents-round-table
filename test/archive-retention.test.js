import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile, readdir, symlink, readFile, rm, utimes } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { selectBackups, selectReleases, runRetention, treeManifest, sameManifest, datarefPath } from '../scripts/archive-retention.mjs';

// 배포 뒤 보관: 최근 5회분만 내장에 두고 나머지는 외장으로 「복사 → 대조 → (지시가 있을 때만) 내장 삭제」. 실행 중 release·방금 만든 백업·모르는 이름은 옮기지 않는다.
const pair = (hash, at) => [`pre-${hash}-${at}.sqlite`, `pre-${hash}-${at}.journal-history`];
test('backup selection: groups by deploy hash (before/after pair = one deploy), keeps the newest five, never moves protected names or unknown names', () => {
  const names = [...pair('aaaaaaa', '20261120-100000'), ...pair('aaaaaaa', '20261120-100005'), ...pair('bbbbbbb', '20261121-100000'), ...pair('ccccccc', '20261122-100000'), ...pair('ddddddd', '20261123-100000'),
    ...pair('eeeeeee', '20261124-100000'), ...pair('fffffff', '20261124-110000'), ...pair('1111111', '20261124-120000'), 'before-recovery-x', 'notes.txt'];
  const r = selectBackups(names, { keep: 5 });
  assert.deepEqual(r.move, [...pair('aaaaaaa', '20261120-100000'), ...pair('aaaaaaa', '20261120-100005'), ...pair('bbbbbbb', '20261121-100000')].sort(), 'the three oldest deploys... (a and b), a pair counted once');
  assert.deepEqual(r.unknown, ['before-recovery-x', 'notes.txt'], 'unknown names stay unless legacy is included');
  assert.equal(r.keep.length, 10, 'five deploys x two files');
  assert.ok(!r.move.some(n => n.includes('ccccccc') || n.includes('1111111')));
  const withLegacy = selectBackups(names, { keep: 5, includeLegacy: true });
  assert.ok(withLegacy.move.includes('before-recovery-x') && withLegacy.move.includes('notes.txt') && withLegacy.unknown.length === 0);
  const protectedRun = selectBackups(names, { keep: 1, protect: pair('aaaaaaa', '20261120-100005') });
  assert.ok(!protectedRun.move.some(n => n.includes('aaaaaaa')), 'a protected name holds its whole deploy');
});
test('release selection: keeps the newest five by time, never the running folder (even when old) or protected ones; unknown names stay', () => {
  const e = (name, mtimeMs, real = `/r/${name}`) => ({ name, mtimeMs, real });
  const entries = [e('release-aaaaaaa-old', 1), e('release-bbbbbbb-b', 2), e('release-ccccccc-c', 3), e('release-ddddddd-d', 4), e('release-eeeeeee-e', 5), e('release-fffffff-f', 6), e('release-1111111-g', 7), e('scratch-dir', 0)];
  const r = selectReleases(entries, { keep: 5, running: ['/r/release-bbbbbbb-b'] });
  assert.deepEqual(r.move, ['release-aaaaaaa-old'], 'the running old folder is kept even though it is outside the newest five');
  assert.ok(r.keep.includes('release-bbbbbbb-b') && r.keep.includes('scratch-dir'));
  assert.deepEqual(r.unknown, ['scratch-dir']);
  assert.deepEqual(selectReleases(entries, { keep: 5, protect: ['release-aaaaaaa-old'], running: [] }).move, ['release-bbbbbbb-b'], 'protect holds the oldest and the next oldest moves');
});
async function world(t) {
  const base = await mkdtemp(path.join(os.tmpdir(), 'rt-archive-')), data = path.join(base, 'data'), rel = path.join(base, 'releases'), ext = path.join(base, 'ext');
  t.after(() => rm(base, { recursive: true, force: true }));
  await mkdir(path.join(data, 'backups'), { recursive: true });await mkdir(rel);await mkdir(path.join(ext, 'b'), { recursive: true });await mkdir(path.join(ext, 'r'), { recursive: true });
  return { base, data, rel, ext, backups: path.join(data, 'backups') };
}
async function fill(w) {
  for (const [i, hash] of ['aaaaaaa', 'bbbbbbb', 'ccccccc', 'ddddddd'].entries()) for (const [j, at] of [`2026112${i}-100000`, `2026112${i}-100005`].entries()) {
    const [db, dir] = pair(hash, at);
    await writeFile(path.join(w.backups, db), `db ${hash} ${at}`);await mkdir(path.join(w.backups, dir, 'proj'), { recursive: true });await writeFile(path.join(w.backups, dir, 'proj', 'j.json'), `journal ${j}`);
  }
  for (const [i, name] of ['release-aaaaaaa-one', 'release-bbbbbbb-two', 'release-ccccccc-three'].entries()) {
    await mkdir(path.join(w.rel, name, 'src'), { recursive: true });await writeFile(path.join(w.rel, name, 'src', 'a.js'), `code ${i}`);await symlink('src/a.js', path.join(w.rel, name, 'link.js'));
    const time = new Date(1_700_000_000_000 + i * 1000);await utimes(path.join(w.rel, name), time, time);
  }
}
test('archive run: copy and byte-level comparison first, nothing deleted without --delete; the manifest and README are written; a dry run changes nothing', async t => {
  const w = await world(t);await fill(w);
  const opts = { dataDir: w.data, releasesDir: w.rel, keep: 2, running: [], destBackups: path.join(w.ext, 'b'), destReleases: path.join(w.ext, 'r') };
  const dry = await runRetention({ ...opts, dryRun: true });
  assert.equal(dry.backups.wouldMove.length, 8, 'two oldest deploys x (two snapshots x two files)');assert.deepEqual(await readdir(path.join(w.ext, 'b')), [], 'a dry run copies nothing');
  const first = await runRetention(opts);
  assert.equal(first.backups.moved, 8);assert.equal(first.backups.failed.length, 0);assert.equal(first.releases.moved, 1);
  assert.equal((await readdir(w.backups)).length, 16, 'nothing deleted yet: all 16 entries are still inside');
  const batch = first.backups.batch, sums = await readFile(path.join(batch, 'SHA256SUMS'), 'utf8'), readme = await readFile(path.join(batch, 'README.md'), 'utf8');
  assert.match(sums, /^[0-9a-f]{64}  pre-aaaaaaa-/m);assert.match(readme, /shasum -a 256 -c SHA256SUMS/);assert.match(readme, /원래 위치/);assert.match(readme, new RegExp(w.backups.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')));
  for (const name of (await readdir(batch)).filter(n => n.startsWith('pre-'))) assert.ok(sameManifest(await treeManifest(path.join(w.backups, name)), await treeManifest(path.join(batch, name))), name);
  const relBatch = first.releases.batch;assert.ok(sameManifest(await treeManifest(path.join(w.rel, 'release-aaaaaaa-one')), await treeManifest(path.join(relBatch, 'release-aaaaaaa-one'))), 'the symlink is copied as a link');
});
test('archive run with --delete removes only what was verified; the newest kept ones, the running release and a protected backup are untouched; an existing destination is never overwritten', async t => {
  const w = await world(t);await fill(w);
  const running = [path.join(w.rel, 'release-aaaaaaa-one')];
  const out = await runRetention({ dataDir: w.data, releasesDir: w.rel, keep: 1, protect: pair('aaaaaaa', '20261120-100005'), running, doDelete: true, destBackups: path.join(w.ext, 'b'), destReleases: path.join(w.ext, 'r') });
  const left = await readdir(w.backups);
  assert.ok(left.some(n => n.includes('aaaaaaa')) && left.some(n => n.includes('ddddddd')), 'protected and newest stay');
  assert.ok(!left.some(n => n.includes('bbbbbbb') || n.includes('ccccccc')), 'verified older deploys are gone from the inside');
  assert.equal(out.backups.deleted, 8);
  const relLeft = await readdir(w.rel);
  assert.ok(relLeft.includes('release-aaaaaaa-one'), 'the running release stays although it is the oldest');assert.ok(relLeft.includes('release-ccccccc-three') && !relLeft.includes('release-bbbbbbb-two'));
  // a second run with the same rules has nothing left to move
  const again = await runRetention({ dataDir: w.data, releasesDir: w.rel, keep: 1, protect: pair('aaaaaaa', '20261120-100005'), running, doDelete: true, destBackups: path.join(w.ext, 'b'), destReleases: path.join(w.ext, 'r') });
  assert.equal(again.backups.moved, 0, 'nothing left to move');
});
test('a release folder named with a full commit hash is selected like a short one', () => {
  const e = (name, mtimeMs) => ({ name, mtimeMs, real: `/r/${name}` });
  const full = `release-${'a'.repeat(40)}-old`;
  const r = selectReleases([e(full, 1), e('release-bbbbbbb-b', 2)], { keep: 1, running: [] });
  assert.deepEqual(r.move, [full]);assert.deepEqual(r.unknown, []);
});
test('no disk, no move: when the archive location cannot be resolved nothing is copied or deleted and a warning is returned', async t => {
  const w = await world(t);await fill(w);
  const out = await runRetention({ dataDir: w.data, releasesDir: w.rel, keep: 1, running: [], doDelete: true, backupsName: 'agent-roundtable.backup.nonexistent-test-name', releasesName: 'agent-roundtable.backup.nonexistent-test-name' });
  assert.ok(out.warnings.length >= 1);assert.equal(out.backups.skipped, true);assert.equal((await readdir(w.backups)).length, 16);assert.equal((await readdir(w.rel)).length, 3);
});

test('dataref failures are told apart: exit 2 with the "disk not connected" text is a missing disk, any other failure (unknown name, no dataref) is reported as it is', () => {
  const failing = (status, stderr) => () => { throw Object.assign(new Error('x'), { status, stderr }); };
  assert.equal(datarefPath('n', failing(2, 'dataref: 연결된 디스크에 없음 — 필요한 디스크 ID: mac-data')).error, 'disk-not-connected');
  const unknown = datarefPath('n', failing(2, 'dataref: 이름 목록에 없음: n'));
  assert.equal(unknown.error, 'dataref-failed');assert.match(unknown.detail, /이름 목록에 없음/);
  assert.equal(datarefPath('n', failing(127, 'not found')).error, 'dataref-failed');
  assert.deepEqual(datarefPath('n', () => '/some/where\n'), { path: '/some/where' });
});

import { readFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
test('the deploy script runs the archive step: only after the new server answered 200, protecting the two backups it just made, deleting by default unless ARCHIVE_DELETE=0, and the script parses', () => {
  const script = readFileSync(new URL('../scripts/deploy-release.sh', import.meta.url), 'utf8');
  execFileSync('zsh', ['-n', new URL('../scripts/deploy-release.sh', import.meta.url).pathname]);      // 구문
  assert.match(script, /\[ "\$STATUS" = "200" \]/, 'the archive step is inside the healthy-server branch');
  assert.ok(script.indexOf('archive-retention.mjs') > script.indexOf('login/status'), 'it runs after the health check');
  assert.match(script, /--protect "\$\(basename "\$f"\)"/, 'the backups made by this deploy are protected');
  assert.match(script, /ARCHIVE_DELETE:-1.*--delete/s, 'deletion after the external verification is the default (user instruction 2026-11-25); ARCHIVE_DELETE=0 opts out');
  assert.match(script, /--keep 5/);assert.doesNotMatch(script, /\/Volumes\//, 'no external path in the script (dataref resolves it)');
  assert.match(script, /보관 단계가 끝나지 않았습니다/, 'a failed archive step warns and leaves the deploy intact');
});

test('running again without deleting does not copy the same items again: they are recognised in the earlier batch (identical sizes and sha256), no empty batch is left, and deletion later still needs only the verified earlier copy', async t => {
  const w = await world(t);await fill(w);
  const opts = { dataDir: w.data, releasesDir: w.rel, keep: 2, running: [], destBackups: path.join(w.ext, 'b'), destReleases: path.join(w.ext, 'r') };
  const first = await runRetention(opts);
  assert.equal(first.backups.moved, 8);
  await new Promise(resolve => setTimeout(resolve, 1100));      // 배치 이름은 초 단위
  const second = await runRetention(opts);
  assert.equal(second.backups.moved, 0, 'nothing copied twice');assert.equal(second.backups.alreadyArchived, 8);
  assert.equal((await readdir(path.join(w.ext, 'b'))).length, 1, 'still one batch folder (no empty second batch)');
  // a changed internal item is not "already archived": it is copied again into a new batch
  await writeFile(path.join(w.backups, 'pre-aaaaaaa-20261120-100000.sqlite'), 'changed after the first copy');
  await new Promise(resolve => setTimeout(resolve, 1100));
  const third = await runRetention(opts);
  assert.equal(third.backups.moved, 1, 'only the changed item');assert.equal(third.backups.alreadyArchived, 7);
  // with --delete the already archived ones are removed from the inside once their earlier copy is verified equal
  const deleting = await runRetention({ ...opts, doDelete: true });
  assert.equal(deleting.backups.deleted, 8);assert.equal(deleting.backups.moved, 0);
  assert.ok(!(await readdir(w.backups)).some(n => n.includes('aaaaaaa') || n.includes('bbbbbbb')));
});

test('the command reports items whose names it does not recognise (count and names) on stderr instead of skipping silently', async () => {
  const { mkdtemp, mkdir, writeFile } = await import('node:fs/promises');
  const { spawnSync } = await import('node:child_process');
  const os = await import('node:os'), path = await import('node:path');
  const root = await mkdtemp(path.join(os.tmpdir(), 'rt-arch-unk-')), data = path.join(root, 'data'), rel = path.join(root, 'rel');
  await mkdir(path.join(data, 'backups'), { recursive: true });await mkdir(rel);await mkdir(path.join(root, 'd1'));await mkdir(path.join(root, 'd2'));
  await writeFile(path.join(data, 'backups', 'before-recovery-x'), 'x');await writeFile(path.join(data, 'backups', 'pre-1234567-20261101-010101.sqlite'), 'y');
  await mkdir(path.join(rel, 'old-name-dir'));
  const done = spawnSync(process.execPath, ['scripts/archive-retention.mjs', '--data-dir', data, '--releases-dir', rel, '--dest-backups', path.join(root, 'd1'), '--dest-releases', path.join(root, 'd2'), '--running-cwd', rel],
    { cwd: new URL('..', import.meta.url).pathname, encoding: 'utf8' });
  assert.match(done.stderr, /형식 불명 백업 1개\(건너뜀\): before-recovery-x/);assert.match(done.stderr, /형식 불명 release 1개\(건너뜀\): old-name-dir/);
});
