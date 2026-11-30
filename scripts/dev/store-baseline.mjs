// 저장소 성능 기준선(구조 개선 6번): 운영 DB를 읽기 전용으로 열어 임시 폴더에 사본(VACUUM INTO)을 만들고, 사본에서만 잰다. 운영 DB·운영 서버는 건드리지 않고, 끝나면 사본을 지운다.
// 사용: node scripts/dev/store-baseline.mjs [--data-dir <폴더>] [--runs 20] [--idle-seconds 20] [--json]
// 잰 것: 테이블별 all() 시간, /api/state/summary 지연(실제 서버 코드, 사본·임시 토큰·모델 호출 없음), 한가할 때 CPU(250ms마다 engine.tick(), 어댑터는 호출하면 실패하는 가짜).
import { DatabaseSync } from 'node:sqlite';
import { mkdtemp, rm, mkdir, stat } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { Store } from '../../src/core/store.js';
import { Engine } from '../../src/engine.js';
import { CliAdapters } from '../../src/agents/adapters.js';
import { startServer } from '../../src/web/server.js';

const arg = (name, fallback) => { const i = process.argv.indexOf(name); return i > 0 ? process.argv[i + 1] : fallback; };
const dataDir = arg('--data-dir', path.join(os.homedir(), 'Library/Application Support/AgentRoundtable')), runs = Number(arg('--runs', 20)), idleSeconds = Number(arg('--idle-seconds', 20));
const src = path.join(dataDir, 'roundtable.sqlite'), work = await mkdtemp(path.join(os.tmpdir(), 'rt-baseline-')), copy = path.join(work, 'roundtable.sqlite');
const ms = () => Number(process.hrtime.bigint() / 1000n) / 1000, pct = (list, p) => [...list].sort((a, b) => a - b)[Math.min(list.length - 1, Math.floor(list.length * p))];
// --profile: 단계(summary·tick)별로 저장소 호출(get·all·where)의 횟수·시간을 테이블별로 센다(캐시·색인을 어디에 둘지 정하는 근거).
const profile = process.argv.includes('--profile'), prof = {}, phase = { name: 'setup' };
const wrap = (name) => { const orig = Store.prototype[name];Store.prototype[name] = function (table, ...rest) {
  if (!profile) return orig.call(this, table, ...rest);
  const t0 = ms(), out = orig.call(this, table, ...rest), key = `${phase.name}:${name}:${table}`, e = prof[key] ??= { calls: 0, ms: 0, rows: 0 };
  e.calls++;e.ms += ms() - t0;e.rows += Array.isArray(out) ? out.length : out ? 1 : 0;return out; }; };
for (const name of ['get', 'all', 'where']) wrap(name);
const report = { source: path.basename(dataDir), copiedBytes: 0, rows: {}, allMs: {}, summary: {}, idle: {} };
let store, engine, web;
try {
  const live = new DatabaseSync(src, { readOnly: true });
  try { live.exec(`VACUUM INTO '${copy.replace(/'/g, "''")}'`); } finally { live.close(); }
  report.copiedBytes = (await stat(copy)).size;
  store = new Store(copy);
  for (const table of ['sessions', 'runs', 'deliveries', 'meta', 'projects', 'journal', 'journal_history']) {
    const t0 = ms(), rows = store.all(table);report.allMs[table] = +(ms() - t0).toFixed(1);report.rows[table] = rows.length;
  }
  const adapters = new CliAdapters();adapters.deliver = async () => { throw new Error('baseline: no model calls'); };
  await mkdir(path.join(work, 'data'));
  engine = new Engine(store, { adapters, quietTickMinMs: 1000 });engine.dataDir = path.join(work, 'data');
  web = await startServer({ store, engine, port: 0, defaultCwd: work });      // 임시 토큰(서버가 새로 만든 것). 운영 토큰은 쓰지 않는다
  const times = [];let bytes = 0;phase.name = 'summary';
  for (let i = 0; i < runs + 1; i++) {
    const t0 = ms(), response = await fetch(`${web.origin}/api/state/summary`, { headers: { Authorization: `Bearer ${web.adminToken}` } }), text = await response.text();
    if (i) times.push(ms() - t0);bytes = text.length;if (response.status !== 200) throw new Error(`summary ${response.status} ${text.slice(0, 300)}`);      // 첫 호출은 워밍업이라 뺀다
  }
  report.summary = { runs, bytes, p50: +pct(times, 0.5).toFixed(1), p95: +pct(times, 0.95).toFixed(1), max: +Math.max(...times).toFixed(1) };
  phase.name = 'tick';
  const cpu0 = process.cpuUsage(), wall0 = ms(), end = wall0 + idleSeconds * 1000;let ticks = 0;
  while (ms() < end) { await engine.tick().catch(() => {});ticks++;await new Promise(r => setTimeout(r, 250)); }
  const cpu = process.cpuUsage(cpu0), wall = ms() - wall0;
  report.idle = { seconds: +(wall / 1000).toFixed(1), ticks, cpuPercent: +(((cpu.user + cpu.system) / 1000) / wall * 100).toFixed(1) };
  if (profile) report.profile = Object.entries(prof).map(([k, v]) => ({ k, calls: v.calls, ms: +v.ms.toFixed(1), rows: v.rows })).sort((a, b) => b.ms - a.ms).slice(0, 14);
  report.note = '한가한 CPU는 tick만 잰 값(요청 처리·화면 접속 제외). 서버 프로세스 전체 CPU는 `ps`로 따로 본다.';
} finally {
  await web?.close().catch(() => {});await engine?.shutdown().catch(() => {});store?.close();await rm(work, { recursive: true, force: true });
}
console.log(process.argv.includes('--json') ? JSON.stringify(report) : JSON.stringify(report, null, 2));
