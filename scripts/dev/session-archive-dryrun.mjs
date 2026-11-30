// 세션 보관 dry-run(구조 개선 9번 3단계 준비): 운영 DB를 읽기 전용으로 열어 임시 사본(VACUUM INTO)을 만들고, 사본에서만 센다. 운영 DB·서버는 건드리지 않고 아무것도 옮기거나 지우지 않는다.
// 사용: node scripts/dev/session-archive-dryrun.mjs [--data-dir <폴더>] [--days 30,14,7,3] [--json]
// 출력: 기간별(마지막 사용 뒤 N일) 보관 후보 수, 함께 옮길 행(전달·이벤트·대화 스트림·목표 참조·세션 이력)의 테이블별 개수와 JSON 크기(바이트), 후보에서 빠진 이유별 개수.
import { DatabaseSync } from 'node:sqlite';
import { mkdtemp, rm, mkdir, stat } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { existsSync } from 'node:fs';
import { Store } from '../../src/core/store.js';
import { Engine } from '../../src/engine.js';
import { CliAdapters } from '../../src/agents/adapters.js';
import { sessionRetentionCandidates, DAY_MS } from '../../src/goals/session-retention.js';
import { sessionUsageBlockers } from '../../src/agents/session-usage.js';

const arg = (name, fallback) => { const i = process.argv.indexOf(name); return i > 0 ? process.argv[i + 1] : fallback; };
const dataDir = arg('--data-dir', path.join(os.homedir(), 'Library/Application Support/AgentRoundtable')), days = String(arg('--days', '30,14,7,3')).split(',').map(Number);
const work = await mkdtemp(path.join(os.tmpdir(), 'rt-sessarch-')), copy = path.join(work, 'roundtable.sqlite');
let store, engine;
try {
  const live = new DatabaseSync(path.join(dataDir, 'roundtable.sqlite'), { readOnly: true });
  try { live.exec(`VACUUM INTO '${copy.replace(/'/g, "''")}'`); } finally { live.close(); }
  store = new Store(copy);
  const adapters = new CliAdapters();adapters.deliver = async () => { throw new Error('dry-run: no model calls'); };
  await mkdir(path.join(work, 'data'));engine = new Engine(store, { adapters });engine.dataDir = path.join(work, 'data');
  const now = engine.now(), sessions = store.all('sessions'), report = { externalConnected: existsSync('/Volumes/Data'), now, sessions: sessions.length, periods: [] };
  const size = rows => rows.reduce((n, r) => n + Buffer.byteLength(JSON.stringify(r)), 0);
  for (const d of days) {
    const candidates = sessionRetentionCandidates(engine, { days: d, now }), ids = new Set(candidates.map(c => c.id));
    const deliveries = store.all('deliveries').filter(x => ids.has(x.sessionId));
    const deliveryIds = new Set(deliveries.map(x => x.id));
    const events = store.db.prepare('SELECT seq, at, kind, data FROM events').all().filter(e => { try { const data = JSON.parse(e.data);return ids.has(data.sessionId) || deliveryIds.has(data.deliveryId); } catch { return false; } });
    const runsRef = store.all('runs').filter(r => engine.runSessionIds(r).some(id => ids.has(id)));
    const streamRows = [...deliveryIds].reduce((n, id) => n + Number(store.streamDb?.prepare('SELECT COUNT(1) AS n FROM stream_events WHERE delivery_id=?').get(String(id)).n || 0), 0);
    const history = store.all('meta').filter(m => m.kind === 'session-history' && ids.has(String(m.id).slice('session-history:'.length)));
    const skipped = { recentUse: 0, blocked: 0, archived: 0, chatBound: 0 }, chatBound = new Set(store.all('projects').map(p => p.chatSession?.sessionId).filter(Boolean));
    for (const s of sessions) {
      if (ids.has(s.id)) continue;
      if (s.archivedAt) skipped.archived++;
      else if (chatBound.has(s.id)) skipped.chatBound++;
      else if (now - (Math.max(Number(s.lastSeen) || 0, Number(s.createdAt) || 0, ...store.where('deliveries', 'sessionId', s.id).map(x => Math.max(Number(x.finishedAt) || 0, Number(x.createdAt) || 0)))) < d * DAY_MS) skipped.recentUse++;
      else if (sessionUsageBlockers(engine, s).length) skipped.blocked++;
    }
    report.periods.push({ days: d, candidates: candidates.length, byRole: candidates.reduce((m, c) => ({ ...m, [c.role || '-']: (m[c.role || '-'] || 0) + 1 }), {}),
      rows: { sessions: candidates.length, deliveries: deliveries.length, events: events.length, streamEvents: streamRows, endedRunsReferencing: runsRef.length, sessionHistory: history.length },
      bytes: { sessions: size(sessions.filter(s => ids.has(s.id))), deliveries: size(deliveries), events: size(events) }, skippedBecause: skipped });
  }
  report.oldestSessionAgeDays = sessions.length ? Math.floor((now - Math.min(...sessions.map(s => Number(s.createdAt) || now))) / DAY_MS) : 0;
  console.log(process.argv.includes('--json') ? JSON.stringify(report) : JSON.stringify(report, null, 2));
} finally { await engine?.shutdown().catch(() => {});store?.close();await rm(work, { recursive: true, force: true }); }
