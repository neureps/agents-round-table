// 실제 프로젝트의 저장된 요청이 답 언어 덧붙임에 영향을 받는지 확인한다(읽기 전용, 결과는 화면에만).
// 사용: node scripts/dev/reply-language-check.mjs <DB 사본 파일> <프로젝트 id>
// 운영 DB를 직접 열지 말고 백업 사본을 준다. 저장된 요청 본문은 출력하지 않고 건수와 차이만 센다.
import { DatabaseSync } from 'node:sqlite';
import { withReplyLanguage } from '../../src/core/reply-language.js';

const [file, projectId] = process.argv.slice(2);
if (!file || !projectId) { console.error('usage: reply-language-check.mjs <database copy> <project id>'); process.exit(2); }
const db = new DatabaseSync(file, { readOnly: true });
const read = (table, id) => { const row = db.prepare(`SELECT data FROM ${table} WHERE id = ?`).get(id); return row ? JSON.parse(row.data) : null; };
const store = { get: read };
const project = read('projects', projectId);
if (!project) { console.error('project not found'); process.exit(2); }
const runs = new Set(db.prepare('SELECT id, data FROM runs').all().filter(r => JSON.parse(r.data).projectId === projectId).map(r => r.id));
let checked = 0, changed = 0;
for (const row of db.prepare('SELECT data FROM deliveries').all()) {
  const delivery = JSON.parse(row.data);
  if (delivery.projectId !== projectId && !runs.has(delivery.runId)) continue;
  for (const body of [delivery.body, delivery.sentBody]) {
    if (typeof body !== 'string') continue;
    checked += 1;
    const out = withReplyLanguage(store, { ...delivery, body });
    if (out.body !== body) changed += 1;
  }
}
db.close();
console.log(`language ${project.language ?? 'ko (not set)'} · request texts checked ${checked} · changed ${changed}`);
process.exit(project.language !== 'en' && changed ? 1 : 0);
