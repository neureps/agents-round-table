// 주관 기기 원클릭의 인증서 준비(WO-5): 데이터 폴더 certs/에 자기서명 인증서와 개인키를 두고, 같은 주소로 쓸 수 있으면 다시 쓴다.
// 주소가 바뀌었거나 만료가 가깝거나 키가 맞지 않으면 새로 만든다(지문이 바뀌므로 참여 기기는 다시 연결해야 한다).
// 파일의 소유자·권한이 잘못됐으면 몰래 새로 만들지 않고 오류로 알린다(지문이 사용자 모르게 바뀌지 않게). 새 파일은 호출하는 쪽이 서버를 켠 뒤
// 확정하고, 실패하면 rollback()으로 이전 파일을 되돌린다(이전 파일이 없었으면 지운다).
import fs from 'node:fs/promises';
import { X509Certificate, createPrivateKey } from 'node:crypto';
import path from 'node:path';
import { dataPaths } from '../core/paths.js';
import { Fault } from '../core/util.js';
import { generateSelfSigned } from '../core/certs.js';
import { checkPrivateDirectory, readPrivateFile, writePrivateFile } from '../core/private-files.js';
import { m } from '../../public/i18n/index.js';

export const RENEW_BEFORE_MS = 30 * 86400000;
const fingerprintOf = cert => cert.fingerprint256.replace(/:/g, '').toLowerCase();
const permission = error => ['EACCES', 'EPERM'].includes(error?.code) || (error?.status === 403 && /0600|소유자|권한/.test(String(error.message)));

// 지금 있는 파일을 읽어 이 주소로 다시 쓸 수 있는지 본다. 없거나 깨졌으면 새로 만들 대상이고, 권한 문제는 오류다.
export async function inspectHostCertificate({ dataDir, address, now = Date.now() }) {
  const files = dataPaths(dataDir);
  await fs.mkdir(files.certsDir, { recursive: true, mode: 0o700 });
  await checkPrivateDirectory(files.certsDir);
  let old = null;
  try {
    const certPem = (await readPrivateFile(files.hostCert, { privateOnly: false })).text, keyPem = (await readPrivateFile(files.hostKey)).text;
    old = { certPem, keyPem };
    const cert = new X509Certificate(certPem);
    const expires = Date.parse(cert.validTo);
    const ok = cert.checkIP(address) === address && expires - now > RENEW_BEFORE_MS && Date.parse(cert.validFrom) <= now
      && cert.checkPrivateKey(createPrivateKey(keyPem));
    return { ok, fingerprint: fingerprintOf(cert), expiresAt: expires, old, files };
  } catch (error) {
    if (permission(error)) throw new Fault(m('srvdevices.cert.permission'), 409);
    return { ok: false, fingerprint: old ? tryFingerprint(old.certPem) : null, expiresAt: null, old, files };
  }
}
function tryFingerprint(pem) {
  try {
    return fingerprintOf(new X509Certificate(pem));
  } catch {
    return null;
  }
}

// 쓸 수 있으면 그대로 쓴다. 새로 만들 때는 정식 이름이 아니라 임시 이름(host-cert.next.pem 등, 0600)에 쓰고 그 경로를 돌려준다:
// 호출하는 쪽이 서버를 모두 켠 뒤에 commit()으로 정식 이름에 확정하고(옛 파일은 그때 교체된다), 실패하면 discard()로 임시 파일을 지운다.
// 그동안 옛 정식 파일은 그대로라서 어느 단계에서 실패해도 이전 상태로 돌아갈 수 있다.
export async function prepareHostCertificate({ dataDir, address, now = Date.now(), inspected = null }) {
  const current = inspected ?? await inspectHostCertificate({ dataDir, address, now });
  const { files } = current;
  if (current.ok) {
    return { certPath: files.hostCert, keyPath: files.hostKey, finalCertPath: files.hostCert, finalKeyPath: files.hostKey, fingerprint: current.fingerprint,
      regenerated: false, previousFingerprint: null, commit: async () => {}, undo: async () => {}, discard: async () => {} };
  }
  const restore = async () => {      // 실패하면 예외를 발생시킨다(호출하는 쪽이 이벤트·진단으로 알린다)
    if (current.old) {
      await writePrivateFile(files.hostKey, current.old.keyPem);
      await writePrivateFile(files.hostCert, current.old.certPem);
    } else {
      await fs.rm(files.hostKey, { force: true });
      await fs.rm(files.hostCert, { force: true });
    }
  };
  const made = generateSelfSigned({ commonName: 'Roundtable host', addresses: [address], now });
  await writePrivateFile(files.hostKeyNext, made.keyPem);
  await writePrivateFile(files.hostCertNext, made.certPem);
  return {
    certPath: files.hostCertNext, keyPath: files.hostKeyNext, finalCertPath: files.hostCert, finalKeyPath: files.hostKey, fingerprint: made.fingerprint,
    regenerated: true, previousFingerprint: current.fingerprint,
    // 확정: 키, 인증서 순서로 rename(같은 폴더라 원자적)한다. 두 번째가 실패하면 첫 번째를 옛 내용으로 되돌리고 오류를 낸다.
    commit: async () => {
      await fs.rename(files.hostKeyNext, files.hostKey);
      try {
        await fs.rename(files.hostCertNext, files.hostCert);
      } catch (error) {
        await restore().catch(() => {});
        throw error;
      }
    },
    // 확정 뒤에 다른 단계가 실패했을 때: 정식 자리를 확정 전 상태로 되돌린다(옛 파일이 있었으면 그 내용, 처음이었으면 파일 없음).
    undo: restore,
    discard: async () => {
      await fs.rm(files.hostKeyNext, { force: true });
      await fs.rm(files.hostCertNext, { force: true });
    }
  };
}
// 예전 이름(시험·호출처 호환): 준비하고 바로 확정한다.
export async function ensureHostCertificate(input) {
  const { commit, discard, ...rest } = await prepareHostCertificate(input);
  await commit();
  return { ...rest, certPath: rest.finalCertPath, keyPath: rest.finalKeyPath };
}

