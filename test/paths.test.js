import test from 'node:test';
import assert from 'node:assert/strict';
import { readdir, readFile } from 'node:fs/promises';
import path from 'node:path';
import { dataPaths } from '../src/core/paths.js';

test('data folder file names are fixed (they match data already on disk) and the nativeId/session variants are built from them', () => {
  const p = dataPaths('/data'), name = file => path.relative('/data', file);
  assert.deepEqual(Object.fromEntries(Object.entries(p).filter(([, v]) => typeof v === 'string').map(([k, v]) => [k, name(v)])), {
    dir: '', connection: 'connection.json', lock: 'daemon.lock', database: 'roundtable.sqlite', journalHistory: 'journal-history',
    resourceServer: 'resource-server.json', resourceCredentials: 'resource-server-credentials.json', resourceManifest: 'resource-agent-connections.json',
    joinClient: 'join-client.json', joinDevice: 'join-device-credential.json', joinObservation: 'join-observation.json',
    authDir: 'auth', login: 'auth/login.json',
    publicOrigin: 'auth/public.json', access: 'auth/access.json',
    certsDir: 'certs', hostCert: 'certs/host-cert.pem', hostKey: 'certs/host-key.pem',
    hostCertNext: 'certs/host-cert.next.pem', hostKeyNext: 'certs/host-key.next.pem',
    appContext: 'app-context.json', vapid: 'auth/vapid.json', pushSubscriptions: 'auth/push-subscriptions.json',
    serverLog: 'server.log', externalAccessDir: 'external-access', observationListener: 'observation-listener.json' });
  assert.equal(name(p.resourceAgent('abc')), 'resource-agent-abc.json');assert.equal(name(p.helper('xyz')), 'helper-xyz.json');
});

test('no module outside core/paths.js spells a data folder file name itself', async () => {
  const names = [
    'connection.json', 'daemon.lock', 'roundtable.sqlite', 'journal-history', 'resource-server.json', 'resource-server-credentials.json',
    'resource-agent-connections.json', 'resource-agent-', 'join-client.json', 'join-device-credential.json', 'join-observation.json', 'login.json',
    'public.json', 'app-context.json', 'vapid.json', 'push-subscriptions.json', 'host-cert.pem', 'host-key.pem', 'host-cert.next.pem', 'host-key.next.pem',
    'observation-listener.json'
  ];
  const leaks = [];
  for (const entry of await readdir(new URL('../src/', import.meta.url), { recursive: true })) {
    if (!entry.endsWith('.js') || entry === path.join('core', 'paths.js')) continue;
    const text = await readFile(new URL(`../src/${entry}`, import.meta.url), 'utf8');
    for (const line of text.split('\n')) {
      if (/^\s*\/\//.test(line) || /^\s*\/?\*/.test(line)) continue;
      const code = line.replace(/\/\/.*$/, '').replace(/'[^']*[가-힣][^']*'/g, "''").replace(/`[^`]*[가-힣][^`]*`/g, '``');      // 한국어 안내 문구 안의 파일 이름은 제외
      for (const name of names) if (code.includes(name)) leaks.push(`${entry}: ${name}`);
    }
  }
  assert.deepEqual(leaks, []);
});
