import test from 'node:test';
import assert from 'node:assert/strict';
import { diagnosticMessage } from '../src/core/diagnostics.js';

test('diagnostics preserve useful failure text while removing credential and identity values', () => {
  const cases = [
    'rollout is empty; OPENAI_API_KEY=private-test-value',
    'rollout is empty; API key: private-test-value',
    'rollout is empty; Authorization: Bearer private-test-value',
    'rollout is empty; "cookie":"a=private-test-value;b=other-value"',
    'rollout is empty; https://person:private-test-value@example.test/?token=private-test-value',
    'rollout is empty; account=user@example.test',
    'rollout is empty; eyJheader.payload.signature'
  ];
  for (const value of cases) {
    const result = diagnosticMessage(value);
    assert.match(result, /rollout is empty/);
    assert.equal(/private-test-value|other-value|user@example|eyJheader/.test(result), false);
  }
  assert.equal(diagnosticMessage('x'.repeat(4000)).length, 1600);
  assert.equal(diagnosticMessage('one\nforged log').includes('\n'), false);
});

test('command-line secrets are masked: space-separated flag values, -u/--user credentials, mysql -p, and well-known token prefixes', async () => {
  const { maskSecrets, diagnosticMessage } = await import('../src/core/diagnostics.js');
  const cases = [
    ['mysql --password hunter2 -h db', 'hunter2'],
    ['tool --passwd Sup3rS3cret run', 'Sup3rS3cret'],
    ['x --token abc123def456 y', 'abc123def456'],
    ['x --secret=s3cr3tvalue', 's3cr3tvalue'],
    ['run --api-key AAAABBBB --apikey CCCCDDDD', 'AAAABBBB'],
    ['x --auth zzTOPzz', 'zzTOPzz'],
    ['curl -u user:pw12345 https://example.com', 'pw12345'],
    ['curl --user admin:p@ssw0rd https://example.com', 'p@ssw0rd'],
    ['mysql -u root -phunter2 appdb', 'hunter2'],
    ['git clone ghp_abcdefghijklmnopqrstuvwxyz0123456789', 'ghp_abcdefghijklmnopqrstuvwxyz0123456789'],
    ['export T=github_pat_11ABCDEFG0abcdefghijklmnop_qrstuv', 'github_pat_11ABCDEFG0abcdefghijklmnop_qrstuv'],
    ['slack xoxb-1234567890-abcdefghij', 'xoxb-1234567890-abcdefghij'],
    ['aws key AKIAABCDEFGHIJKLMNOP here', 'AKIAABCDEFGHIJKLMNOP'],
    ['k=AIzaSyA1234567890abcdefghijklmnopqrstuvw', 'AIzaSyA1234567890abcdefghijklmnopqrstuvw'],
    ['plain sk-abcdefghijklmnopqrstuvwxyz1234', 'sk-abcdefghijklmnopqrstuvwxyz1234']
  ];
  for (const [input, secret] of cases) {
    assert.equal(maskSecrets(input).includes(secret), false, `${secret} must be masked in: ${input}`);
    assert.equal(diagnosticMessage(input).includes(secret), false, `diagnostic messages get the same masking: ${input}`);
  }
  assert.match(maskSecrets('mysql --password hunter2 -h db'), /--password \[redacted\] -h db/, 'only the value goes, the rest of the command stays readable');
});

test('login-link bootstrap tokens and PEM blocks (also when cut off) are masked, line breaks inside the block included', async () => {
  const { maskSecrets, diagnosticMessage } = await import('../src/core/diagnostics.js');
  const pem = '-----BEGIN PRIVATE KEY-----\nMIIEvQIBADANBgkqhkiG9w0BAQEFAASC\nabcdEFGH1234\n-----END PRIVATE KEY-----';
  for (const [input, secret] of [
    ['open http://127.0.0.1:4317/#bootstrap=tok3nValue123 now', 'tok3nValue123'],
    ['bootstrap: "quotedTok3n99"', 'quotedTok3n99'],
    [`key failed\n${pem}\nnext line`, 'MIIEvQIBADANBgkqhkiG9w0BAQEFAASC'],
    ['cert -----BEGIN CERTIFICATE-----\nMIIC1zCCAb+gAwIBAgIU\ncut off with no end', 'MIIC1zCCAb+gAwIBAgIU'],
    ['-----BEGIN RSA PRIVATE KEY-----\nZZZZ', 'ZZZZ']
  ]) {
    assert.equal(maskSecrets(input).includes(secret), false, `${secret} must be masked in: ${input}`);
    assert.equal(diagnosticMessage(input).includes(secret), false, secret);
  }
  assert.match(maskSecrets(`before\n${pem}\nafter`), /^before\n\[redacted-pem\]\nafter$/, 'text around the block stays');
  assert.match(maskSecrets('GET /#bootstrap=abc123 ok'), /\/#bootstrap=\[redacted\] ok/);
  assert.equal(maskSecrets('the bootstrap phase took 3s and -----BEGIN is just dashes'), 'the bootstrap phase took 3s and -----BEGIN is just dashes');
});

test('masking does not hide ordinary words, ports, long flags that only start with a secret-like word, or short look-alikes', async () => {
  const { maskSecrets } = await import('../src/core/diagnostics.js');
  const harmless = [
    'git commit -m "fix password reset" --author "Ann Lee"',
    'tool --password-file /tmp/p --token-limit 20 --auth-mode basic',
    'ssh -p 2222 host',
    'psql -p 5432 -U app',
    'the tokenizer and the secret garden were fine',
    'ghp_short AKIA123 xoxb-1 AIza',
    'curl -u only-user https://example.com',
    'npm run test -- --user-agent chrome',
    'mysqld started on port 3306'
  ];
  for (const text of harmless) assert.equal(maskSecrets(text), text, text);
});

test('more command-line shapes: --user=user:pw, any scheme with user:pass@, and quoted flag values', async () => {
  const { maskSecrets } = await import('../src/core/diagnostics.js');
  const secrets = [
    ['curl --user=admin:p4ssw0rd https://example.com', 'p4ssw0rd'],
    ['psql postgres://app:dbS3cret@db.local:5432/x', 'dbS3cret'],
    ['mysql://root:rootPW@127.0.0.1/x', 'rootPW'],
    ['redis://:onlypass@cache:6379', 'onlypass'],
    ['amqps://guest:guestPW@mq/vhost', 'guestPW'],
    ['tool --api-key "two words secret" next', 'words'],
    ["tool --api-key 'single quoted secret' next", 'quoted'],
    ['tool --token="a b c secret" next', 'secret'],
    ["tool --password='with space' next", 'space']
  ];
  for (const [input, secret] of secrets) assert.equal(maskSecrets(input).includes(secret), false, `${secret} must be masked in: ${input}`);
  assert.match(maskSecrets('tool --api-key "two words" next'), /--api-key \[redacted\] next/, 'the quotes go with the value, the rest stays');
  const harmless = [
    'https://host/path:with@sign',
    'see https://example.com/a:b@c and ftp://files.example/x',
    'tool --user=alice --note "two words"',
    'tool --api-key-file "my file.txt"'
  ];
  for (const text of harmless) {
    assert.equal(maskSecrets(text), text, text);
  }
});