// 부팅 정리(예약 서버·관측 listener 복원 전에 한 번): 원클릭이 임시 이름(.next)을 설정에 저장한 채 확정 전에 멈춘 흔적을 정리한다.
// 키 후보 {.next, 정식}과 인증서 후보 {.next, 정식}의 조합을 checkPrivateKey로 맞춰 본다. 새 인증서(.next)를 포함한 쌍이 먼저다.
// - 짝이 .next 쪽에 있으면 그 파일만 정식 자리로 옮겨 확정한다(키·인증서가 모두 .next면 키→인증서 순서, 한쪽만 남았으면 그것만): 'committed'.
// - 정식 인증서와 .next 키가 짝이면 키만 옮겨 확정한다: 'committed'.
// - 정식 자리의 쌍만 맞으면 설정 경로를 정식으로 바꾸고 .next를 지운다: 'adopted'.
// - 맞는 쌍이 없으면 설정 경로를 정식으로 바꾸고 .next는 certs/broken-<시각>/으로 옮겨 두고(최근 1개만 남긴다) 진단 한 줄을 남긴다
//   (다음 원클릭이 다시 만든다): 'broken'.
// - 설정이 .next를 가리키지 않는데 .next만 남았으면 지운다: 'cleaned'.
// 결과는 이벤트 join.host.reconciled { action } 하나(경로·지문은 남기지 않는다). 정리 중 오류는 부팅을 막지 않는다.
export async function reconcileHostFiles({ dataDir, store = null, now = Date.now(), onDiagnostic = () => {}, archive = keepBroken }) {
  const files = dataPaths(dataDir), configs = [files.resourceServer, files.observationListener];
  const read = async (file, privateOnly) => {
    try {
      return (await readPrivateFile(file, { privateOnly })).text;
    } catch {
      return null;
    }
  };
  const match = (cert, key) => {
    try {
      return cert !== null && key !== null && new X509Certificate(cert).checkPrivateKey(createPrivateKey(key));
    } catch {
      return false;
    }
  };
  try {
    const saved = [];
    for (const file of configs) {
      const text = await read(file, true);
      try {
        if (text !== null) saved.push({ file, value: JSON.parse(text) });
      } catch {}
    }
    const pointing = saved.filter(({ value }) => value?.certPath === files.hostCertNext || value?.keyPath === files.hostKeyNext);
    const [certNext, keyNext, certFinal, keyFinal] = [await read(files.hostCertNext, false), await read(files.hostKeyNext, true),
      await read(files.hostCert, false), await read(files.hostKey, true)];
    if (!pointing.length && certNext === null && keyNext === null && !(await fs.access(files.hostCertNext).then(() => true, () => false))
      && !(await fs.access(files.hostKeyNext).then(() => true, () => false))) return null;
    let action = 'cleaned';
    if (pointing.length) {
      const nextPair = match(certNext, keyNext) ? 'both' : match(certNext, keyFinal) ? 'cert' : match(certFinal, keyNext) ? 'key' : null;
      if (nextPair) {
        if (nextPair !== 'cert') await fs.rename(files.hostKeyNext, files.hostKey);
        if (nextPair !== 'key') await fs.rename(files.hostCertNext, files.hostCert);
        action = 'committed';
      } else {
        action = match(certFinal, keyFinal) ? 'adopted' : 'broken';
        if (action === 'broken') await archive(files, now).catch(() => {});      // 보관에 실패해도 경로 복구와 .next 삭제는 계속한다
        if (action === 'broken') onDiagnostic({ event: 'join.host.reconcile_broken', message: '정식 인증서·키가 짝이 맞지 않습니다. 주관 기기 원클릭으로 다시 만드세요.' });
      }
      for (const { file, value } of pointing) {
        const next = { ...value, certPath: files.hostCert, keyPath: files.hostKey };
        await writePrivateFile(file, next, file === files.observationListener ? { indent: 2 } : undefined);
      }
    }
    await fs.rm(files.hostKeyNext, { force: true });
    await fs.rm(files.hostCertNext, { force: true });
    store?.event('join.host.reconciled', { action }, now);
    return action;
  } catch {
    return null;
  }
}

// 짝이 맞지 않는 .next 파일은 지우지 않고 certs/broken-<시각>/(0700, 파일 0600)에 보관한다. 이전 보관본은 지워 최근 1개만 남긴다. 경로는 어디에도 남기지 않는다.
async function keepBroken(files, now) {
  const moves = [];
  for (const file of [files.hostKeyNext, files.hostCertNext]) if (await fs.access(file).then(() => true, () => false)) moves.push(file);
  if (!moves.length) return;
  let keep = path.join(files.certsDir, `broken-${now}`);
  for (let n = 2; await fs.access(keep).then(() => true, () => false); n++) keep = path.join(files.certsDir, `broken-${now}${n}`);      // 같은 시각이면 번호를 붙인다
  await fs.mkdir(keep, { mode: 0o700 });
  for (const file of moves) await fs.rename(file, path.join(keep, path.basename(file)));
  for (const name of await fs.readdir(files.certsDir)) {
    if (/^broken-\d+$/.test(name) && path.join(files.certsDir, name) !== keep) await fs.rm(path.join(files.certsDir, name), { recursive: true, force: true });
  }
}
