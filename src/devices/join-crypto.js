import {
  createHash,
  createPublicKey,
  createPrivateKey,
  generateKeyPairSync,
  diffieHellman,
  hkdfSync,
  randomBytes,
  createCipheriv,
  createDecipheriv
} from 'node:crypto';
import { check } from '../core/util.js';
import { m } from '../../public/i18n/index.js';

// 합류 자격 전달 암호: X25519 → HKDF-SHA256 → AES-256-GCM, 수신자 공개키 해시를 AAD로 묶는다.
// 물리 E2E fixture에서 검증한 방식을 그대로 제품 코드로 옮겼다. 평문 자격은 이 봉투 안에만 존재한다.
export const JOIN_INFO = 'roundtable-join-v1';
export const publicKeyHash = publicKeyBase64 => createHash('sha256').update(Buffer.from(publicKeyBase64, 'base64')).digest('hex');

export function createJoinKeys() {
  const { publicKey, privateKey } = generateKeyPairSync('x25519');
  const publicDer = publicKey.export({ format: 'der', type: 'spki' }).toString('base64');
  return { publicKey: publicDer, privateKey: privateKey.export({ format: 'der', type: 'pkcs8' }).toString('base64'), publicKeyHash: publicKeyHash(publicDer) };
}
// 상태 코드가 없는 오류(기존 그대로)에 문장의 키만 더한다.
const messageError = msg => Object.assign(new Error(String(msg)), { msg });
export function checkPublicKey(publicKeyBase64) {
  check(typeof publicKeyBase64 === 'string' && publicKeyBase64.length <= 200, m('srvdevices.join.badPublicKey'));
  let key;
  try {
    key = createPublicKey({ key: Buffer.from(publicKeyBase64, 'base64'), format: 'der', type: 'spki' });
  } catch {
    throw messageError(m('srvdevices.join.badPublicKey'));
  }
  check(key.asymmetricKeyType === 'x25519', m('srvdevices.join.needX25519'));
  return publicKeyHash(publicKeyBase64);
}

// 양쪽 화면에 같은 6자리를 보여 같은 요청·같은 기기·같은 주관 기기인지 사람이 확인한다.
// 재료: 요청 ID | 참여 기기 공개키 해시 | 주관 기기 TLS 지문 | 주관 기기 nodeId. 다른 주관 기기에 잘못 붙으면 코드가 달라진다.
export function confirmationCode({ requestId, publicKeyHash: keyHash, hostFingerprint, hostNodeId }) {
  const digest = createHash('sha256').update([requestId, keyHash, hostFingerprint, hostNodeId].join('|')).digest();
  return String(Number(digest.readBigUInt64BE(0) % 1000000n)).padStart(6, '0');
}

export function sealForRecipient(recipientPublicKeyBase64, payload) {
  const recipientHash = checkPublicKey(recipientPublicKeyBase64);
  const recipient = createPublicKey({ key: Buffer.from(recipientPublicKeyBase64, 'base64'), format: 'der', type: 'spki' });
  const own = generateKeyPairSync('x25519'), salt = randomBytes(32), iv = randomBytes(12);
  const shared = diffieHellman({ privateKey: own.privateKey, publicKey: recipient });
  const aes = Buffer.from(hkdfSync('sha256', shared, salt, Buffer.from(JOIN_INFO), 32));
  const cipher = createCipheriv('aes-256-gcm', aes, iv);
  cipher.setAAD(Buffer.from(recipientHash));
  const ciphertext = Buffer.concat([cipher.update(JSON.stringify(payload)), cipher.final()]);
  return {
    version: 1,
    algorithm: 'X25519-HKDF-SHA256-AES-256-GCM',
    info: JOIN_INFO,
    recipientPublicKeyHash: recipientHash,
    ephemeralPublicKey: own.publicKey.export({ format: 'der', type: 'spki' }).toString('base64'),
    salt: salt.toString('base64'),
    iv: iv.toString('base64'),
    tag: cipher.getAuthTag().toString('base64'),
    ciphertext: ciphertext.toString('base64')
  };
}

export function openEnvelope(envelope, { publicKey, privateKey }) {
  check(envelope?.version === 1 && envelope.algorithm === 'X25519-HKDF-SHA256-AES-256-GCM' && envelope.info === JOIN_INFO, m('srvdevices.join.badEnvelope'));
  check(envelope.recipientPublicKeyHash === publicKeyHash(publicKey), m('srvdevices.join.wrongRecipient'));
  const mine = createPrivateKey({ key: Buffer.from(privateKey, 'base64'), format: 'der', type: 'pkcs8' });
  const theirs = createPublicKey({ key: Buffer.from(envelope.ephemeralPublicKey, 'base64'), format: 'der', type: 'spki' });
  const shared = diffieHellman({ privateKey: mine, publicKey: theirs });
  const aes = Buffer.from(hkdfSync('sha256', shared, Buffer.from(envelope.salt, 'base64'), Buffer.from(envelope.info), 32));
  const decipher = createDecipheriv('aes-256-gcm', aes, Buffer.from(envelope.iv, 'base64'));
  decipher.setAAD(Buffer.from(envelope.recipientPublicKeyHash));
  decipher.setAuthTag(Buffer.from(envelope.tag, 'base64'));
  let plain;
  try {
    plain = Buffer.concat([decipher.update(Buffer.from(envelope.ciphertext, 'base64')), decipher.final()]);
  } catch {
    throw messageError(m('srvdevices.join.cannotOpenEnvelope'));
  }
  return JSON.parse(plain.toString());
}
