import test from 'node:test';
import assert from 'node:assert/strict';
import { compilePolicy } from '../src/goals/policy-model.js';
import { permissionsInput, codexPermissions } from '../src/agents/providers/codex-permissions.js';

const unique = list => [...new Set(list)];
// 옛 permissionsInput(7번 이전 그대로)
function oldInput(project, session) {
  const policy = project?.autonomyPolicy || {}, shell = policy.shell || {};
  const readExclude = Array.isArray(policy.readExclude) ? policy.readExclude : project?.intake?.readExclude || [];
  const writeFolders = Array.isArray(policy.writeFolders) ? policy.writeFolders : [];
  const roots = unique([session?.cwd, project?.intake?.folder, policy.folder, ...(policy.readFolders || []), ...writeFolders].filter(f => typeof f === 'string' && f.startsWith('/')));
  return { readExclude, writeFolders, network: shell.workFolder === true && (shell.network === true || shell.localServer === true), roots, mode: session?.mode === 'read-only' ? 'read-only' : 'workspace-write' };
}

const projects = [null, {}, { intake: { folder: '/w', readExclude: ['*.secret'] } }, { intake: { folder: '/w', readExclude: ['a'] }, autonomyPolicy: {} },
  { autonomyPolicy: { folder: '/p', readFolders: ['/r1', 'rel'], writeFolders: ['/w1'], readExclude: ['sealed-eval*'], shell: { workFolder: true, network: true } } },
  { intake: { folder: '/w', readExclude: ['x'] }, autonomyPolicy: { readExclude: 'oops', writeFolders: 'oops', readFolders: ['/r2'], shell: { workFolder: true, localServer: true } } },
  { autonomyPolicy: { shell: { network: true } } }, { autonomyPolicy: { shell: { workFolder: false, localServer: true } } }, { autonomyPolicy: { readExclude: [], writeFolders: [] } }];
const sessions = [undefined, {}, { cwd: '/s' }, { cwd: '/w', mode: 'read-only' }, { cwd: 'relative', mode: 'workspace-write' }];

test('7 minimal: permissionsInput derived from compilePolicy equals the old input for every project x session shape, and the profile id is unchanged', () => {
  let n = 0;
  for (const project of projects) for (const session of sessions) {
    const now = permissionsInput(project, session), old = oldInput(project, session);
    assert.deepEqual(now, old, JSON.stringify([project, session]));
    assert.equal(JSON.stringify(codexPermissions(now)), JSON.stringify(codexPermissions(old)));
    n++;
  }
  assert.equal(n, projects.length * sessions.length);
});
test('7 minimal: compilePolicy names roots, shell switches and network', () => {
  const c = compilePolicy(projects[4], { cwd: '/s' });
  assert.deepEqual(c.roots, { work: ['/s', '/p'], read: ['/r1', 'rel'], write: ['/w1'] });
  assert.deepEqual(c.shell, { workFolder: true, network: true, localServer: false });
  assert.equal(c.networkWanted, true);assert.deepEqual(c.allRoots, ['/s', '/p', '/r1', '/w1']);
  assert.equal(compilePolicy(null).networkWanted, false);assert.deepEqual(compilePolicy(null).readExclude, []);
});

import os from 'node:os';
import nodePath from 'node:path';
import { realpathSync } from 'node:fs';
import { needsGap, normalizeNeeds } from '../src/goals/quiet/needs.js';
import { withinPrefix } from '../src/core/path-inside.js';
import { parseAllowedCommand } from '../src/goals/quiet/allowed-commands.js';

