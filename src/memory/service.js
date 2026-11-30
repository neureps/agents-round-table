import { check } from '../core/util.js';
import { maskSecrets } from '../core/diagnostics.js';
import { MemoryRepository } from './repository.js';
import { projectItems, specDigest } from './projector.js';
import { bytes, digest, fail, LIMITS, markdown, shareItem, tokenDecode, tokenEncode } from './protocol.js';
import { m } from '../../public/i18n/index.js';

const DEFAULT_POLICY = Object.freeze({shareProjectMemory:false,useExternalContext:false});
export class ProjectMemory {
  constructor({store,now=Date.now}) {
    this.store=store; this.now=now; this.repo=new MemoryRepository(store); this.pending=new Set(); this.closed=false;
    store.watch(['projects','runs','deliveries','journal']);
    this.listener=({table,previous,next})=> {
      if (JSON.stringify(previous)===JSON.stringify(next)) return;
      const projectId=table==='projects'?next.id:next.projectId||(next.runId?store.get('runs',next.runId)?.projectId:null);
      if (projectId) {
        const observed=structuredClone(next),newVersion=table==='runs'&&(!previous||previous.version!==next.version);
        store.afterCommit(()=> {
          try {
            if(newVersion) {
              const p=store.get('projects',projectId), key=`${observed.id}:${observed.version}`;
              if(p&&!this.repo.read('contracts',key)) this.repo.write('contracts',key,projectId,{id:key,specDigest:specDigest(p)});
            }
            if(table==='journal'&&observed.notes&&previous?.notes!==observed.notes) {
              const p=store.get('projects',projectId),key=`journal:${observed.id}:${observed.revision}`;
              if(p&&!this.repo.read('contracts',key)) this.repo.write('contracts',key,projectId,{id:key,specDigest:specDigest(p)});
            }
          } catch { this.store.diagnostics.push('memory contract capture unavailable'); }
          finally { this.markDirty(projectId,table==='projects'&&!previous); }
        });
      }
    };
    store.on('change',this.listener);
    // Existing built projects only; no implicit backfill of all old projects.
    for (const s of this.repo.all('state')) {
      if(!store.get('projects',s.projectId)) this.repo.transaction(()=>this.repo.forget(s.projectId,this.now()));
      else if(s.built||s.autoBuild) this.markDirty(s.projectId);
    }
    for(const projectId of this.repo.untrackedNewProjects()) this.markDirty(projectId,true);
  }
  close() { this.closed=true; this.store.off('change',this.listener); }
  state(projectId) { return this.repo.read('state',projectId)||{projectId,built:false,status:'not_built',policy:{...DEFAULT_POLICY}}; }
  project(projectId) { const p=this.store.get('projects',projectId); if(!p) fail('project_not_found',404); return p; }
  markDirty(projectId,isNew=false) {
    const s=this.state(projectId);
    this.repo.write('state',projectId,projectId,{...s,dirty:true,autoBuild:s.autoBuild||isNew,generation:(s.generation||0)+1});
    this.schedule(projectId);
  }
  schedule(projectId) {
    if (this.closed||this.pending.has(projectId)) return;
    this.pending.add(projectId);
    queueMicrotask(()=> {
      this.pending.delete(projectId); if(this.closed) return;
      try {
        if(!this.store.get('projects',projectId)) { this.repo.transaction(()=>this.repo.forget(projectId,this.now())); return; }
        const state=this.state(projectId);
        if(state.built||state.autoBuild) this.rebuild(projectId);
      } catch { this.store.diagnostics.push('project memory projection needs repair'); }
    });
  }
  rebuild(projectId) {
    this.project(projectId);
    try {
      const project=this.project(projectId), old=this.state(projectId);
      if(old.built&&!old.dirty&&old.status==='ready') return old;
      const select=(table,extra='',args=[])=>this.store.db.prepare(`SELECT rowid AS seq,data FROM ${table} WHERE json_extract(data,'$.projectId')=? ${extra}`).all(projectId,...args).map(r=>({seq:r.seq,...JSON.parse(r.data)}));
      const runs=select('runs').map(({seq,...r})=>r), history=select('journal_history','AND rowid>? ORDER BY rowid ASC',[old.journalCursor||0]);
      const historicalRuns=history.filter(h=>h.run).map(h=>h.run);
      const archived=new Map(history.filter(h=>h.delivery).map(h=>[h.delivery.id,h.delivery]));
      if(!old.built) for(const d of this.store.db.prepare("SELECT data FROM deliveries WHERE json_extract(data,'$.projectId')=? OR json_extract(data,'$.runId') IN (SELECT id FROM runs WHERE json_extract(data,'$.projectId')=?)").all(projectId,projectId).map(r=>JSON.parse(r.data))) archived.set(d.id,d);
      const contracts=Object.fromEntries(this.repo.all('contracts',projectId).map(c=>[c.id,c.specDigest]));
      for(const r of runs) if(r.lastDeliveryId&&!archived.has(r.lastDeliveryId)) { const d=this.store.get('deliveries',r.lastDeliveryId);if(d)archived.set(d.id,d); }
      const journals=select('journal').map(({seq,...entry})=>entry);
      const {items,warnings}=projectItems({project,runs,deliveries:[...archived.values()],historicalRuns,journals,sourceInstanceId:this.repo.meta().sourceInstanceId,contracts});
      const at=new Date(this.now()).toISOString();
      return this.repo.transaction(()=> {
        // Source existence is checked again before any derived write, including delayed jobs.
        this.project(projectId);
        for (const item of items) { const saved=this.repo.upsert(projectId,item,at); shareItem(saved); }
        const currentNotes=new Set(items.filter(i=>i.kind==='note').map(i=>i.id)),journalIds=new Set(journals.map(j=>j.id));
        for(const item of this.repo.all('items',projectId)) if(item.kind==='note'&&!item.withdrawn&&!currentNotes.has(item.id)
          &&item.sourceRefs.some(r=>r.sourceType==='agent_report'&&archived.has(r.deliveryId)||r.sourceType==='user_note'&&journalIds.has(r.entryId))) {
            this.repo.upsert(projectId,{...item,epistemicStatus:'withdrawn',withdrawn:{at,reason:'source_note_replaced_or_removed',replacementIds:[]}},at);
          }
        const currentContexts=new Set(items.filter(i=>i.lifetime==='working').map(i=>i.id));
        for (const item of this.repo.all('items',projectId)) if(item.lifetime==='working'&&!currentContexts.has(item.id)) {
          this.repo.remove('items',item.id); this.repo.change(projectId,'tombstone',item);
        }
        const state={...old,built:true,status:'ready',dirty:false,journalCursor:history.at(-1)?.seq||old.journalCursor||0,error:null,warnings:warnings.slice(-20),updatedAt:at};
        this.repo.write('state',projectId,projectId,state);
        if(project.completion?.status==='verified') {
          const key=`${this.repo.meta().sourceInstanceId}:${projectId}:${digest(project.completion)}`;
          if(!this.repo.read('snapshots',key)) this.repo.write('snapshots',key,projectId,{id:key,at,completion:structuredClone(project.completion),
            memoryRefs:this.repo.all('items',projectId).map(i=>({id:i.id,revision:i.revision}))});
        }
        return state;
      });
    } catch(error) {
      try { this.repo.write('state',projectId,projectId,{...this.state(projectId),built:true,status:'error',error:'projection_failed'}); } catch {}
      this.store.diagnostics.push('project memory projection failed'); throw error;
    }
  }
  ensure(projectId) { this.project(projectId); try { this.rebuild(projectId); } catch { fail('projection_pending',503); } }
  status(projectId) {
    this.project(projectId); const s=this.state(projectId);
    const next=m(s.status==='not_built'?'srvagents.memory.build':s.status==='error'?'srvagents.memory.retry':'srvagents.memory.use');
    return {status:s.status,built:s.built,error:s.error||null,updatedAt:s.updatedAt||null,warnings:s.warnings||[],policy:s.policy,items:s.built?this.repo.count('items',projectId):0,
      connections:this.repo.all('connections',projectId).filter(c=>!c.goneAt).map(c=>({id:c.id,name:c.name,scopes:c.scopes,revoked:Boolean(c.revokedAt),expiresAt:c.expiresAt})),
      nextAction:String(next),nextActionMsg:next};
  }
  policy(projectId,input) {
    this.project(projectId); check(Object.keys(input).every(k=>Object.hasOwn(DEFAULT_POLICY,k))&&Object.values(input).every(v=>typeof v==='boolean'),'invalid_policy');
    return this.repo.transaction(()=> {
      const state=this.state(projectId);
      if(input.useExternalContext!==undefined&&input.useExternalContext!==state.policy.useExternalContext)state.referenceGeneration=(state.referenceGeneration||0)+1;
      state.policy={...state.policy,...input}; this.repo.write('state',projectId,projectId,state);
      if(!state.policy.useExternalContext) for(const c of this.repo.all('contexts',projectId)) this.repo.remove('contexts',c.id);
      return state.policy;
    });
  }
  export(projectId,format='json') {
    this.ensure(projectId); const value={schemaVersion:1,sourceInstanceId:this.repo.meta().sourceInstanceId,projectId,
      items:this.repo.all('items',projectId).map(shareItem)};
    return format==='markdown'?markdown(value):value;
  }
  recent(projectId,limit=20) {
    this.ensure(projectId);check(Number.isSafeInteger(limit)&&limit>0&&limit<=20,'invalid_limit');
    const items=[];let size=2048;
    for(const row of this.repo.recent(projectId,limit)) {const item=shareItem(row),n=bytes(item);if(size+n>LIMITS.response)break;items.push(item);size+=n;}
    return {schemaVersion:1,sourceInstanceId:this.repo.meta().sourceInstanceId,projectId,items,hasMore:this.repo.count('items',projectId)>items.length};
  }
  archive(projectId,{pageToken=null,limit=100}={}) {
    this.ensure(projectId);check(Number.isSafeInteger(limit)&&limit>0&&limit<=100,'invalid_limit');
    const head=this.repo.head(projectId),sections=['items','revisions','snapshots'],archiveDigest=digest({head,
      counts:sections.map(s=>this.repo.count(s,projectId))}),page=pageToken?this.decode(projectId,'owner_archive',pageToken,'owner_archive'):null;
    if(page&&page.archiveDigest!==archiveDigest) fail('archive_changed',409);
    const section=page?.section||'items',offset=page?.offset||0;
    check(sections.includes(section)&&Number.isSafeInteger(offset)&&offset>=0,'invalid_cursor');
    const rows=this.repo.page(section,projectId,{offset,limit}),items=[];let size=4096;
    for(const row of rows) {
      const value=section==='snapshots'?{id:row.id,at:row.at,memoryRefs:row.memoryRefs,completion:Object.fromEntries(
        ['status','at','reason','ledgerDigest','contractDigest'].filter(k=>row.completion[k]!==undefined).map(k=>[k,typeof row.completion[k]==='string'?maskSecrets(row.completion[k]):row.completion[k]]))}:shareItem(row);
      const n=bytes(value);if(size+n>LIMITS.response)break;items.push(value);size+=n;
    }
    check(items.length||!rows.length,'archive_item_too_large',413);
    const more=offset+items.length<this.repo.count(section,projectId),nextSection=more?section:sections[sections.indexOf(section)+1];
    return {schemaVersion:1,sourceInstanceId:this.repo.meta().sourceInstanceId,projectId,section,items,hasMore:Boolean(nextSection),
      nextPageToken:nextSection?this.cursor(projectId,'owner_archive',head,{kind:'owner_archive',archiveDigest,section:nextSection,offset:more?offset+items.length:0}):null};
  }
  cursor(projectId,audience,head=this.repo.head(projectId),extra={}) {
    const meta=this.repo.meta(); return tokenEncode({sourceInstanceId:meta.sourceInstanceId,projectId,feedEpoch:meta.feedEpoch,audience,
      kind:'change',seq:head.seq,changeId:head.id,changeHash:head.hash,...extra},meta.signingKey);
  }
  decode(projectId,audience,token,kind='change') {
    const meta=this.repo.meta();
    // Previous keys are destroyed. This untrusted header may only choose a reset error, never authorize or return data.
    if(typeof token==='string'&&token.length<=4096) try {
      const old=JSON.parse(Buffer.from(token.split('.')[0],'base64url').toString('utf8'));
      if(old.projectId===projectId&&old.audience===audience&&old.kind===kind&&meta.lineage.some(l=>l.sourceInstanceId===old.sourceInstanceId)) fail('feed_reset',409);
    } catch(error) {if(error.status===409)throw error;}
    const v=tokenDecode(token,meta.signingKey);
    if(v.projectId!==projectId||v.audience!==audience||v.kind!==kind) fail('invalid_cursor');
    if(v.sourceInstanceId!==meta.sourceInstanceId||v.feedEpoch!==meta.feedEpoch) fail('feed_reset',409);
    check(Number.isSafeInteger(v.seq)&&v.seq>=0,'invalid_cursor');
    const head=this.repo.head(projectId), row=v.seq===0?{id:'genesis',hash:'genesis'}:this.repo.at(projectId,v.seq);
    if(v.seq>head.seq||!row||row.id!==v.changeId||row.hash!==v.changeHash) fail('feed_reset',409);
    return v;
  }
  snapshot(projectId,audience,{limit=100,pageToken=null}={}) {
    this.ensure(projectId); check(Number.isSafeInteger(limit)&&limit>0&&limit<=100,'invalid_limit');
    const head=this.repo.head(projectId), page=pageToken?this.decode(projectId,audience,pageToken,'snapshot_page'):null;
    if(page&&page.seq!==head.seq) fail('snapshot_changed',409);
    const offset=page?.offset||0, total=this.repo.count('items',projectId), all=this.repo.page('items',projectId,{offset,limit});
    const items=[]; let size=4096;
    for(const item of all) { const shown=shareItem(item), n=bytes(shown); if(size+n>LIMITS.response) break; items.push(shown); size+=n; }
    check(items.length||offset===total,'memory_item_too_large',413);
    const hasMore=offset+items.length<total, meta=this.repo.meta();
    return {schemaVersion:1,sourceInstanceId:meta.sourceInstanceId,projectId,feedEpoch:meta.feedEpoch,snapshotId:head.id,items,hasMore,
      nextPageToken:hasMore?this.cursor(projectId,audience,head,{kind:'snapshot_page',offset:offset+items.length}):null,cursor:hasMore?null:this.cursor(projectId,audience,head)};
  }
  changes(projectId,audience,{cursor,limit=100}) {
    this.ensure(projectId); if(!cursor) fail('snapshot_required',409);
    check(Number.isSafeInteger(limit)&&limit>0&&limit<=100,'invalid_limit');
    const point=this.decode(projectId,audience,cursor), all=this.repo.page('changes',projectId,{after:point.seq,limit:limit+1});
    const changes=[]; let last=null,size=4096;
    for(const row of all.slice(0,limit)) {
      const v={seq:row.seq,op:row.op,id:row.memoryId,revision:row.revision,...(row.item?{item:shareItem(row.item)}:{})};
      const n=bytes(v); if(size+n>LIMITS.response) break; changes.push(v); size+=n; last=row;
    }
    const meta=this.repo.meta();
    return {schemaVersion:1,sourceInstanceId:meta.sourceInstanceId,projectId,feedEpoch:meta.feedEpoch,changes,
      nextCursor:last?this.cursor(projectId,audience,last):cursor,hasMore:changes.length<all.length};
  }
  forget(projectId) { this.repo.forget(projectId,this.now()); }
}
