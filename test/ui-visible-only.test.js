import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';

const read = path => readFile(new URL(`../public/${path}`, import.meta.url), 'utf8');

test('F4: the screens that call the server while drawing (goals, sessions, home, intake) draw only while visible, and view() draws each on entry', async () => {
  const goals = await read('views/project/goals.js'), sessions = await read('views/sessions.js'), core = await read('core.js'), home = await read('views/home.js'), intake = await read('views/intake-page.js');
  assert.match(goals, /export function renderGoals\(\) \{\n  if\(!ui\.state\|\|ui\.currentView!=='goals'\)return;/);
  assert.match(sessions, /export function renderSessions\(\) \{\n  if \(!ui\.state \|\| ui\.currentView !== 'sessions'\) return;/);
  assert.match(home, /export function renderHome\(\) \{\n  if \(!ui\.state \|\| ui\.currentView !== 'home'\) return;/);
  assert.match(intake, /ui\.currentView !== 'intake'/);
  assert.match(core, /if\(name==='sessions'\)\{\n    renderSessions\(\);/);
  assert.match(core, /if\(name==='goals'\) renderGoals\(\);/);
  assert.match(core, /if\(name==='home'\)renderHome\(\);/);
});
