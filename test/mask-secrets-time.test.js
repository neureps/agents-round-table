import test from 'node:test';
import assert from 'node:assert/strict';
import { maskSecrets } from '../src/core/diagnostics.js';

// 큰 본문에서도 마스킹이 선형에 가깝게 끝난다(모든 경로가 이 함수를 지나고 서버는 동기로 돈다): 정규식의 제곱 시간 모양을 모아 상한을 둔다.
const LIMIT_MS = 1500;
const SHAPES = {
  'repeated PEM headers without an end': '-----BEGIN A-----'.repeat(17500), 'repeated user:pass URLs': 'git://u:p'.repeat(33000),
  'repeated token and spaces': `token${' '.repeat(300000)}`, 'password and spaces': `password${' '.repeat(300000)}`,
  'repeated scheme and colon': 'a://b:'.repeat(50000),
  'repeated JWT starts': 'eyJ-'.repeat(75000), 'repeated unsigned tokens': 'eyJa.b.'.repeat(40000),
  'repeated key names': 'MY_API_KEY '.repeat(25000), 'eyjCraft': 'eyJ'.repeat(100000),
  'one long word': 'a'.repeat(300000), 'long dotted run': 'a.'.repeat(150000),
  'repeated mysql': 'mysql -p '.repeat(30000), 'repeated at signs': 'a@'.repeat(150000), 'a long local part and one at': `${'a'.repeat(300000)}@x`,
  'a long domain': `a@${'b'.repeat(300000)}`, 'repeated keys': 'api_key '.repeat(35000),
  'repeated schemes': 'http://'.repeat(40000), 'plain text': 'yy '.repeat(100000),
  'repeated PEM blocks': '-----BEGIN A-----\nkey\n-----END A-----\n'.repeat(8000), 'upper case run': 'A_'.repeat(150000)
};
for (const [name, text] of Object.entries(SHAPES)) {
  test(`masking a large body stays fast: ${name}`, () => {
    const started = Date.now();
    maskSecrets(text);
    assert.ok(Date.now() - started < LIMIT_MS, `${Date.now() - started}ms`);
  });
}

test('PEM blocks and e-mail addresses are still masked by the linear scans, in the same places as before', () => {
  assert.equal(maskSecrets('a -----BEGIN RSA PRIVATE KEY-----\nMIIabc\n-----END RSA PRIVATE KEY----- b'), 'a [redacted-pem] b');
  assert.equal(maskSecrets('x -----BEGIN CERTIFICATE-----\ncut off here'), 'x [redacted-pem]', 'a block without an end is masked to the end');
  assert.equal(maskSecrets('-----BEGIN A-----\n1\n-----END A-----\nmid\n-----BEGIN B-----\n2\n-----END B-----'), '[redacted-pem]\nmid\n[redacted-pem]');
  assert.equal(maskSecrets('-----BEGIN lower-----\nx'), '-----BEGIN lower-----\nx', 'not a PEM header');
  assert.equal(maskSecrets('mail me at kim.user+tag@example.co.kr please'), 'mail me at [redacted-email] please');
  assert.equal(maskSecrets('a@b.com, c@d.org'), '[redacted-email], [redacted-email]');
  assert.equal(maskSecrets('no address @ here, and x@y without a dot'), 'no address @ here, and x@y without a dot');
  assert.equal(maskSecrets('open https://user:hunter2@example.com/path'), 'open https://[redacted]@example.com/path', 'URL credentials keep their own mask');
});

test('the limits keep real secrets masked: a long local part, a mysql command with many options, a long token value, a JWT with a big payload', () => {
  const long = 'k'.repeat(400);
  assert.equal(maskSecrets(`${long}@example.com`), '[redacted-email]', 'a 400-character local part is still masked whole');
  assert.equal(maskSecrets(`mysql ${'-v '.repeat(250)} -phunter2 db`), `mysql ${'-v '.repeat(250)} -p[redacted] db`);
  assert.equal(maskSecrets(`password = ${'x'.repeat(5000)}`), 'password = [redacted]');
  const jwt = `eyJ${'a'.repeat(30)}.${'b'.repeat(3000)}.${'c'.repeat(100)}`;
  assert.equal(maskSecrets(`t ${jwt} end`), 't [redacted] end');
  assert.equal(maskSecrets('token   :   abc123'), 'token   :   [redacted]', 'spaces around the separator are still handled');
  assert.equal(maskSecrets('open git://user:pw@host/x'), 'open git://[redacted]@host/x');
});

test('a very large JWT is masked whole: a payload over 4096 and a signature over 2048 characters', () => {
  const big = `eyJ${'a'.repeat(30)}.${'b'.repeat(10000)}.${'c'.repeat(5000)}`;
  assert.equal(maskSecrets(`t ${big} end`), 't [redacted] end');
  assert.equal(maskSecrets(`eyJ${'a'.repeat(30)}.${'b'.repeat(40)}.sig_part-1 tail`), '[redacted] tail');
});

test('more secret shapes are masked: names with SECRET/PASS/PWD/KEY/TOKEN/PAT/CREDENTIAL, docker login, signed URLs, payment/GitLab/npm tokens, JWE and ' +
  'unsigned tokens', () => {
  for (const [input, secret] of [['DB_PASSWORD=hunter2value', 'hunter2value'], ['export AWS_SECRET_ACCESS_KEY=abcd1234efgh', 'abcd1234efgh'],
    ['GITHUB_PAT: ghx9y8z7w6', 'ghx9y8z7w6'],
    ['MYSQL_PWD=topsecretpw', 'topsecretpw'], ['SERVICE_CREDENTIALS = s3cr3tvalue', 's3cr3tvalue'], ['docker login -u me -p dockerpass123 registry',
      'dockerpass123'],
    ['https://b.example/o?X-Amz-Signature=deadbeef0123&X-Amz-Credential=AKIAxxx%2F2026', 'deadbeef0123'], ['https://b.example/o?sig=abcSIG123xyz&x=1',
      'abcSIG123xyz'],
    ['key sk_live_abcdefghijkl1234 end', 'abcdefghijkl1234'], ['glpat-AbCdEf0123456789xyz',
      'AbCdEf0123456789xyz'], ['npm_abcdefghijklmnopqrstuvwxyz0123456789', 'abcdefghijklmnopqrstuvwxyz0123456789'],
    ['//registry.npmjs.org/:_authToken=npmTokenValue99', 'npmTokenValue99'], ['eyJhbGciOiJub25lIn0.eyJzdWIiOiIxIn0.', 'eyJzdWIiOiIxIn0'],
    ['eyJhbGciOiJSU0EtT0FFUCJ9.encryptedkey123.iv456.ciphertext789.tag000', 'ciphertext789']]) {
    assert.equal(maskSecrets(input).includes(secret), false, input);
  }
  assert.equal(maskSecrets('a normal sentence with the word keyboard and passing time'), 'a normal sentence with the word keyboard and passing time');
});
