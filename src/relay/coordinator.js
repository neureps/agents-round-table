import { check, hash, id, uuid } from '../core/util.js';
import { storedProjectId } from '../devices/observation.js';
import { DecisionCredentials } from './credentials.js';
import { DecisionQueue } from './queue.js';
import { bootstrapRelay } from './bootstrap.js';
import { DecisionGrants } from './grants.js';
import { IntakeGrants } from './intake-grants.js';
import { SourceRelayTokens } from './source-tokens.js';
import path from 'node:path';
import { readPrivateFile } from '../core/private-files.js';
import { pinnedRequest } from '../core/tls.js';
import { decisionPublication } from './publication.js';
import { validReviewPacket,buildReviewPacket } from './review-packet.js';
import { operationDigest } from './operation-digest.js';
import { LOCAL_ACTOR } from '../core/actor.js';
import { m, setMsg } from '../../public/i18n/index.js';

// JoinClient state is file-backed and async. Resolve it outside a transaction,
// then recheck its synchronous write epoch and live store-backed facts at the
// point of effect. A process restart discards all snapshots.
export class RelayCoordinator {
  constructor({join,observer,authority,grants,engine=null,dataDir=null,reviewCache=null,now=Date.now}) {
    this.join=join;this.observer=observer;this.authority=authority;this.grants=grants;this.engine=engine;this.dataDir=dataDir;this.reviewCache=reviewCache;this.now=now;
    this.stopping=false;this.requestTail=Promise.resolve();this.lastRequest=0;this.timer=null;this.cycle=null;
  }
  request(connection,options,valid) {
    const task=this.requestTail.then(async()=>{
      const delay=Math.max(0,550-(Date.now()-this.lastRequest));
      if(delay)await new Promise(resolve=>setTimeout(resolve,delay));
      check(!this.stopping&&valid(),m('srvdevices.relay.connectionOrPermissionChanged'),403);
      this.lastRequest=Date.now();
      return pinnedRequest(connection,options);
    });
    this.requestTail=task.catch(()=>{});return task;
  }
  start(operations) {
    if(this.timer||this.cycle||this.stopping)return;
    const schedule=delay=>{if(!this.stopping){this.timer=setTimeout(run,delay);this.timer.unref?.();}};
    const run=()=>{
      this.timer=null;
      this.cycle=(async()=>{
        let pending=false;
        const grants=this.grants.store.all('meta').filter(row=>row.kind==='decision-grant'&&row.revokedAt===null&&row.expiresAt>this.now());
        for(const row of grants){
          if(this.stopping)break;
          try {await this.publishConsent(row.grantId);if(this.stopping)break;const result=await this.pollConsent(row.grantId,operations);pending ||= result.pending;}
          catch { /* A disconnected or unbootstrapped grant is retried later. */ }
        }
        return pending;
      })().then(pending=>{this.cycle=null;schedule(pending?2000:10000);},()=>{this.cycle=null;schedule(10000);});
    };
    schedule(0);
  }
  async stop() {
    this.stopping=true;clearTimeout(this.timer);this.timer=null;
    await this.cycle;await this.requestTail;
    this.reviewCache?.clear();
  }
  async connectionSnapshot(projectId) {
    check(uuid(projectId)&&this.grants.store.get('projects',projectId),m('srvdevices.relay.noProject'),404);
    const epoch=this.join.stateEpoch;
    check(Number.isSafeInteger(epoch)&&this.join.stateWrites===0,m('srvdevices.relay.checkingConnection'),409);
    const joined=await this.join.read();
    const binding={sourceNodeId:this.observer.node.nodeId,hubNodeId:joined.hostNodeId,joinRequestId:joined.joinRequestId,projectId};
    check([binding.sourceNodeId,binding.hubNodeId,binding.joinRequestId].every(uuid),m('srvdevices.relay.noJoinRound'),409);
    const snapshot={binding,epoch,joined:{phase:joined.phase,hostNodeId:joined.hostNodeId,
      joinRequestId:joined.joinRequestId,observation:joined.observation}};
    check(this.connectionCurrent(snapshot),m('srvdevices.relay.checkSharing'),403);
    return snapshot;
  }
  async preflight(binding) {
    check(binding&&[binding.sourceNodeId,binding.hubNodeId,binding.projectId,binding.grantId,binding.joinRequestId].every(uuid)
      &&Number.isSafeInteger(binding.grantRevision)&&binding.grantRevision>0&&typeof binding.publicAudience==='boolean',
      m('srvdevices.relay.checkSetup'));
    const snapshot=await this.connectionSnapshot(binding.projectId);
    check(['sourceNodeId','hubNodeId','projectId','joinRequestId'].every(k=>snapshot.binding[k]===binding[k]),m('srvdevices.relay.connectionChanged'),403);
    snapshot.binding={...binding};
    check(this.current(snapshot),m('srvdevices.relay.checkPermission'),403);
    return snapshot;
  }
  connectionCurrent(snapshot) {
    try {
      const b=snapshot.binding,j=snapshot.joined;
      if(this.observer.node.nodeId!==b.sourceNodeId||this.join.stateWrites!==0||this.join.stateEpoch!==snapshot.epoch||j.phase!=='joined'
        ||j.hostNodeId!==b.hubNodeId||j.joinRequestId!==b.joinRequestId||j.observation!=='connected')return false;
      const config=this.authority.config();
      if(!config.enabled||config.hostNodeId!==b.hubNodeId||this.authority.removedByHost||this.authority.unreachableSince()!==null)return false;
      if(!this.grants.store.get('projects',b.projectId))return false;
      const peer=this.observer.status().peers.find(p=>p.id===b.hubNodeId);
      return Boolean(peer&&peer.receivedAt&&!peer.lastError&&!peer.stale&&peer.sharedProjects.includes(storedProjectId(b.projectId)));
    } catch {return false;}
  }
  current(snapshot) {
    if(this.stopping||!this.connectionCurrent(snapshot))return false;
    try {
      const b=snapshot.binding,grant=this.grants.get(b.grantId);
      return Boolean(grant&&grant.hubNodeId===b.hubNodeId&&grant.projectId===b.projectId&&grant.joinRequestId===b.joinRequestId
        &&grant.revision===b.grantRevision&&grant.revokedAt===null&&grant.expiresAt>this.now()
        &&grant.scopes?.includes('result:review')&&grant.scopes.includes('result:confirm')
        &&(!b.publicAudience||grant.publicAudience));
    } catch{return false;}
  }
  currentDecision(snapshot,payload) {
    if(!this.current(snapshot)||!this.engine)return false;
    try {
      const decisions=this.engine.decisions({observer:null,join:null,actor:LOCAL_ACTOR});
      if(decisions.errors?.length||decisions.problems?.length)return false;
      const publication=decisionPublication({sourceNodeId:snapshot.binding.sourceNodeId,projectId:snapshot.binding.projectId,
        items:decisions.items,runs:this.grants.store.all('runs'),deliveries:this.grants.store.all('deliveries'),eligible:()=>true,now:this.now()});
      const item=publication.items.find(i=>i.id===payload.decisionId);
      return Boolean(item&&item.response==='review'&&item.runId===payload.runId&&item.criterionId===payload.criterionId
        &&item.decisionDigest===payload.decisionDigest&&item.decisionVersion===payload.decisionVersion);
    }catch{return false;}
  }
  async setup(projectId) {
    const snapshot=await this.connectionSnapshot(projectId),peer=this.observer.status().peers.find(p=>p.id===snapshot.binding.hubNodeId);
    return {...snapshot.binding,...(peer?.name?{hubName:peer.name}:setMsg({},'hubName',m('srvdevices.label.hostDevice')))};
  }
  async cardApplicability(projectId) {
    check(uuid(projectId)&&this.grants.store.get('projects',projectId),m('srvdevices.relay.noProject'),404);
    const epoch=this.join.stateEpoch;check(Number.isSafeInteger(epoch)&&this.join.stateWrites===0,m('srvdevices.relay.checkingConnection'),409);
    const joined=await this.join.read();
    check(this.join.stateWrites===0&&this.join.stateEpoch===epoch,m('srvdevices.relay.connectionChanged'),409);
    const manageable=this.grants.store.all('meta').some(row=>['decision-grant','r2-decision-grant'].includes(row.kind)&&row.projectId===projectId
      &&row.revokedAt===null&&row.expiresAt>this.now());
    return joined?.phase==='idle'&&!manageable?'not_applicable':'applicable';
  }
  sharePolicyChanged(hubNodeId,before,after) {
    const allowed=(policy,projectId)=>policy?.enabled===true&&(policy.shareAll===true
      ||policy.sharedProjects?.includes(storedProjectId(projectId)));
    for(const row of this.grants.store.all('meta'))if(['decision-grant','r2-decision-grant'].includes(row.kind)&&row.hubNodeId===hubNodeId
      &&row.revokedAt===null&&row.expiresAt>this.now()&&allowed(before,row.projectId)&&!allowed(after,row.projectId)){
      if(row.kind==='decision-grant')this.grants.revoke(row.grantId);
      else new IntakeGrants(this.grants.store,{now:this.now}).revoke(row.grantId);
      this.reviewCache?.clearGrant(row.grantId);
    }
  }
  async createConsent({projectId,expectedHubNodeId,expectedJoinRequestId,scopes,expiresAt,publicAudience=false}) {
    check(this.dataDir&&path.isAbsolute(this.dataDir),m('srvdevices.relay.folderNotReady'),409);
    check(publicAudience===false,m('srvdevices.relay.noPublicYet'),409);
    const snapshot=await this.connectionSnapshot(projectId),b=snapshot.binding;
    check(uuid(expectedHubNodeId)&&uuid(expectedJoinRequestId)&&b.hubNodeId===expectedHubNodeId&&b.joinRequestId===expectedJoinRequestId,
      m('srvdevices.relay.targetChanged'),409);
    const scoped=new DecisionGrants(this.grants.store,{now:this.now,
      joined:(hub,join)=>hub===b.hubNodeId&&join===b.joinRequestId&&this.connectionCurrent(snapshot),
      shared:(hub,project)=>hub===b.hubNodeId&&project===b.projectId&&this.connectionCurrent(snapshot)});
    const grant=scoped.create({hubNodeId:b.hubNodeId,projectId,joinRequestId:b.joinRequestId,scopes,expiresAt,publicAudience});
    const tokenBinding={...b,grantId:grant.id,grantRevision:grant.revision,publicAudience};
    snapshot.binding=tokenBinding;
    const tokens=new SourceRelayTokens(path.join(this.dataDir,'relay-tokens'),{isActive:()=>this.current(snapshot)});
    try {await tokens.getOrCreate(tokenBinding);}
    catch(error){scoped.revoke(grant.id);throw error;}
    return grant;
  }
  async bootstrapConsent(grantId) {
    const grant=this.grants.get(grantId);check(grant,m('srvdevices.relay.noGrant'),404);
    const binding={sourceNodeId:this.observer.node.nodeId,hubNodeId:grant.hubNodeId,projectId:grant.projectId,
      grantId,grantRevision:grant.revision,joinRequestId:grant.joinRequestId,publicAudience:false};
    const snapshot=await this.preflight(binding);
    const tokens=new SourceRelayTokens(path.join(this.dataDir,'relay-tokens'),{isActive:()=>this.current(snapshot)});
    const relay=await tokens.getOrCreate(binding);
    const [credentialFile,manifestFile]=await Promise.all([
      readPrivateFile(this.join.credentialFile,{maxBytes:1048576}),readPrivateFile(this.join.manifestFile,{maxBytes:1048576})
    ]);
    const credential=JSON.parse(credentialFile.text),manifest=JSON.parse(manifestFile.text);
    check(credential.kind==='resource-agent'&&credential.nodeId===binding.sourceNodeId
      &&credential.nativeId===`device:${binding.sourceNodeId}`&&credential.hubId===binding.hubNodeId
      &&typeof credential.token==='string'&&credential.token.length>=32&&hash(credential.token)!==relay.tokenHash
      &&manifest.hubId===binding.hubNodeId&&typeof manifest.url==='string'&&/^[a-f0-9]{64}$/.test(manifest.fingerprint),
      m('srvdevices.relay.checkJoined'),403);
    check(this.current(snapshot),m('srvdevices.relay.connectionOrPermissionChanged'),403);
    const result=await this.request({url:manifest.url,fingerprint:manifest.fingerprint,token:credential.token},
      {path:'/v1/decision-relay/bootstrap',body:{grantId,grantRevision:grant.revision,projectId:grant.projectId,
        joinRequestId:grant.joinRequestId,expiresAt:grant.expiresAt,tokenHash:relay.tokenHash},maxBodyBytes:16384,maxResponseBytes:16384},()=>this.current(snapshot));
    check(this.current(snapshot)&&uuid(result?.credentialId),m('srvdevices.relay.connectionOrPermissionChanged'),403);
    return {connected:true};
  }
  async publishConsent(grantId) {
    check(this.engine,m('srvdevices.relay.noDecisions'),409);
    const grant=this.grants.get(grantId);check(grant,m('srvdevices.relay.noGrant'),404);
    const binding={sourceNodeId:this.observer.node.nodeId,hubNodeId:grant.hubNodeId,projectId:grant.projectId,
      grantId,grantRevision:grant.revision,joinRequestId:grant.joinRequestId,publicAudience:false};
    const snapshot=await this.preflight(binding),store=this.grants.store;
    const tokens=new SourceRelayTokens(path.join(this.dataDir,'relay-tokens'),{isActive:()=>this.current(snapshot)});
    const relay=await tokens.getOrCreate(binding);
    const manifest=JSON.parse((await readPrivateFile(this.join.manifestFile,{maxBytes:1048576})).text);
    check(manifest.hubId===binding.hubNodeId&&this.current(snapshot),m('srvdevices.relay.connectionOrPermissionChanged'),403);
    const decisions=this.engine.decisions({observer:null,join:null,actor:LOCAL_ACTOR}),runs=store.all('runs'),deliveries=store.all('deliveries');
    const previousKey=`decision-source-published:${grantId}:${grant.revision}`;
    check(this.current(snapshot),m('srvdevices.relay.connectionOrPermissionChanged'),403);
    const pending=store.transaction(()=>{
      const state=store.get('meta',previousKey)||{id:previousKey,kind:'decision-source-published',seq:0,ids:[]};
      if(state.pending)return state.pending;
      const publication=decisionPublication({sourceNodeId:binding.sourceNodeId,projectId:binding.projectId,
        items:decisions.items,runs,deliveries,previousIds:state.ids,now:this.now(),eligible:(item,run,delivery)=>{
          try {buildReviewPacket({binding,run,delivery,criterionId:item.criterionId,now:this.now(),authorize:()=>this.current(snapshot)});return true;}
          catch{return false;}
        }});
      if(decisions.errors?.length||decisions.problems?.length){publication.completeness='partial';publication.withdrawn=[];}
      const ids=publication.completeness==='full'?publication.items.map(item=>item.id)
        :[...new Set([...state.ids.filter(id=>!publication.withdrawn.includes(id)),...publication.items.map(item=>item.id)])];
      check(ids.length<=30,m('srvdevices.relay.itemLimit'),409);
      const content={...publication,seq:state.seq+1},pending={publication:{...content,digest:operationDigest(content)},ids};
      store.put('meta',{...state,pending});return pending;
    });
    const result=await this.request({url:manifest.url,fingerprint:manifest.fingerprint,token:relay.token},
      {path:'/v1/decision-relay',body:{action:'publish',publication:pending.publication},maxBodyBytes:131072,maxResponseBytes:16384},()=>this.current(snapshot));
    check(result?.accepted===true&&this.current(snapshot),m('srvdevices.relay.connectionOrPermissionChanged'),403);
    store.transaction(()=>{
      const state=store.get('meta',previousKey);
      if(state?.seq>pending.publication.seq)return;
      if(state?.seq===pending.publication.seq&&state.lastDigest===pending.publication.digest)return;
      check(state?.pending?.publication.digest===pending.publication.digest,m('srvdevices.relay.publishChanged'),409);
      state.seq=pending.publication.seq;state.lastDigest=pending.publication.digest;state.ids=pending.ids;delete state.pending;store.put('meta',state);
    });
    return {published:pending.publication.items.length,completeness:pending.publication.completeness};
  }
  async pollConsent(grantId,operations) {
    check(this.engine&&this.reviewCache&&operations,m('srvdevices.relay.unavailable'),409);
    const grant=this.grants.get(grantId);check(grant,m('srvdevices.relay.noGrant'),404);
    const binding={sourceNodeId:this.observer.node.nodeId,hubNodeId:grant.hubNodeId,projectId:grant.projectId,
      grantId,grantRevision:grant.revision,joinRequestId:grant.joinRequestId,publicAudience:false};
    const snapshot=await this.preflight(binding),store=this.grants.store;
    const tokens=new SourceRelayTokens(path.join(this.dataDir,'relay-tokens'),{isActive:()=>this.current(snapshot)});
    const relay=await tokens.getOrCreate(binding),manifest=JSON.parse((await readPrivateFile(this.join.manifestFile,{maxBytes:1048576})).text);
    check(manifest.hubId===binding.hubNodeId&&this.current(snapshot),m('srvdevices.relay.connectionOrPermissionChanged'),403);
    const connection={url:manifest.url,fingerprint:manifest.fingerprint,token:relay.token};
    const call=body=>this.request(connection,{path:'/v1/decision-relay',body,maxBodyBytes:131072,maxResponseBytes:131072},()=>this.current(snapshot));
    const pulled=await call({action:'pull'});check(this.current(snapshot),m('srvdevices.relay.connectionOrPermissionChanged'),403);
    if(pulled.cancel){this.reviewCache.close(pulled.cancel);return {pending:true};}
    if(pulled.receiptQuery){
      const q=pulled.receiptQuery;let status='uncertain';
      try {status=operations.status(q.operationId,q.payloadHash).status;}catch{ /* no durable source receipt */ }
      if(!['applied','rejected','uncertain'].includes(status))status='uncertain';
      await call({action:'finish',operationId:q.operationId,payloadHash:q.payloadHash,status});return {pending:true};
    }
    if(pulled.review){
      const r=pulled.review;let packet=null;
      try {
        const p={...binding,decisionId:r.decisionId,decisionDigest:r.decisionDigest,decisionVersion:r.decisionVersion,
          runId:r.runId,criterionId:r.criterionId};
        check(this.currentDecision(snapshot,p),m('srvdevices.relay.decisionChanged'),409);
        const run=store.get('runs',r.runId),delivery=run&&store.get('deliveries',run.lastDeliveryId);
        packet=buildReviewPacket({binding,run,delivery,criterionId:r.criterionId,now:this.now(),authorize:()=>this.current(snapshot)});
        this.reviewCache.issue(packet);
      } catch {packet=null;}
      try {check(this.current(snapshot),m('srvdevices.relay.connectionChanged'),403);await call({action:'review-result',requestId:r.requestId,packet});}
      catch(error){if(packet)this.reviewCache.close(packet.stamp);throw error;}
      return {pending:true};
    }
    if(pulled.operation){
      const op=pulled.operation;let status;
      try {
        const claim=operations.claim(op.operationId,op.payloadHash);
        if(claim.fresh)status=operations.execute(op.operationId,op.payloadHash,
          {coordinator:this,snapshot,reviewCache:this.reviewCache,engine:this.engine,payload:op.payload,detail:op.detail}).status;
        else status=claim.status==='claimed'?'uncertain':claim.status;
      } catch {try{status=operations.status(op.operationId,op.payloadHash).status;}catch{status='uncertain';}}
      if(!['applied','rejected','uncertain'].includes(status))status='uncertain';
      await call({action:'finish',operationId:op.operationId,payloadHash:op.payloadHash,status});
      return {pending:true};
    }
    return {pending:false};
  }
  async revokeConsent(grantId) {
    const grant=this.grants.get(grantId);check(grant,m('srvdevices.relay.noGrant'),404);
    const result=this.grants.revoke(grantId);this.reviewCache?.clear();
    try {
      const snapshot=await this.connectionSnapshot(grant.projectId),b=snapshot.binding;
      check(b.hubNodeId===grant.hubNodeId&&b.joinRequestId===grant.joinRequestId,m('srvdevices.relay.connectionChanged'),403);
      const file=path.join(this.dataDir,'relay-tokens',`${grantId}.${grant.revision}.json`);
      const [savedFile,manifestFile]=await Promise.all([readPrivateFile(file,{maxBytes:4096}),readPrivateFile(this.join.manifestFile,{maxBytes:1048576})]);
      const saved=JSON.parse(savedFile.text),manifest=JSON.parse(manifestFile.text);
      check(saved.grantId===grantId&&saved.grantRevision===grant.revision&&saved.sourceNodeId===b.sourceNodeId
        &&saved.hubNodeId===b.hubNodeId&&saved.projectId===b.projectId&&saved.joinRequestId===b.joinRequestId
        &&typeof saved.token==='string'&&manifest.hubId===b.hubNodeId&&this.connectionCurrent(snapshot),
        m('srvdevices.relay.checkConnection'),403);
      const response=await this.request({url:manifest.url,fingerprint:manifest.fingerprint,token:saved.token},
        {path:'/v1/decision-relay',body:{action:'withdraw'},maxBodyBytes:16384,maxResponseBytes:16384},()=>this.connectionCurrent(snapshot));
      return {...result,remoteNotified:response?.revoked===true};
    } catch {return {...result,remoteNotified:false};}
  }
}

