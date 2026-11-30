import { timingSafeEqual } from 'node:crypto';
import { id, secret, hash, check } from '../core/util.js';
import { boundedText, bytes, digest, fail, keys, LIMITS } from './protocol.js';
import { specDigest } from './projector.js';
import { m, setMsg } from '../../public/i18n/index.js';

const PURPOSES=['work','review','intake','autopilot_next','handoff'];
export class MemoryConnections {
  constructor(memory) { this.memory=memory; this.repo=memory.repo; this.now=memory.now; }
  create(projectId,input) {
    keys(input,['name','scopes','ttlDays'],['name','scopes']); this.memory.project(projectId);
    const name=boundedText(input.name,160), scopes=input.scopes;
    check(Array.isArray(scopes)&&scopes.length>0&&scopes.length<=2&&new Set(scopes).size===scopes.length&&scopes.every(s=>['project:read','context:write'].includes(s)),'invalid_scopes');
    const policy=this.memory.state(projectId).policy;
    if(scopes.includes('project:read')&&!policy.shareProjectMemory||scopes.includes('context:write')&&!policy.useExternalContext) fail('scope_disabled',403);
    const ttl=input.ttlDays??30; check(Number.isSafeInteger(ttl)&&ttl>0&&ttl<=90,'invalid_expiry');
    check(this.repo.all('connections',projectId).filter(c=>!c.revokedAt&&c.expiresAt>this.now()).length<20,'connection_limit',409);
    const connectionId=id(), token=`rtm1_${connectionId}.${secret()}`, at=this.now();
    this.repo.write('connections',connectionId,projectId,{id:connectionId,projectId,name,scopes,tokenHash:hash(token),createdAt:at,expiresAt:at+ttl*86400000,revokedAt:null});
    return {id:connectionId,token,scopes,expiresAt:at+ttl*86400000,setup:{schemaVersion:1,kind:'roundtable-memory-connection',sourceInstanceId:this.repo.meta().sourceInstanceId,projectId,endpointPath:`/api/memory/v1/projects/${encodeURIComponent(projectId)}`}};
  }
  revoke(projectId,connectionId) {
    this.memory.project(projectId); const c=this.repo.read('connections',connectionId);
    check(c?.projectId===projectId,'connection_not_found',404);
    this.repo.transaction(()=> {
      this.repo.write('connections',c.id,projectId,{...c,revokedAt:this.now()||1});
      for(const v of this.repo.all('contexts',projectId)) if(v.connectionId===c.id) this.repo.remove('contexts',v.id);
    }); return {revoked:true};
  }
  authenticate(token,projectId,{gone=false}={}) {
    if(typeof token!=='string'||token.length>256||!/^rtm1_[\w-]+\.[\w-]+$/.test(token)) fail('invalid_connector',401);
    const connectionId=token.slice(5).split('.')[0], c=this.repo.read('connections',connectionId), actual=Buffer.from(hash(token));
    if(!c||c.projectId!==projectId||!c.tokenHash||!timingSafeEqual(actual,Buffer.from(c.tokenHash))) fail('invalid_connector',401);
    if(c.goneAt!==undefined) { if(gone&&this.now()-c.goneAt<30*86400000) fail('project_gone',410); fail('invalid_connector',401); }
    if(c.revokedAt||c.expiresAt<=this.now()||!this.memory.store.get('projects',projectId)) fail('invalid_connector',401);
    return c;
  }
  require(c,scope) {
    const live=this.repo.read('connections',c.id), p=this.memory.state(c.projectId).policy;
    if(!live||live.revokedAt||live.goneAt!==undefined||live.expiresAt<=this.now()) fail('invalid_connector',401);
    if(!live.scopes.includes(scope)) fail('scope_denied',403);
    if(scope==='project:read'?!p.shareProjectMemory:!p.useExternalContext) fail('scope_disabled',403);
  }
  contextScope(c) {
    this.require(c,'context:write');
    return {schemaVersion:1,sourceInstanceId:this.repo.meta().sourceInstanceId,projectId:c.projectId,referenceEpoch:digest([this.repo.meta().sourceInstanceId,c.projectId,this.memory.state(c.projectId).referenceGeneration||0]),specDigest:specDigest(this.memory.project(c.projectId)),activeRuns:
      this.memory.store.db.prepare("SELECT id,json_extract(data,'$.version') AS version FROM runs WHERE json_extract(data,'$.projectId')=? AND json_extract(data,'$.status') NOT IN ('completed','cancelled','limit_reached') ORDER BY id LIMIT 100")
        .all(c.projectId).map(r=>({id:r.id,version:r.version}))};
  }
  context(c,packet) {
    this.require(c,'context:write');
    keys(packet,['schemaVersion','id','revision','projectId','createdAt','expiresAt','applicability','items','sourceRefs','contentHash']);
    check(packet.schemaVersion===1&&packet.projectId===c.projectId,'invalid_context');
    boundedText(packet.id,160); check(Number.isSafeInteger(packet.revision)&&packet.revision>0,'invalid_revision');
    check(bytes(packet)<=LIMITS.context,'context_too_large',413);
    const created=Date.parse(packet.createdAt),expires=Date.parse(packet.expiresAt);
    check(Number.isFinite(created)&&Number.isFinite(expires)&&created<=this.now()&&expires>this.now()&&expires-created<=30*86400000,'invalid_context_expiry');
    keys(packet.applicability,['scope','runId','runVersion','specDigest','purposes','conditions','exclusions']); boundedText(packet.applicability.specDigest,160);
    check(['project','run'].includes(packet.applicability.scope),'invalid_context_scope');
    if(packet.applicability.scope==='project') check(packet.applicability.runId===null&&packet.applicability.runVersion===null,'invalid_context_scope');
    else {
      boundedText(packet.applicability.runId,160); check(Number.isSafeInteger(packet.applicability.runVersion)&&packet.applicability.runVersion>0,'invalid_context_run');
      const run=this.memory.store.get('runs',packet.applicability.runId); check(run?.projectId===c.projectId,'invalid_context_run');
    }
    keys(packet.applicability.exclusions,['runIds','purposes']);
    check(Array.isArray(packet.applicability.exclusions.runIds)&&packet.applicability.exclusions.runIds.length<=100,'invalid_exclusions');
    packet.applicability.exclusions.runIds.forEach(v=>boundedText(v,160));
    check(Array.isArray(packet.applicability.exclusions.purposes)&&packet.applicability.exclusions.purposes.every(p=>PURPOSES.includes(p)),'invalid_exclusions');
    check(Array.isArray(packet.applicability.purposes)&&packet.applicability.purposes.every(p=>PURPOSES.includes(p)),'invalid_purposes');
    check(Array.isArray(packet.applicability.conditions)&&packet.applicability.conditions.length<=20,'invalid_conditions');
    packet.applicability.conditions.forEach(v=>boundedText(v,1000));
    check(Array.isArray(packet.items)&&packet.items.length<=20&&Array.isArray(packet.sourceRefs)&&packet.sourceRefs.length<=100,'invalid_context_items');
    for(const r of packet.sourceRefs) {
      keys(r,['id','repo','commit','path','sha256','proposalId','proposalRevision'],['id']);
      for(const [key,value] of Object.entries(r)) if(key==='proposalRevision') check(Number.isSafeInteger(value)&&value>0,'invalid_source_revision'); else boundedText(value,1000);
      if(r.path) check(!r.path.startsWith('/')&&!r.path.split(/[\\/]/).includes('..'),'invalid_reference_path');
    }
    const refs=new Set(packet.sourceRefs.map(r=>r.id));
    for(const item of packet.items) {
      keys(item,['id','revision','text','epistemicStatus','sourceRefs','limitations']); boundedText(item.id,160); boundedText(item.text,8000);
      check(Number.isSafeInteger(item.revision)&&item.revision>0&&['observation','hypothesis','validated_scoped','withdrawn'].includes(item.epistemicStatus),'invalid_context_item');
      check(Array.isArray(item.sourceRefs)&&item.sourceRefs.every(r=>refs.has(r))&&Array.isArray(item.limitations)&&item.limitations.length<=20,'invalid_context_refs');
      item.limitations.forEach(v=>boundedText(v,1000));
    }
    const {contentHash,...body}=packet; check(contentHash===digest(body),'context_hash_mismatch');
    const key=`${c.id}:${packet.id}`, old=this.repo.read('contexts',key);
    if(old&&(packet.revision<old.packet.revision||packet.revision===old.packet.revision&&contentHash!==old.packet.contentHash)) fail('revision_conflict',409);
    this.require(c,'context:write');
    this.repo.write('contexts',key,c.projectId,{id:key,connectionId:c.id,packet:structuredClone(packet)});
    return {id:packet.id,revision:packet.revision,status:'stored_advisory'};
  }
  receipt(c,value) {
    keys(value,['schemaVersion','id','revision','projectId','status','memoryRefs','proposalRefs','targetRefs','at','limitations']);
    check(value.schemaVersion===1&&value.projectId===c.projectId,'invalid_receipt'); boundedText(value.id,160);
    check(Number.isSafeInteger(value.revision)&&value.revision>0,'invalid_revision');
    check(['collected','needs_review','exported','imported','accepted','rejected','deferred','superseded','withdrawn','failed'].includes(value.status),'invalid_receipt_status');
    check(bytes(value)<=LIMITS.context&&Array.isArray(value.memoryRefs)&&value.memoryRefs.length<=100,'invalid_receipt');
    if(value.memoryRefs.length) this.require(c,'project:read');
    for(const r of value.memoryRefs) {
      keys(r,['id','revision']); const item=this.repo.read('revisions',`${this.repo.meta().sourceInstanceId}:${r.id}:${r.revision}`);
      check(item?.projectId===c.projectId,'invalid_memory_reference');
    }
    for(const field of ['proposalRefs','targetRefs']) {
      check(Array.isArray(value[field])&&value[field].length<=100,'invalid_receipt_refs');
      for(const ref of value[field]) {
        keys(ref,['id','revision','repo','commit','path','sha256'],[]);
        for(const [k,v] of Object.entries(ref)) if(k==='revision') check(Number.isSafeInteger(v)&&v>0,'invalid_ref_revision'); else boundedText(v,1000);
      }
    }
    check(Array.isArray(value.limitations)&&value.limitations.length<=20,'invalid_limitations'); value.limitations.forEach(v=>boundedText(v,1000)); boundedText(value.at,100); check(Number.isFinite(Date.parse(value.at)),'invalid_receipt_time');
    const key=`${c.id}:${value.id}`, old=this.repo.read('receipts',key), contentHash=digest(value);
    if(old&&(old.receipt.revision>value.revision||old.receipt.revision===value.revision&&old.contentHash!==contentHash)) fail('revision_conflict',409);
    this.repo.write('receipts',key,c.projectId,{id:key,connectionId:c.id,receipt:structuredClone(value),contentHash,receivedAt:this.now()});
    return {id:value.id,revision:value.revision,status:'reported'};
  }
  ownerReportSummary(projectId) {
    this.memory.project(projectId);
    const rows=this.memory.store.db.prepare(`SELECT json_extract(data,'$.connectionId') AS connectionId,
      json_extract(data,'$.receipt.status') AS status,json_extract(data,'$.receipt.at') AS reportedAt,
      json_extract(data,'$.receivedAt') AS receivedAt,json_array_length(data,'$.receipt.proposalRefs') AS proposalCount,
      json_array_length(data,'$.receipt.targetRefs') AS targetCount
      FROM memory_receipts WHERE project_id=? ORDER BY json_extract(data,'$.receivedAt') DESC,rowid DESC LIMIT 5`).all(projectId);
    const named=name=>name?{connectionName:name}:setMsg({},'connectionName',m('srvagents.memory.formerConnection'));
    return {independentlyVerified:false,reports:rows.map(r=>({...named(this.repo.read('connections',r.connectionId)?.name),
      status:r.status,reportedAt:r.reportedAt,receivedAt:r.receivedAt,proposalCount:r.proposalCount,targetCount:r.targetCount}))};
  }
  receipts(c) {
    const rows=this.memory.store.db.prepare("SELECT data FROM memory_receipts WHERE project_id=? AND json_extract(data,'$.connectionId')=? ORDER BY rowid DESC LIMIT 100").iterate(c.projectId,c.id);
    const result=[];let size=1024;
    for(const row of rows) {const value=JSON.parse(row.data).receipt,n=bytes(value);if(size+n>LIMITS.response)break;result.push(value);size+=n;}
    return result;
  }
}
