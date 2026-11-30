import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { projectFromHash, routeProjectHash } from '../public/lib/project-hash.js';

// 결함 126: #project/<id> 주소로 새로 열면 홈이 떴다.
const id = '0badc0de-1111-4222-8333-123456789abc';
const route = hash => { const calls = [];const handled = routeProjectHash({ hash, projects: [{ id }], open: got => calls.push(['open', got]), home: () => calls.push(['home']) });return { handled, calls }; };

test('a project address opens that project; an unknown project goes home; other addresses are left alone', () => {
  assert.deepEqual(route(`#project/${id}`), { handled: true, calls: [['open', id]] });
  assert.deepEqual(route(`#project/${id}/`), { handled: true, calls: [['open', id]] });
  assert.deepEqual(route('#project/00000000-0000-4000-8000-000000000000'), { handled: true, calls: [['home']] });
  for (const hash of [`#project/${id}/intake`, `#project/${id}/activity`, '#decision=0123456789abcdef', '', '#bootstrap=x']) assert.deepEqual(route(hash), { handled: false, calls: [] }, hash);
  assert.equal(projectFromHash('#project/<x>'), null);
});

test('the first load and later address changes both read the project address before the other pages', async () => {
  for (const file of ['public/core.js', 'public/app.js']) assert.match(await readFile(file, 'utf8'), /openProjectFromHash\(\)\|\|openIntakeFromHash\(\)\|\|openActivityFromHash\(\)/, file);
});
