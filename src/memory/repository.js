import { id, secret } from '../core/util.js';
import { digest, memoryHash } from './protocol.js';

// Additive tables in the main DB. Older Store versions can still open user_version=4.
const TABLES = ['items','revisions','changes','state','snapshots','connections','contexts','receipts','contracts'];
export class MemoryRepository {
  constructor(store) {
    this.store = store;
    for (const table of TABLES) store.db.exec(`CREATE TABLE IF NOT EXISTS memory_${table} (id TEXT PRIMARY KEY, project_id TEXT NOT NULL, data TEXT NOT NULL)`);
    store.db.exec('CREATE TABLE IF NOT EXISTS memory_meta (id TEXT PRIMARY KEY, data TEXT NOT NULL);');
    store.db.exec('CREATE TABLE IF NOT EXISTS memory_legacy_projects (id TEXT PRIMARY KEY);');
    for (const table of TABLES) store.db.exec(`CREATE INDEX IF NOT EXISTS memory_${table}_project ON memory_${table}(project_id)`);
    store.db.exec("CREATE INDEX IF NOT EXISTS memory_changes_sequence ON memory_changes(project_id,json_extract(data,'$.seq'))");
    store.db.exec("CREATE INDEX IF NOT EXISTS memory_receipts_recent ON memory_receipts(project_id,json_extract(data,'$.receivedAt') DESC)");
    store.db.exec("CREATE INDEX IF NOT EXISTS memory_items_recent ON memory_items(project_id,json_extract(data,'$.updatedAt') DESC,id)");
    for (const table of ['runs','deliveries','journal','journal_history']) store.db.exec(`CREATE INDEX IF NOT EXISTS memory_source_${table}_project ON ${table}(json_extract(data,'$.projectId'))`);
    if (!this.meta()) this.transaction(()=> {
      // Metadata only: distinguish pre-feature lazy projects from a new project whose post-commit notification was lost.
      store.db.exec('INSERT OR IGNORE INTO memory_legacy_projects(id) SELECT id FROM projects');
      this.setMeta({ sourceInstanceId: id(), feedEpoch: id(), signingKey: secret(), lineage: [] });
    });
  }
  meta() { return this.read('meta','identity'); }
  setMeta(value) { this.write('meta','identity',null,value); }
  read(table, key) { const row = this.store.db.prepare(`SELECT data FROM memory_${this.table(table)} WHERE id=?`).get(key); return row ? JSON.parse(row.data) : null; }
  table(table) { if (!TABLES.includes(table) && table !== 'meta') throw Error('invalid_memory_table'); return table; }
  all(table, projectId) {
    const sql = `SELECT data FROM memory_${this.table(table)}`;
    return (projectId === undefined ? this.store.db.prepare(sql).all() : this.store.db.prepare(sql+' WHERE project_id=?').all(projectId)).map(r=>JSON.parse(r.data));
  }
  write(table, key, projectId, value) {
    const sql = table === 'meta' ? 'INSERT INTO memory_meta(id,data) VALUES (?,?) ON CONFLICT(id) DO UPDATE SET data=excluded.data'
      : `INSERT INTO memory_${this.table(table)}(id,project_id,data) VALUES (?,?,?) ON CONFLICT(id) DO UPDATE SET data=excluded.data`;
    this.store.db.prepare(sql).run(...(table === 'meta' ? [key,JSON.stringify(value)] : [key,projectId,JSON.stringify(value)]));
  }
  remove(table, key) { this.store.db.prepare(`DELETE FROM memory_${this.table(table)} WHERE id=?`).run(key); }
  transaction(work) { return this.store.transaction(work); }
  count(table,projectId) { return this.store.db.prepare(`SELECT COUNT(*) AS n FROM memory_${this.table(table)} WHERE project_id=?`).get(projectId).n; }
  untrackedNewProjects() {
    return this.store.db.prepare('SELECT p.id FROM projects p WHERE NOT EXISTS(SELECT 1 FROM memory_legacy_projects l WHERE l.id=p.id) AND NOT EXISTS(SELECT 1 FROM memory_state s WHERE s.id=p.id)').all().map(r=>r.id);
  }
  head(projectId) {
    const row=this.store.db.prepare("SELECT data FROM memory_changes WHERE project_id=? ORDER BY json_extract(data,'$.seq') DESC LIMIT 1").get(projectId);
    return row?JSON.parse(row.data):{seq:0,id:'genesis',hash:'genesis'};
  }
  at(projectId,seq) {
    const row=this.store.db.prepare("SELECT data FROM memory_changes WHERE project_id=? AND json_extract(data,'$.seq')=?").get(projectId,seq);
    return row?JSON.parse(row.data):null;
  }
  page(table,projectId,{after=0,offset=0,limit=100}={}) {
    if(table==='changes') return this.store.db.prepare("SELECT data FROM memory_changes WHERE project_id=? AND json_extract(data,'$.seq')>? ORDER BY json_extract(data,'$.seq') LIMIT ?")
      .all(projectId,after,limit).map(r=>JSON.parse(r.data));
    return this.store.db.prepare(`SELECT data FROM memory_${this.table(table)} WHERE project_id=? ORDER BY id LIMIT ? OFFSET ?`).all(projectId,limit,offset).map(r=>JSON.parse(r.data));
  }
  recent(projectId,limit) {
    return this.store.db.prepare("SELECT data FROM memory_items WHERE project_id=? ORDER BY json_extract(data,'$.updatedAt') DESC,id LIMIT ?").all(projectId,limit).map(r=>JSON.parse(r.data));
  }
  change(projectId, op, item) {
    const head = this.head(projectId), row = { id:id(), seq:head.seq+1, projectId, op, memoryId:item.id, revision:item.revision,
      previousHash:head.hash, item: op === 'upsert' ? item : null };
    row.hash = digest(row); this.write('changes',row.id,projectId,row); return row;
  }
  upsert(projectId, item, at) {
    const old = this.read('items',item.id);
    // An observation never acquires today's specification through reprojection.
    if(old && item.lifetime==='history') {
      const editedJournal=item.sourceRefs.some(r=>r.sourceType==='user_note')&&item.applicability.specDigest!==null&&digest(item.facts)!==digest(old.facts);
      item={...item,applicability:editedJournal?item.applicability:old.applicability,createdAt:old.createdAt};
    }
    item = { ...item, revision: old ? old.revision+1 : 1, updatedAt:at };
    item.contentHash = memoryHash(item);
    if (old?.contentHash === item.contentHash) return old;
    this.write('items',item.id,projectId,item);
    this.write('revisions',`${item.sourceInstanceId}:${item.id}:${item.revision}`,projectId,item);
    this.change(projectId,'upsert',item); return item;
  }
  reset(reason, at) {
    return this.transaction(()=> {
      const old = this.meta(), next = { sourceInstanceId:id(), feedEpoch:id(), signingKey:secret(), lineage:[...old.lineage,
        { sourceInstanceId:old.sourceInstanceId, reason, at }] };
      this.setMeta(next);
      // Archive revisions/completion snapshots remain bound to their original instance.
      for (const table of ['connections','contexts','receipts','items','changes']) this.store.db.exec(`DELETE FROM memory_${table}`);
      for (const state of this.all('state')) this.write('state',state.projectId,state.projectId,{...state,built:false,status:'not_built',dirty:true,journalCursor:0,
        policy:{shareProjectMemory:false,useExternalContext:false}});
      return { sourceInstanceId:next.sourceInstanceId, feedEpoch:next.feedEpoch, previousInstanceId:old.sourceInstanceId };
    });
  }
  forget(projectId, at) {
    for (const c of this.all('connections',projectId)) {
      const valid=!c.revokedAt&&c.expiresAt>at&&c.goneAt===undefined;
      this.write('connections',c.id,projectId,{id:c.id,projectId,tokenHash:c.tokenHash,scopes:[],revokedAt:c.revokedAt||at,
        expiresAt:c.expiresAt??at,...(valid?{goneAt:at}:c.goneAt!==undefined?{goneAt:c.goneAt}:{})});
    }
    for (const table of TABLES.filter(t=>t!=='connections')) this.store.db.prepare(`DELETE FROM memory_${table} WHERE project_id=?`).run(projectId);
  }
}