// Host can verify only its own joined-device record and observation peer. The
// source remains responsible for consent, project sharing and action checks.
export function currentHostJoin({host,observer,resourceHost},binding) {
  try {
    if(!resourceHost?.runtime||!resourceHost.selected())return false;
    const device=host.state().devices.find(d=>d.nodeId===binding.sourceNodeId);
    if(!device||device.joinRequestId!==binding.joinRequestId||device.peerId!==binding.sourceNodeId)return false;
    const peer=observer.status().peers.find(p=>p.id===device.peerId);
    return Boolean(peer&&peer.receivedAt&&!peer.lastError&&!peer.stale);
  }catch{return false;}
}

// A fresh, successfully received snapshot can disprove the share. A stale or
// unavailable snapshot is not evidence of a new revocation. Truncated
// snapshots also fail closed: omission cannot safely authorize a review.
function projectAbsent(peer,projectId) {
  return Boolean(peer?.receivedAt&&!peer.lastError&&!peer.stale&&Array.isArray(peer.snapshot?.projects)
    &&!peer.snapshot.projects.some(project=>project.id===storedProjectId(projectId)));
}

// Host transport only. Bootstrap does not itself grant access to projects.
export class RelayHub {
  constructor({store,host,observer,resourceHost,now=Date.now}) {
    this.store=store;this.services={host,observer,resourceHost};this.now=now;this.reviews=new Map();this.cancellations=[];this.receiptQueries=new Map();
    this.credentials=new DecisionCredentials(store,{now,isActive:row=>currentHostJoin(this.services,row)});
    this.queue=new DecisionQueue(store,{now,authorize:payload=>{
      if(payload.publicAudience||payload.hubNodeId!==observer.node.nodeId)return false;
      return store.all('meta').some(row=>row.kind==='decision-credential'&&row.sourceNodeId===payload.sourceNodeId
        &&row.projectId===payload.projectId&&row.grantId===payload.grantId&&row.grantRevision===payload.grantRevision
        &&row.joinRequestId===payload.joinRequestId&&row.revokedAt===null&&row.expiresAt>now()
        &&currentHostJoin(this.services,row)
        &&!projectAbsent(observer.status().peers.find(peer=>peer.id===row.sourceNodeId),row.projectId));
    }});
  }
  bootstrap(principal,input) {return bootstrapRelay(this.credentials,b=>currentHostJoin(this.services,b),principal,input);}
  authenticate(token) {return this.credentials.authenticate(token);}
  principalActive(principal) {return this.credentials.principalActive(principal);}
  reconcileProjects() {
    const peers=this.services.observer.status().peers;
    for(const row of this.store.all('meta'))if(row.kind==='decision-credential'&&row.revokedAt===null
      &&projectAbsent(peers.find(peer=>peer.id===row.sourceNodeId),row.projectId)){
      this.queue.invalidateGrant(row);this.clearPublication(row);
    }
  }
  reviewCurrent(row) {
    const publication=this.list().find(p=>p.sourceNodeId===row.sourceNodeId&&p.projectId===row.projectId
      &&p.grantId===row.grantId&&p.grantRevision===row.grantRevision&&p.joinRequestId===row.joinRequestId);
    const item=publication?.items.find(value=>value.id===row.decisionId);
    return Boolean(publication&&!publication.offline&&!publication.stale&&item?.response==='review'
      &&item.decisionDigest===row.item.decisionDigest&&item.decisionVersion===row.item.decisionVersion);
  }
  pruneReviews() {
    for(const [requestId,row] of this.reviews)
      if(row.expiresAt<=this.now()||(['queued','claimed','ready'].includes(row.state)&&!this.reviewCurrent(row)))this.closeReview(requestId);
  }
  requestReview({sourceNodeId,projectId,grantId,grantRevision,decisionId}) {
    this.pruneReviews();
    const publication=this.list().find(p=>p.sourceNodeId===sourceNodeId&&p.projectId===projectId&&p.grantId===grantId&&p.grantRevision===grantRevision);
    check(publication&&!publication.offline&&!publication.stale,m('srvdevices.relay.checkLatest'),409);
    const item=publication.items.find(i=>i.id===decisionId);
    check(item?.response==='review',m('srvdevices.relay.ownerOnly'),409);
    check(this.reviews.size<30,m('srvdevices.relay.tooManyReviews'),409);
    const requestId=id(),row={requestId,sourceNodeId,projectId,grantId,grantRevision,joinRequestId:publication.joinRequestId,
      hubNodeId:this.services.observer.node.nodeId,decisionId,item,state:'queued',expiresAt:this.now()+300000,packet:null};
    this.reviews.set(requestId,row);return {requestId,status:'queued'};
  }
  reviewState(requestId) {
    this.pruneReviews();const row=this.reviews.get(requestId);check(row,m('srvdevices.relay.reviewExpired'),404);
    if(row.state==='ready'){row.opened=true;return {status:'ready',packet:row.packet};}
    if(row.state==='submitted'){
      const op=this.store.get('meta',`decision-operation:${row.operationId}`);
      return {status:'submitted',receipt:op?{operationId:op.operationId,status:op.status}:null};
    }
    return {status:row.state};
  }
  closeReview(requestId) {
    const row=this.reviews.get(requestId);
    if(row?.packet?.stamp)this.cancellations.push({sourceNodeId:row.sourceNodeId,projectId:row.projectId,grantId:row.grantId,
      grantRevision:row.grantRevision,joinRequestId:row.joinRequestId,stamp:row.packet.stamp,expiresAt:row.expiresAt});
    return {closed:this.reviews.delete(requestId)};
  }
  answerReview({requestId,packetHash,action,detail='',confirmed}) {
    this.pruneReviews();const row=this.reviews.get(requestId);
    check(row&&confirmed===true&&['approve','reject'].includes(action)&&typeof detail==='string'&&detail.length<=4000,
      m('srvdevices.relay.reviewFirst'),409);
    const note=detail.trim(),noteHash=hash(note);
    if(row.state==='submitted'){
      check(row.packetHash===packetHash&&row.action===action&&row.noteHash===noteHash,m('srvdevices.relay.differentAnswer'),409);
      const existing=this.store.get('meta',`decision-operation:${row.operationId}`);
      check(existing,m('srvdevices.relay.checkStatus'),409);return {operationId:existing.operationId,status:existing.status};
    }
    check(row.state==='ready'&&row.opened===true&&row.packet?.packetHash===packetHash,m('srvdevices.relay.reviewFirst'),409);
    const publication=this.list().find(p=>p.sourceNodeId===row.sourceNodeId&&p.projectId===row.projectId
      &&p.grantId===row.grantId&&p.grantRevision===row.grantRevision);
    const current=publication?.items.find(item=>item.id===row.decisionId);
    check(publication&&!publication.offline&&!publication.stale&&current?.response==='review'
      &&current.decisionDigest===row.item.decisionDigest&&current.decisionVersion===row.item.decisionVersion,
      m('srvdevices.relay.materialChanged'),409);
    const packet=row.packet,operationId=id();
    const result=this.queue.enqueue({operationId,sourceNodeId:row.sourceNodeId,hubNodeId:row.hubNodeId,projectId:row.projectId,
      grantId:row.grantId,grantRevision:row.grantRevision,joinRequestId:row.joinRequestId,decisionId:row.decisionId,
      decisionDigest:row.item.decisionDigest,decisionVersion:packet.decisionVersion,runId:packet.runId,criterionId:packet.criterion.id,
      packetHash:packet.packetHash,reviewStamp:packet.stamp,action,seen:packet.deliveryId,detail:note,publicAudience:false});
    row.state='submitted';row.operationId=result.operationId;row.packetHash=packetHash;row.action=action;row.noteHash=noteHash;row.packet=null;
    return result;
  }
  list() {
    this.reconcileProjects();
    const rows=this.store.all('meta'),credentials=rows.filter(r=>r.kind==='decision-credential'),peers=this.services.observer.status().peers;
    const devices=this.services.host.state().devices;
    return rows.filter(row=>row.kind==='decision-publication'&&row.revokedAt==null
      &&devices.some(d=>d.nodeId===row.sourceNodeId&&d.joinRequestId===row.joinRequestId&&d.peerId===row.sourceNodeId)
      &&peers.some(p=>p.id===row.sourceNodeId)&&credentials.some(c=>
      c.sourceNodeId===row.sourceNodeId&&c.projectId===row.projectId&&c.grantId===row.grantId
      &&c.grantRevision===row.grantRevision&&c.revokedAt===null&&c.expiresAt>this.now()))
      .map(row=>{
        const peer=peers.find(p=>p.id===row.sourceNodeId);
        const project=peer?.snapshot?.projects?.find(p=>p.id===storedProjectId(row.projectId));
        return {sourceNodeId:row.sourceNodeId,projectId:row.projectId,grantId:row.grantId,grantRevision:row.grantRevision,
          joinRequestId:row.joinRequestId,receivedAt:row.receivedAt,completeness:row.completeness,
          // 요약 문장은 기기 사이에 그대로 주고받는 값이라 바꾸지 않고, 이 화면용으로 읽을 때 키만 붙인다.
          items:row.items.map(item=>({...item,summaryMsg:m(item.response==='review'?'srvdevices.relay.reviewSummary':'srvdevices.relay.sourceOnlySummary')})),
          receipts:rows.filter(op=>op.kind==='decision-operation'&&op.payload?.sourceNodeId===row.sourceNodeId
            &&op.payload.projectId===row.projectId&&op.payload.grantId===row.grantId&&op.payload.grantRevision===row.grantRevision)
            .slice(-30).map(op=>({operationId:op.operationId,status:op.status})),
          sourceName:peer?.name||row.sourceNodeId.slice(0,8),projectName:project?.name||row.projectId.slice(0,8),offline:!currentHostJoin(this.services,row),
          stale:this.now()-row.receivedAt>30000};
      });
  }
  expire() {
    this.reconcileProjects();
    this.pruneReviews();
    let count=0;
    for(const row of this.store.all('meta'))if(row.kind==='decision-credential'&&(row.revokedAt!==null||row.expiresAt<=this.now())){
      count+=this.queue.invalidateGrant(row);this.clearPublication(row);
    }
    return count;
  }
  clearPublication(principal) {
    for(const row of this.store.all('meta'))if(row.kind==='decision-publication'&&row.sourceNodeId===principal.sourceNodeId
      &&row.projectId===principal.projectId&&row.grantId===principal.grantId&&row.grantRevision===principal.grantRevision
      &&row.revokedAt==null){row.items=[];row.withdrawn=[];row.revokedAt=this.now();this.store.put('meta',row);}
    for(const [key,row] of this.reviews)if(row.sourceNodeId===principal.sourceNodeId&&row.projectId===principal.projectId
      &&row.grantId===principal.grantId&&row.grantRevision===principal.grantRevision)this.closeReview(key);
  }
  handle(principal,input) {
    this.reconcileProjects();
    check(input&&typeof input==='object'&&!Array.isArray(input),m('srvdevices.relay.checkRequest'));
    if(input.action==='publish'){
      check(Object.keys(input).length===2&&input.publication&&typeof input.publication==='object',m('srvdevices.relay.checkPublication'));
      const p=input.publication;
      check(Object.keys(p).every(k=>['sourceNodeId','projectId','at','completeness','items','withdrawn','seq','digest'].includes(k))
        &&p.sourceNodeId===principal.sourceNodeId&&p.projectId===principal.projectId
        &&Number.isSafeInteger(p.at)&&['full','partial'].includes(p.completeness)&&Array.isArray(p.items)&&p.items.length<=30
        &&Number.isSafeInteger(p.seq)&&p.seq>0&&/^[a-f0-9]{64}$/.test(p.digest)
        &&Array.isArray(p.withdrawn)&&p.withdrawn.length<=200&&p.withdrawn.every(x=>/^[a-f0-9]{64}$/.test(x)),
        m('srvdevices.relay.checkPublication'));
      const items=p.items.map(item=>{
        check(item&&Object.keys(item).every(k=>['id','kind','version','decisionDigest','response','summary','runId','criterionId','decisionVersion'].includes(k))
          &&/^[a-f0-9]{64}$/.test(item.id)&&['confirm','unsupported'].includes(item.kind)
          &&(item.version===null||Number.isSafeInteger(item.version))&&/^[a-f0-9]{64}$/.test(item.decisionDigest)
          &&['review','source-only'].includes(item.response)
          &&item.summary===(item.response==='review'?'결과와 근거를 확인하세요.':'원격 확인을 지원하지 않는 자료입니다. 소유 기기에서 확인하세요.'),m('srvdevices.relay.checkItem'));
        if(item.response==='review')check(item.kind==='confirm'&&uuid(item.runId)&&/^[A-Za-z0-9_-]{1,40}$/.test(item.criterionId)
          &&/^[a-f0-9]{64}$/.test(item.decisionVersion),m('srvdevices.relay.checkItem'));
        else check(item.runId===undefined&&item.criterionId===undefined&&item.decisionVersion===undefined,m('srvdevices.relay.checkItem'));
        return {id:item.id,kind:item.kind,version:item.version,decisionDigest:item.decisionDigest,response:item.response,
          ...(item.response==='review'?{runId:item.runId,criterionId:item.criterionId,decisionVersion:item.decisionVersion}:{}),
          summary:item.response==='review'?'결과와 근거를 확인하세요.':'원격 확인을 지원하지 않는 자료입니다. 소유 기기에서 확인하세요.'};
      });
      check(new Set(items.map(item=>item.id)).size===items.length&&new Set(p.withdrawn).size===p.withdrawn.length,m('srvdevices.relay.duplicateItem'));
      check(!items.some(item=>p.withdrawn.includes(item.id)),m('srvdevices.relay.conflictingItem'));
      const {digest,...content}=p;check(operationDigest(content)===digest,m('srvdevices.relay.contentMismatch'),409);
      check(this.queue.authorize({...principal,hubNodeId:this.services.observer.node.nodeId,publicAudience:false})===true,m('srvdevices.relay.checkConnection'),403);
      const key=`decision-publication:${hash(JSON.stringify([principal.sourceNodeId,principal.projectId,principal.grantId,principal.grantRevision]))}`;
      return this.store.transaction(()=>{
        const previous=this.store.get('meta',key),last=previous?.seq||0;
        if(p.seq===last){check(previous?.digest===digest,m('srvdevices.relay.sameSeq'),409);return {accepted:true};}
        check(p.seq===last+1,m('srvdevices.relay.oldSeq'),409);
        let merged=items;
        if(p.completeness==='partial'){
          const byId=new Map((previous?.items||[]).filter(item=>!p.withdrawn.includes(item.id)).map(item=>[item.id,item]));
          for(const item of items)byId.set(item.id,item);merged=[...byId.values()];
        }
        check(merged.length<=30,m('srvdevices.relay.itemLimit'),409);
        this.store.put('meta',{id:key,kind:'decision-publication',sourceNodeId:principal.sourceNodeId,projectId:principal.projectId,
          grantId:principal.grantId,grantRevision:principal.grantRevision,joinRequestId:principal.joinRequestId,
          receivedAt:this.now(),seq:p.seq,digest,completeness:p.completeness,items:merged,withdrawn:p.withdrawn});
        return {accepted:true};
      });
    }
    if(input.action==='pull'){
      check(Object.keys(input).length===1,m('srvdevices.relay.checkRequest'));
      this.pruneReviews();
      this.cancellations=this.cancellations.filter(c=>c.expiresAt>this.now());
      const cancel=this.cancellations.findIndex(c=>c.sourceNodeId===principal.sourceNodeId&&c.projectId===principal.projectId
        &&c.grantId===principal.grantId&&c.grantRevision===principal.grantRevision&&c.joinRequestId===principal.joinRequestId);
      if(cancel>=0)return {cancel:this.cancellations.splice(cancel,1)[0].stamp};
      const review=[...this.reviews.values()].find(row=>['queued','claimed'].includes(row.state)&&row.sourceNodeId===principal.sourceNodeId
        &&row.projectId===principal.projectId&&row.grantId===principal.grantId&&row.grantRevision===principal.grantRevision
        &&row.joinRequestId===principal.joinRequestId);
      if(review){review.state='claimed';return {review:{requestId:review.requestId,decisionId:review.decisionId,
        runId:review.item.runId,criterionId:review.item.criterionId,decisionVersion:review.item.decisionVersion,decisionDigest:review.item.decisionDigest}};}
      const operation=this.queue.pull(principal);if(operation)return {operation};
      const now=this.now();for(const [id,at] of this.receiptQueries)if(now-at>=60000)this.receiptQueries.delete(id);
      const uncertain=this.queue.uncertain(principal,row=>!this.receiptQueries.has(row.operationId));
      if(uncertain){this.receiptQueries.set(uncertain.operationId,now);return {receiptQuery:{operationId:uncertain.operationId,payloadHash:uncertain.payloadHash}};}
      return {operation:null};
    }
    if(input.action==='review-result'){
      check(Object.keys(input).length===3&&Object.hasOwn(input,'requestId')&&Object.hasOwn(input,'packet'),m('srvdevices.relay.checkReviewReply'));
      this.pruneReviews();const row=this.reviews.get(input.requestId);
      check(row&&row.sourceNodeId===principal.sourceNodeId&&row.projectId===principal.projectId&&row.grantId===principal.grantId
        &&row.grantRevision===principal.grantRevision&&row.joinRequestId===principal.joinRequestId,m('srvdevices.relay.noReview'),404);
      if(row.state==='ready') {check(input.packet?.packetHash===row.packet.packetHash,m('srvdevices.relay.reviewChanged'),409);return {accepted:true};}
      check(row.state==='claimed',m('srvdevices.relay.checkReviewState'),409);
      if(input.packet===null){row.state='source-only';return {accepted:true};}
      const p=input.packet;
      check(validReviewPacket(p,{now:this.now()})&&p.sourceNodeId===row.sourceNodeId&&p.hubNodeId===row.hubNodeId
        &&p.projectId===row.projectId&&p.grantId===row.grantId&&p.grantRevision===row.grantRevision
        &&p.joinRequestId===row.joinRequestId&&!p.publicAudience&&p.runId===row.item.runId
        &&p.criterion.id===row.item.criterionId&&p.decisionVersion===row.item.decisionVersion,m('srvdevices.relay.checkReviewData'),409);
      row.packet=p;row.expiresAt=Math.min(row.expiresAt,p.expiresAt);row.state='ready';return {accepted:true};
    }
    if(input.action==='finish'){
      check(Object.keys(input).length===4&&['action','operationId','payloadHash','status'].every(k=>Object.hasOwn(input,k)),
        m('srvdevices.relay.checkRequest'));
      return this.queue.finish(principal,input.operationId,input.payloadHash,input.status);
    }
    if(input.action==='withdraw'){
      check(Object.keys(input).length===1,m('srvdevices.relay.checkRequest'));
      return this.store.transaction(()=>{
        this.queue.invalidateGrant(principal);this.clearPublication(principal);this.credentials.revoke(principal.credentialId);return {revoked:true};
      });
    }
    check(false,m('srvdevices.relay.badRequest'),404);
  }
}
