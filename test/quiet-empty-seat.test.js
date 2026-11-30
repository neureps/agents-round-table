import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, realpath } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { quietMissing } from '../src/goals/quiet-v2.js';
import { goalsFinished } from '../public/shared/seat-state.js';

// 결함 129: 끝난 목표만 있는 두 명 팀(작업자 자리가 비어 있고 정리 기록이 없는 옛 데이터)은 방해금지를 켤 때 작업자가 없다고 하지 않는다.
test('an empty worker seat is fine when the worker is configured and no goal is open; the Reviewer sentence stays', async () => {
  const folder = await realpath(await mkdtemp(path.join(os.tmpdir(), 'rt-seat-')));
  const lead = { id: 'lead', provider: 'codex', mode: 'read-only', transport: 'managed', interface: 'cli' };
  const check = (roles, runs) => quietMissing({ store: { get: (table, id) => (table === 'sessions' && id === 'lead' ? lead : null), all: () => [], peekWhere: () => runs } },
    { id: 'p', autonomyPolicy: { revision: 1, folder }, roles }).map(item => item.field);
  const pair = { preset: 'pair', leadSessionId: 'lead', reviewerSessionId: 'lead', worker: { provider: 'codex' } };
  const done = [{ status: 'completed' }, { status: 'cancelled' }];
  assert.deepEqual(check(pair, done), ['roles.reviewer'], 'no stored worker id');
  assert.deepEqual(check({ ...pair, workerSessionId: 'gone' }, done), ['roles.reviewer'], 'a released worker without a cleanup record');
  assert.deepEqual(check({ ...pair, workerSessionId: 'gone' }, [...done, { status: 'blocked' }]), ['roles.worker', 'roles.reviewer'], 'an open goal lost its worker');
  assert.deepEqual(check({ ...pair, worker: undefined }, done), ['roles.worker', 'roles.reviewer'], 'nothing configured to make one from');
  assert.equal(goalsFinished(done), true);assert.equal(goalsFinished([]), false);assert.equal(goalsFinished([{ status: 'stopped_hard' }]), false);
});
