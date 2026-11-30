import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { Store } from '../src/core/store.js';
import { installClosedDbGuard, isClosedDbError } from '../src/core/closed-db-guard.js';

// DB를 닫은 뒤 대기 중이던 작업이 프로세스를 죽이지 않는다(그 오류만). 다른 오류는 그대로 던진다.
test('the real error a closed store throws is recognised, and only that error is swallowed by the process guard', () => {
  const store = new Store();store.close();
  let thrown;try { store.event('x', {}, 1); } catch (error) { thrown = error; }
  assert.ok(isClosedDbError(thrown), 'closed store: ' + thrown?.message);
  const proc = new EventEmitter(), lines = [];
  const guard = installClosedDbGuard(proc, line => lines.push(line));
  assert.doesNotThrow(() => proc.emit('unhandledRejection', thrown));
  assert.doesNotThrow(() => proc.emit('uncaughtException', thrown));
  assert.equal(guard.count(), 2);assert.equal(lines.length, 2);assert.match(lines[0], /닫힌 DB 무시/);
  assert.throws(() => proc.emit('unhandledRejection', new Error('다른 오류')), /다른 오류/);
  assert.throws(() => proc.emit('uncaughtException', new TypeError('x')), /x/);
});
test('a late timer that writes to a closed store does not kill a process that has the guard (child process)', async () => {
  const { spawnSync } = await import('node:child_process');
  const code = `import { Store } from './src/core/store.js';import { installClosedDbGuard } from './src/core/closed-db-guard.js';
    installClosedDbGuard();const s = new Store();s.close();
    setTimeout(() => { s.event('late', {}, 1); }, 10);
    Promise.resolve().then(() => new Promise(r => setTimeout(r, 20))).then(() => s.event('late2', {}, 1));
    setTimeout(() => { console.log('alive'); }, 80);`;
  const done = spawnSync(process.execPath, ['--input-type=module', '-e', code], { cwd: new URL('..', import.meta.url).pathname, encoding: 'utf8', timeout: 20000 });
  assert.equal(done.status, 0, done.stderr);assert.match(done.stdout, /alive/);assert.match(done.stderr, /닫힌 DB 무시/);
  const bare = spawnSync(process.execPath, ['--input-type=module', '-e', code.replace('installClosedDbGuard();', '')], { cwd: new URL('..', import.meta.url).pathname, encoding: 'utf8', timeout: 20000 });
  assert.notEqual(bare.status, 0, 'without the guard the same late write kills the process');
});
