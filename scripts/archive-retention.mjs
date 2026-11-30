#!/usr/bin/env node
// 배포 뒤 보관: 배포 백업(backups/)과 지난 release 폴더를 각각 최근 N회분만 내장에 두고 나머지는 외장으로 「복사 → 크기·sha256 전수 대조 → (--delete일 때만) 내장 삭제」한다.
// 외장 위치는 코드에 적지 않는다: 실행할 때 `dataref data://<이름>`으로 받는다(이름은 아래 옵션). 디스크가 연결돼 있지 않으면(dataref 종료 2) 아무것도 옮기지 않고 경고만 남긴다(종료 0).
// 절대 옮기지 않는 것: 최근 N회분, --protect로 준 이름(방금 만든 백업), 지금 실행 중인 release 폴더(서버 프로세스의 작업 폴더), 이름 형식을 모르는 항목(--include-legacy가 없을 때).
//   node scripts/archive-retention.mjs --data-dir <데이터 폴더> --releases-dir <release 폴더들의 부모> [--keep 5] [--protect <이름>…] [--include-legacy] [--delete] [--dry-run]
//        [--backups-name agent-roundtable.backup.deploy-db] [--releases-name agent-roundtable.backup.releases] [--dest-backups <폴더> --dest-releases <폴더>(시험용: dataref 대신)] [--running-cwd <폴더>…]
// 표준 출력의 마지막 줄은 JSON 요약. 종료 코드 0 정상·건너뜀, 1 대조 불일치 또는 오류(불일치 항목은 지우지 않는다).
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { createReadStream } from 'node:fs';
import { cp, lstat, mkdir, readdir, readlink, realpath, rm, stat, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { parseArgs } from 'node:util';
import { pathToFileURL } from 'node:url';

export const KEEP_DEFAULT = 5;
const BACKUP_RE = /^pre-([0-9a-f]{7})-(\d{8})-(\d{6})\.(sqlite|journal-history)$/;
const RELEASE_RE = /^release-([0-9a-f]{7}|[0-9a-f]{40})-.+$/;

// ---------- 선택(순수 함수, 시험 대상) ----------
// 백업: `pre-<해시>-<날짜>-<시각>.sqlite|.journal-history`를 배포 해시로 묶는다(한 배포 = 멈춤 전·후 쌍). 묶음의 시각은 그 안 가장 늦은 시각이다.
export function selectBackups(names, { keep = KEEP_DEFAULT, protect = [], includeLegacy = false } = {}) {
  const groups = new Map(), legacy = [];
  for (const name of names) {
    const m = BACKUP_RE.exec(name);
    if (!m) { legacy.push(name);continue; }
    const g = groups.get(m[1]) || { hash: m[1], at: '', names: [] };
    g.names.push(name);g.at = g.at > `${m[2]}${m[3]}` ? g.at : `${m[2]}${m[3]}`;groups.set(m[1], g);
  }
  const ordered = [...groups.values()].sort((a, b) => (b.at.localeCompare(a.at)) || a.hash.localeCompare(b.hash));
  const protectedNames = new Set(protect), protectedHashes = new Set(protect.map(n => BACKUP_RE.exec(n)?.[1]).filter(Boolean));
  const kept = ordered.slice(0, keep), keptHashes = new Set([...kept.map(g => g.hash), ...protectedHashes]);
  const move = ordered.filter(g => !keptHashes.has(g.hash)).flatMap(g => g.names).filter(n => !protectedNames.has(n));
  return { keep: ordered.filter(g => keptHashes.has(g.hash)).flatMap(g => g.names), move: [...move, ...(includeLegacy ? legacy : [])].sort(), unknown: includeLegacy ? [] : legacy.sort() };
}
// release 폴더: `release-<해시>-<이름>`을 만든 시각(mtimeMs) 순으로 최근 N개를 남긴다. 실행 중인 폴더(running: 실경로 목록)와 protect는 어떤 경우에도 남긴다. `entries`는 [{ name, real, mtimeMs }].
export function selectReleases(entries, { keep = KEEP_DEFAULT, protect = [], running = [], includeLegacy = false } = {}) {
  const std = entries.filter(e => RELEASE_RE.test(e.name)).sort((a, b) => b.mtimeMs - a.mtimeMs || b.name.localeCompare(a.name)), other = entries.filter(e => !RELEASE_RE.test(e.name));
  const runningSet = new Set(running), protectSet = new Set(protect);
  const isHeld = e => runningSet.has(e.real) || protectSet.has(e.name) || protectSet.has(e.real);
  const kept = new Set(std.slice(0, keep).map(e => e.name));
  const move = std.filter(e => !kept.has(e.name) && !isHeld(e)).map(e => e.name);
  const legacy = other.filter(e => !isHeld(e)).map(e => e.name);
  return { keep: entries.filter(e => !move.includes(e.name) && !(includeLegacy && legacy.includes(e.name))).map(e => e.name).sort(), move: [...move, ...(includeLegacy ? legacy : [])].sort(), unknown: includeLegacy ? [] : legacy.sort() };
}

// ---------- 복사·대조 ----------
const sha256File = file => new Promise((resolve, reject) => { const h = createHash('sha256'), s = createReadStream(file);s.on('error', reject);s.on('data', d => h.update(d));s.on('end', () => resolve(h.digest('hex'))); });
// 트리의 모든 항목을 [{ rel, type, size, sha256|link }]로(링크는 문자열 그대로, 폴더는 항목만). 정렬되어 있어 두 트리를 그대로 비교할 수 있다.
export async function treeManifest(root) {
  const out = [];
  const walk = async (dir, rel) => {
    for (const name of (await readdir(dir)).sort()) {
      const p = path.join(dir, name), r = rel ? `${rel}/${name}` : name, info = await lstat(p);
      if (info.isSymbolicLink()) out.push({ rel: r, type: 'link', link: await readlink(p) });
      else if (info.isDirectory()) { out.push({ rel: r, type: 'dir' });await walk(p, r); }
      else if (info.isFile()) out.push({ rel: r, type: 'file', size: info.size, sha256: await sha256File(p) });
      else out.push({ rel: r, type: 'other' });
    }
  };
  const info = await lstat(root);
  if (info.isDirectory()) await walk(root, '');
  else out.push({ rel: '', type: info.isFile() ? 'file' : 'other', size: info.size, sha256: info.isFile() ? await sha256File(root) : null });
  return out;
}
export const sameManifest = (a, b) => a.length === b.length && a.every((x, i) => JSON.stringify(x) === JSON.stringify(b[i]));
const sumsOf = (name, manifest) => manifest.filter(x => x.type === 'file').map(x => `${x.sha256}  ${x.rel ? `${name}/${x.rel}` : name}`);

// 이미 외장 배치 폴더에 같은 이름·같은 내용(크기·sha256 전수 일치)으로 보관된 항목인가: 그러면 다시 복사하지 않는다(내장 삭제 없이 여러 번 돌려도 같은 것을 또 복사하지 않게). 반환: 배치 폴더 | null.
export async function alreadyArchived(destRoot, name, srcManifest) {
  for (const batch of (await readdir(destRoot).catch(() => [])).filter(n => /^\d{8}-\d{6}$/.test(n)).sort()) {
    const candidate = path.join(destRoot, batch, name);
    if (!(await lstat(candidate).catch(() => null))) continue;
    if (sameManifest(srcManifest, await treeManifest(candidate).catch(() => []))) return path.join(destRoot, batch);
  }
  return null;
}
async function copyVerified(src, dstDir, name) {
  const dst = path.join(dstDir, name);
  try { await lstat(dst);return { name, ok: false, reason: '대상에 이미 있음(덮어쓰지 않음)' }; } catch { /* 없어야 한다 */ }
  const before = await treeManifest(src);
  await cp(src, dst, { recursive: true, preserveTimestamps: true, verbatimSymlinks: true, errorOnExist: true, force: false });
  const after = await treeManifest(dst), again = await treeManifest(src);
  if (!sameManifest(before, again)) return { name, ok: false, reason: '복사 중 원본이 바뀜(지우지 않음)', sums: [] };
  if (!sameManifest(before, after)) return { name, ok: false, reason: '크기·sha256 대조 불일치(복사본은 남기고 원본은 지우지 않음)', sums: [] };
  return { name, ok: true, sums: sumsOf(name, before), files: before.filter(x => x.type === 'file').length, bytes: before.reduce((n, x) => n + (x.size || 0), 0) };
}

const readme = ({ kind, fromDir, host, batch, items, at }) => `# ${kind} 보관 묶음 ${batch}

- 만든 시각: ${at}
- 원래 위치(내장): \`${fromDir}\` (기기: ${host})
- 만든 도구: scripts/archive-retention.mjs (복사 → 크기·sha256 전수 대조 → 내장 삭제)
- 항목 ${items.length}개. 파일별 sha256은 같은 폴더의 \`SHA256SUMS\`에 있다.

## 확인
\`cd <이 폴더> && shasum -a 256 -c SHA256SUMS\` — 모두 OK여야 한다.

## 복원
이 폴더의 항목을 원래 위치로 그대로 복사한다: \`cp -Rp <이 폴더>/<항목> <원래 위치>/\`(${kind === 'backup' ? '백업은 앱이 쓰지 않는 스냅숏이며, 되돌릴 때는 앱을 멈추고 .sqlite와 같은 이름의 .journal-history를 한 쌍으로 쓴다' : 'release 폴더는 DEPLOYED_FROM·MANIFEST.sha256으로 어느 커밋인지 확인한다'}).

## 항목
${items.map(i => `- ${i}`).join('\n')}
`;

// ---------- 실행 ----------
// dataref의 종료 2는 「연결된 디스크에 없음」 말고 다른 오류에도 쓰인다(이름이 없을 때 등). 연결 안 됨은 그 문구가 있을 때만 그렇게 부르고, 나머지는 원문을 그대로 알린다.
export function datarefPath(name, runner = execFileSync) {
  try { return { path: String(runner('dataref', [`data://${name}`], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] })).trim() }; }
  catch (error) {
    const detail = String(error.stderr || error.message).trim().slice(0, 300);
    return { error: error.status === 2 && /연결된 디스크에 없음/.test(detail) ? 'disk-not-connected' : 'dataref-failed', detail };
  }
}
function runningServerCwds() {
  try {
    const pids = execFileSync('pgrep', ['-f', 'src/cli.js serve'], { encoding: 'utf8' }).split('\n').filter(Boolean);
    return pids.map(pid => { try { return execFileSync('lsof', ['-a', '-p', pid, '-d', 'cwd', '-Fn'], { encoding: 'utf8' }).split('\n').find(l => l.startsWith('n'))?.slice(1); } catch { return null; } }).filter(Boolean);
  } catch { return []; }
}
async function archiveGroup({ kind, fromDir, items, destDir, doDelete, host, dryRun }) {
  if (!items.length) return { kind, moved: 0, failed: [], items: [] };
  if (dryRun) return { kind, dryRun: true, wouldMove: items, moved: 0, failed: [] };
  const batch = new Date().toISOString().replace(/[-:]/g, '').replace(/\..*/, '').replace('T', '-'), batchDir = path.join(destDir, batch);
  await mkdir(batchDir, { recursive: true });
  const results = [];
  for (const name of items) {
    const manifest = await treeManifest(path.join(fromDir, name)), earlier = await alreadyArchived(destDir, name, manifest);
    results.push(earlier ? { name, ok: true, reused: earlier, sums: [], files: 0, bytes: 0 } : await copyVerified(path.join(fromDir, name), batchDir, name));      // 이미 보관된 것은 다시 복사하지 않는다
  }
  const good = results.filter(r => r.ok), failed = results.filter(r => !r.ok);
  if (good.some(r => !r.reused)) {
    await writeFile(path.join(batchDir, 'SHA256SUMS'), `${good.flatMap(r => r.sums).join('\n')}\n`);
    await writeFile(path.join(batchDir, 'README.md'), readme({ kind, fromDir, host, batch, items: good.filter(r => !r.reused).map(r => r.name), at: new Date().toISOString() }));
  } else await rm(batchDir, { recursive: true, force: true });      // 새로 복사한 것이 없으면 빈 배치 폴더를 남기지 않는다
  let deleted = 0;
  if (doDelete) for (const r of good) { await rm(path.join(fromDir, r.name), { recursive: true, force: false });deleted++; }
  return { kind, batch: batchDir, moved: good.filter(r => !r.reused).length, alreadyArchived: good.filter(r => r.reused).length, deleted, failed: failed.map(f => ({ name: f.name, reason: f.reason })), bytes: good.reduce((n, r) => n + r.bytes, 0), files: good.reduce((n, r) => n + r.files, 0) };
}
export async function runRetention(opts) {
  const { dataDir, releasesDir, keep = KEEP_DEFAULT, protect = [], includeLegacy = false, doDelete = false, dryRun = false, running = null, destBackups = null, destReleases = null,
    backupsName = 'agent-roundtable.backup.deploy-db', releasesName = 'agent-roundtable.backup.releases', host = os.hostname() } = opts;
  const summary = { warnings: [], backups: null, releases: null };
  const dest = (given, name) => {
    if (given) return { path: given };
    const found = datarefPath(name);
    if (found.error) summary.warnings.push(found.error === 'disk-not-connected' ? `외장 디스크가 연결돼 있지 않아 ${name}을(를) 옮기지 않았습니다.` : `dataref가 ${name}의 위치를 주지 못했습니다: ${found.detail}`);
    return found;
  };
  const backupsDir = path.join(dataDir, 'backups');
  const names = (await readdir(backupsDir).catch(() => [])).sort();
  const b = selectBackups(names, { keep, protect, includeLegacy });
  const bd = dest(destBackups, backupsName);
  summary.backups = bd.error ? { skipped: true, wouldMove: b.move.length } : await archiveGroup({ kind: 'backup', fromDir: backupsDir, items: b.move, destDir: bd.path, doDelete, host, dryRun });
  summary.backups.kept = b.keep.length;summary.backups.unknown = b.unknown;
  const dirs = [];
  for (const name of (await readdir(releasesDir).catch(() => [])).sort()) { const p = path.join(releasesDir, name), info = await stat(p).catch(() => null);if (info?.isDirectory()) dirs.push({ name, real: await realpath(p), mtimeMs: info.mtimeMs }); }
  const runningDirs = [];
  for (const p of running || runningServerCwds()) runningDirs.push(await realpath(p).catch(() => path.resolve(p)));      // 실행 중 폴더도 실경로로 맞춘다(링크로 지나온 경로여도 같은 폴더면 지킨다)
  const r = selectReleases(dirs, { keep, protect, running: runningDirs, includeLegacy });
  const rd = dest(destReleases, releasesName);
  summary.releases = rd.error ? { skipped: true, wouldMove: r.move.length } : await archiveGroup({ kind: 'release', fromDir: releasesDir, items: r.move, destDir: rd.path, doDelete, host, dryRun });
  summary.releases.kept = r.keep.length;summary.releases.unknown = r.unknown;summary.releases.running = runningDirs;
  return summary;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const { values } = parseArgs({ options: { 'data-dir': { type: 'string' }, 'releases-dir': { type: 'string' }, keep: { type: 'string' }, protect: { type: 'string', multiple: true }, 'include-legacy': { type: 'boolean' },
    delete: { type: 'boolean' }, 'dry-run': { type: 'boolean' }, 'backups-name': { type: 'string' }, 'releases-name': { type: 'string' }, 'dest-backups': { type: 'string' }, 'dest-releases': { type: 'string' }, 'running-cwd': { type: 'string', multiple: true } } });
  if (!values['data-dir'] || !values['releases-dir']) { console.error('usage: archive-retention.mjs --data-dir <dir> --releases-dir <dir> [--keep 5] [--protect name…] [--include-legacy] [--delete] [--dry-run]');process.exit(2); }
  const summary = await runRetention({ dataDir: values['data-dir'], releasesDir: values['releases-dir'], keep: values.keep ? Number(values.keep) : KEEP_DEFAULT, protect: values.protect || [], includeLegacy: values['include-legacy'] === true,
    doDelete: values.delete === true, dryRun: values['dry-run'] === true, running: values['running-cwd'] || null, destBackups: values['dest-backups'] || null, destReleases: values['dest-releases'] || null,
    ...(values['backups-name'] ? { backupsName: values['backups-name'] } : {}), ...(values['releases-name'] ? { releasesName: values['releases-name'] } : {}) });
  for (const w of summary.warnings) console.error(`경고: ${w}`);
  // 이름 형식을 몰라 건너뛴 항목은 조용히 두지 않고 배포 출력에 이름과 함께 보고한다(--include-legacy로 보관하거나 형식을 추가해야 한다).
  for (const [label, part] of [['백업', summary.backups], ['release', summary.releases]]) {
    const unknown = part?.unknown || [];
    if (unknown.length) console.error(`형식 불명 ${label} ${unknown.length}개(건너뜀): ${unknown.slice(0, 20).join(', ')}${unknown.length > 20 ? ` 외 ${unknown.length - 20}개` : ''}`);
  }
  console.log(JSON.stringify(summary));
  process.exit([summary.backups, summary.releases].some(s => s?.failed?.length) ? 1 : 0);
}
