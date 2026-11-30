import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import os from 'node:os';
import { defaultPort, PORT_ENV } from '../src/core/ports.js';
import { defaultDataDirectory } from '../src/core/util.js';

// 결함 8(D45): 예약 서버(4320)·합류(4321)·관측(4318) 포트가 코드에 고정돼 임시 서버가 운영과 같은 주소에 붙으려 했다.
test('defect 8: the operating data folder keeps the fixed default ports; any other data folder gets an OS-chosen port unless the environment says otherwise', () => {
  const operating = { ROUNDTABLE_DATA_DIR: defaultDataDirectory() };
  assert.deepEqual([defaultPort('resource', {}), defaultPort('join', {}), defaultPort('observation', {})], [4320, 4321, 4318], 'no data folder set: the operating default folder');
  assert.equal(defaultPort('resource', operating), 4320);
  const temp = { ROUNDTABLE_DATA_DIR: path.join(os.tmpdir(), 'rt-ports-x') };
  for (const kind of ['resource', 'join', 'observation']) assert.equal(defaultPort(kind, temp), 0, `${kind}: a temporary folder never uses the fixed default`);
  assert.equal(defaultPort('resource', { ...temp, [PORT_ENV.resource]: '4999' }), 4999);
  assert.equal(defaultPort('join', { ...operating, [PORT_ENV.join]: '0' }), 0);
  assert.throws(() => defaultPort('join', { [PORT_ENV.join]: 'abc' }), /포트/);
  assert.throws(() => defaultPort('join', { [PORT_ENV.join]: '70000' }), /포트/);
});
