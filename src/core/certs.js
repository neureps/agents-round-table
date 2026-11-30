// 자기서명 인증서 생성기(WO-5): 외부 openssl 없이 node:crypto만으로 X.509 v3 인증서를 만든다.
// ASN.1 DER은 필요한 최소 범위(SEQUENCE·INTEGER·OID·BIT/OCTET STRING·UTF8String·UTCTime/GeneralizedTime·BOOLEAN과 확장 몇 개)만 직접 조립한다.
// 키는 ECDSA P-256, 서명은 ecdsa-with-SHA256, 시리얼은 crypto 랜덤 16바이트 양수, 개인키 파일은 호출하는 쪽이 0600으로 쓴다.
import crypto from 'node:crypto';
import net from 'node:net';
import { check } from './util.js';
import { m } from '../../public/i18n/index.js';

const der = (tag, ...parts) => {
  const body = Buffer.concat(parts.map(part => Buffer.from(part)));
  const length = body.length < 128 ? Buffer.from([body.length])
    : body.length < 256 ? Buffer.from([0x81, body.length]) : body.length < 65536 ? Buffer.from([0x82, body.length >> 8, body.length & 255])
      : (() => { throw new Error('DER length over 65535 is not supported'); })();      // 0x83 이상은 이 인증서에 필요 없어 명시적으로 거절한다
  return Buffer.concat([Buffer.from([tag]), length, body]);
};
const sequence = (...parts) => der(0x30, ...parts);
const integer = bytes => der(0x02, bytes);
const octets = bytes => der(0x04, bytes);
// BIT STRING: 첫 바이트는 마지막 바이트에서 쓰지 않는 비트 수다. DER은 값이 0인 끝 비트를 떼어 내므로(keyUsage의 digitalSignature만이면 0x80과 미사용 7비트) 호출하는 쪽이 정확히 넘긴다.
const bits = (bytes, unused = 0) => der(0x03, Buffer.concat([Buffer.from([unused]), bytes]));
const boolean = value => der(0x01, Buffer.from([value ? 0xff : 0]));
const utf8 = text => der(0x0c, Buffer.from(text, 'utf8'));
const explicit = (number, ...parts) => der(0xa0 + number, ...parts);
const oid = dotted => {
  const nodes = dotted.split('.').map(Number), out = [nodes[0] * 40 + nodes[1]];
  for (const node of nodes.slice(2)) {
    const stack = [node & 0x7f];
    for (let rest = node >> 7; rest > 0; rest >>= 7) stack.unshift((rest & 0x7f) | 0x80);
    out.push(...stack);
  }
  return der(0x06, Buffer.from(out));
};
const time = date => {
  const p = n => String(n).padStart(2, '0'), y = date.getUTCFullYear();
  const rest = `${p(date.getUTCMonth() + 1)}${p(date.getUTCDate())}${p(date.getUTCHours())}${p(date.getUTCMinutes())}${p(date.getUTCSeconds())}Z`;
  return y < 2050 ? der(0x17, Buffer.from(`${p(y % 100)}${rest}`)) : der(0x18, Buffer.from(`${y}${rest}`));
};
const OID = { ecdsaSha256: '1.2.840.10045.4.3.2', commonName: '2.5.4.3', basicConstraints: '2.5.29.19', keyUsage: '2.5.29.15', extKeyUsage: '2.5.29.37',
  subjectAltName: '2.5.29.17', serverAuth: '1.3.6.1.5.5.7.3.1' };
const algorithm = () => sequence(oid(OID.ecdsaSha256));
const name = common => sequence(der(0x31, sequence(oid(OID.commonName), utf8(common))));
const extension = (id, critical, value) => sequence(oid(id), ...(critical ? [boolean(true)] : []), octets(value));
const pem = (label, bytes) => `-----BEGIN ${label}-----\n${bytes.toString('base64').match(/.{1,64}/g).join('\n')}\n-----END ${label}-----\n`;

// 인증서에 넣을 주소: 사설 IPv4 주소와 DNS 이름만(SAN의 IP는 4바이트, DNS는 ASCII).
function altNames(addresses) {
  return sequence(...addresses.map(address => {
    if (net.isIPv4(address)) return der(0x87, Buffer.from(address.split('.').map(Number)));
    check(/^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?(\.[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?)*$/i.test(address), m('srvother.cert.address'));
    return der(0x82, Buffer.from(address.toLowerCase(), 'ascii'));
  }));
}

// 반환: { certPem, keyPem, fingerprint(SHA-256, 소문자 16진수 콜론 없음), notAfter(ms) }
export function generateSelfSigned({ commonName = 'Roundtable host', addresses, days = 825, now = Date.now() } = {}) {
  check(typeof commonName === 'string' && commonName.length >= 1 && commonName.length <= 64, m('srvother.cert.name'));
  check(Array.isArray(addresses) && addresses.length > 0 && addresses.length <= 8, m('srvother.cert.addresses'));
  check(Number.isInteger(days) && days >= 1 && days <= 3650, m('srvother.cert.days'));
  const { privateKey, publicKey } = crypto.generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
  const serial = crypto.randomBytes(16);
  serial[0] = (serial[0] & 0x7f) | 0x01;      // 양수이고 앞 바이트가 0이 아니다
  const notBefore = new Date(now - 5 * 60000), notAfter = new Date(now + days * 86400000);
  const extensions = sequence(
    extension(OID.basicConstraints, true, sequence(boolean(false))),
    extension(OID.keyUsage, true, bits(Buffer.from([0x80]), 7)),      // digitalSignature만: 03 02 07 80
    extension(OID.extKeyUsage, false, sequence(oid(OID.serverAuth))),
    extension(OID.subjectAltName, false, altNames(addresses))
  );
  const tbs = sequence(
    explicit(0, integer(Buffer.from([2]))), integer(serial), algorithm(), name(commonName), sequence(time(notBefore), time(notAfter)), name(commonName),
    publicKey.export({ type: 'spki', format: 'der' }), explicit(3, extensions)
  );
  const certificate = sequence(tbs, algorithm(), bits(crypto.sign('sha256', tbs, privateKey)));
  return {
    certPem: pem('CERTIFICATE', certificate), keyPem: privateKey.export({ type: 'pkcs8', format: 'pem' }),
    fingerprint: crypto.createHash('sha256').update(certificate).digest('hex'), notAfter: notAfter.getTime()
  };
}