// 옛 needsGap(7번 이전 그대로)
const expand = value => (value === '~' || value.startsWith('~/') ? nodePath.join(os.homedir(), value.slice(1)) : value);
const real = value => { try { return realpathSync(value); } catch { return nodePath.resolve(value); } };
function oldNeedsGap(project, needs) {
  const policy = project?.autonomyPolicy || {}, work = project?.intake?.folder || policy.folder || '';
  const readFolders = (project?.autonomyPolicy ? policy.readFolders || [] : project?.intake?.readFolders || []).map(real);
  const safe = new Set([...(policy.tools?.safeCommands || []), ...(policy.tools?.testCommands || [])]);
  return normalizeNeeds(needs).filter(need => {
    if (need.kind === 'readFolder') {
      const folder = nodePath.isAbsolute(expand(need.value)) ? real(expand(need.value)) : null;
      return !(folder && ((work && withinPrefix(folder, real(work))) || readFolders.some(root => withinPrefix(folder, root)) || (policy.writeFolders || []).some(root => withinPrefix(folder, real(root)))));
    }
    if (need.kind === 'safeCommand') return !safe.has(need.value);
    if (need.kind === 'shell') return policy.shell?.[need.value] !== true;
    if (need.kind === 'writeFolder') { const folder = real(expand(need.value));return !((work && withinPrefix(folder, real(work))) || (policy.writeFolders || []).some(root => withinPrefix(folder, real(root)))); }
    if (need.kind === 'allowedCommand') { const parsed = parseAllowedCommand(need.value);return !(parsed.canonical && (policy.allowedCommands || []).includes(parsed.canonical)); }
    return true;
  });
}
test('7: needsGap through compilePolicy equals the old needsGap for every project shape x need', () => {
  const folders = [undefined, '/w', '/w/sub'];
  const projectsFor = [];
  for (const intakeFolder of folders) for (const policyFolder of folders) for (const hasPolicy of [false, true]) for (const readFolders of [undefined, [], ['/r1'], ['/w/sub']]) for (const writeFolders of [undefined, ['/o']]) for (const intakeRead of [undefined, ['/ir']]) {
    const project = { intake: { ...(intakeFolder ? { folder: intakeFolder } : {}), ...(intakeRead ? { readFolders: intakeRead } : {}) } };
    if (hasPolicy) project.autonomyPolicy = { ...(policyFolder ? { folder: policyFolder } : {}), ...(readFolders ? { readFolders } : {}), ...(writeFolders ? { writeFolders } : {}), shell: { workFolder: true }, tools: { safeCommands: ['git-status'], testCommands: ['npm-test'] }, allowedCommands: [] };
    projectsFor.push(project);
  }
  projectsFor.push(null, {}, { autonomyPolicy: {} });
  const needs = [{ kind: 'readFolder', value: '/w/x' }, { kind: 'readFolder', value: '/r1/a' }, { kind: 'readFolder', value: '/ir/z' }, { kind: 'readFolder', value: '/o/q' }, { kind: 'readFolder', value: '/nowhere' }, { kind: 'readFolder', value: 'rel/path' },
    { kind: 'writeFolder', value: '/w/out' }, { kind: 'writeFolder', value: '/o/x' }, { kind: 'writeFolder', value: '/other' }, { kind: 'safeCommand', value: 'git-status' }, { kind: 'safeCommand', value: 'zzz' },
    { kind: 'shell', value: 'workFolder' }, { kind: 'shell', value: 'network' }, { kind: 'network', value: 'x' }, { kind: 'modelCopy', value: 'y' }, { kind: 'allowedCommand', value: '/usr/bin/shasum -a 256 <read>' }];
  let n = 0;
  for (const project of projectsFor) for (const need of needs) { assert.deepEqual(needsGap(project, [need]), oldNeedsGap(project, [need]), JSON.stringify([project, need]));n++; }
  assert.ok(n > 1000);
});
test('7: for a project without an autonomy policy the compiled read folders come from the intake (the Codex profile follows the same rule as needsGap)', () => {
  const c = compilePolicy({ intake: { folder: '/w', readFolders: ['/ir'] } }, { cwd: '/s' });
  assert.deepEqual(c.roots.read, ['/ir']);assert.ok(c.allRoots.includes('/ir'));
  assert.deepEqual(compilePolicy({ intake: { readFolders: ['/ir'] }, autonomyPolicy: { readFolders: ['/p'] } }).roots.read, ['/p'], 'a policy wins');
});
