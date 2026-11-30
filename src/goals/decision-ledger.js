// Server-owned, secret-free decision references. These records are audit data,
// never a source of authority for dispatch, approvals, or access grants.
import path from 'node:path';
import {constants} from 'node:fs';
import {open,rm} from 'node:fs/promises';
import {check,hash,report} from '../core/util.js';
import {kstTime} from '../core/text.js';
import {maskSecrets} from '../core/diagnostics.js';
import {writePrivateFile} from '../core/private-files.js';
import { m } from '../../public/i18n/index.js';
import { projectText } from '../core/reply-language.js';

const START='<!-- roundtable:decisions:start -->',END='<!-- roundtable:decisions:end -->';
const safe=value=>typeof value==='string' && /^[A-Za-z0-9._:-]{1,160}$/.test(value) ? value : null;
const seat=s=>s ? {provider:safe(s.provider),model:safe(s.model),effort:safe(s.effort)} : null;
const same=(a,b)=>JSON.stringify(a)===JSON.stringify(b);
async function readDecisionFile(file) {
  let handle;try{handle=await open(file,constants.O_RDONLY|constants.O_NOFOLLOW|constants.O_NONBLOCK);}catch(e){if(e.code==='ENOENT')return '';throw e;}
  try {const s=await handle.stat();check(s.isFile() && s.nlink===1 && s.size<=1024*1024
    && (process.platform==='win32' || (s.uid===process.getuid() && (s.mode & 0o777)===0o600)),m('srvcards.apply.ledgerFile'),409);
    return await handle.readFile('utf8');} finally {await handle.close();}
}
const textRef=value=>typeof value==='string' && value.length ? hash(value) : null;
export const DECISION_LABELS={chat_action:'총괄 대화로 적용',spec:'사양 확정',plan:'계획 승인',work_order:'작업지시서 승인',team:'팀 변경',scope_exclusion:'완료 범위 제외',
  legacy_adoption:'기존 결과 채택',manual_result:'사람의 결과 판단',delegated_result:'위임 결과 승인',bounded_fix:'범위 내 보완 결정',coordinator_action:'적용된 총괄 결정',autonomy_policy:'자율 정책 변경',quiet_decision:'방해금지 중 결정',quiet_status:'방해금지 진행 기록',delegation:'결정 위임 변경',access:'접근 권한 변경'};

export const DECISION_LABELS_EN={chat_action:'Applied through the Coordinator chat',spec:'Specification confirmed',plan:'Plan approved',work_order:'Work order approved',team:'Team changed',scope_exclusion:'Excluded from the completion scope',
  legacy_adoption:'Earlier result adopted',manual_result:'Result judged by a person',delegated_result:'Delegated result approved',bounded_fix:'Fix within scope decided',coordinator_action:'Coordinator decision applied',autonomy_policy:'Autonomy policy changed',quiet_decision:'Decision during Quiet Mode',quiet_status:'Quiet Mode progress record',delegation:'Decision delegation changed',access:'Access permission changed'};

// 사람이 읽는 결정 기록은 한국 시각(KST)으로 적는다(아래 글 기록도 KST다). json의 at은 epoch ms 그대로다.
const kst = kstTime;
export const decisionLedger={
  decisionRecord(projectId,kind,key,{at=this.now(),role='unknown',channel='unknown',runId=null,version=null,reference=null,action=null,criterionId=null,evidenceId=null,details=null}={}) {
    if(!safe(projectId) || !DECISION_LABELS[kind] || typeof key!=='string' || !key || key.length>1000 || /[\0\r\n]/.test(key))return;
    const id=`decision-record:${hash(JSON.stringify([projectId,kind,key]))}`;
    if(this.store.get('meta',id))return;
    this.store.put('meta',{id,kind:'decision-record',schemaVersion:1,projectId,decisionKind:kind,at:Number.isSafeInteger(at) && Math.abs(at)<=8640000000000000 ? at : null,
      actor:{role,channel},runId:safe(runId),version:Number.isSafeInteger(version)?version:null,
      reference:safe(reference),action:safe(action),criterionId:safe(criterionId),evidenceId:Number.isSafeInteger(evidenceId)?evidenceId:null,details});
    this.store.afterCommit(()=>this.scheduleDecisionExport(projectId));
  },
  captureDecisionChange({table,previous,next,backfill=false}) {
    if(table==='projects') {
      const p=next,old=previous || {},id=p.id;
      if(p.intake?.status==='confirmed' && (old.intake?.status!=='confirmed' || old.intake?.revision!==p.intake.revision))
        this.decisionRecord(id,'spec',`revision:${p.intake.revision || 0}`,{at:backfill ? (p.intake.confirmedAt || null) : this.now(),reference:`intake:${p.intake.revision || 0}`,
          details:{sources:Object.fromEntries(Object.entries(p.intake.sources || {}).map(([k,s])=>[k,s?.kind==='proposal'?(s.confirmedBy==='bulk'?'proposal-bulk':s.confirmed?'proposal-confirmed':'proposal'):safe(s?.kind) || 'unknown']))}});
      const plan=p.intake?.planApproval,oldPlan=old.intake?.planApproval;
      if(plan?.approvalDigest && plan.approvalDigest!==oldPlan?.approvalDigest)
        this.decisionRecord(id,'plan',plan.approvalDigest,{at:plan.approvedAt || (backfill?null:this.now()),...(plan.by==='quiet-lead'?{role:'coordinator',channel:'quiet'}:{role:'user',channel:safe(plan.by) || 'unknown'}),reference:plan.approvalDigest,
          details:{delegateDecisions:plan.delegateDecisions===true,candidates:(plan.candidates || []).map(c=>({id:safe(c.id),digest:safe(c.digest),approvalId:safe(c.approvalId),delegateDecisions:c.delegateDecisions===true}))}});
      if(p.roles && !same(p.roles,old.roles)) {
        const change=p.roleChange?.id || hash(JSON.stringify(p.roles));
        this.decisionRecord(id,'team',change,{at:backfill ? (p.roleChange?.finishedAt || null) : this.now(),reference:safe(p.roleChange?.id),
          details:{preset:safe(p.roles.preset),lead:seat(p.roles.lead),worker:seat(p.roles.worker),reviewer:seat(p.roles.reviewer)}});
      }
      for(const item of p.continuation?.items || [])if(item.exclusion && !same(item.exclusion,(old.continuation?.items || []).find(x=>x.id===item.id)?.exclusion))
        this.decisionRecord(id,'scope_exclusion',`${item.id}:${item.exclusion.contentDigest}:${item.exclusion.contractDigest}`,
          {at:item.exclusion.at || (backfill?null:this.now()),role:'user',channel:safe(item.exclusion.by) || 'unknown',reference:safe(item.id),
            details:{contentDigest:safe(item.exclusion.contentDigest),contractDigest:safe(item.exclusion.contractDigest)}});
    }
    if(table==='runs' && next.projectId) {
      const run=next,old=previous || {},id=run.projectId;
      if(typeof run.delegateDecisions==='boolean' && typeof old.delegateDecisions==='boolean' && run.delegateDecisions!==old.delegateDecisions)
        {const seqId=`decision-sequence:${run.id}`,prior=this.store.get('meta',seqId),seq=(prior?.sequence || 0)+1;
          this.store.put('meta',{id:seqId,kind:'decision-sequence',projectId:id,runId:run.id,sequence:seq});
          this.decisionRecord(id,'delegation',`${run.id}:${run.version}:${seq}`,
            {runId:run.id,version:run.version,action:run.delegateDecisions?'enabled':'disabled'});}
      const oldCriteria=new Map((old.criteria || []).map(c=>[c.id,c]));
      for(const c of run.criteria || [])for(const e of (c.evidence || []).slice(run.version===old.version ? (oldCriteria.get(c.id)?.evidence || []).length : 0)) {
        if(!(e.source==='manual' || (e.source==='coordinator' && e.delegated===true)))continue;
        const delegated=e.source==='coordinator';
        this.decisionRecord(id,delegated?'delegated_result':'manual_result',`${run.id}:${e.version}:${e.id}`,
          {at:e.at || (backfill?null:this.now()),runId:run.id,version:e.version,...(e.by==='quiet-lead'?{role:'coordinator',channel:'quiet'}:{role:delegated?'coordinator':'user'}),reference:e.deliveryId,criterionId:c.id,evidenceId:e.id,action:e.passed?'approved':'rejected'});
      }
      if(run.noProgressReview?.stage==='followup' && old.noProgressReview?.stage!=='followup')
        this.decisionRecord(id,'bounded_fix',`${run.id}:${run.version}:${run.noProgressReview.decisionId}`,
          {at:backfill?null:this.now(),runId:run.id,version:run.version,role:'coordinator',reference:run.noProgressReview.decisionId,action:'revise'});

    }
  },
  // 결정 기록 내보내기의 타이머(재시도 주기, 다음 내보내기 예약)를 멈춘다(서버를 끌 때 records가 부른다).
  stopDecisionTimers() {
    clearInterval(this.decisionRetryTimer);clearImmediate(this.decisionTimer);this.decisionTimer=null;
  },
  scheduleDecisionExport(projectId) {
    if(!this.dataDir || this.decisionDeleting?.has(projectId) || !this.store.get('projects',projectId))return;
    this.decisionPending.add(projectId);
    if(this.decisionTimer)return;
    this.decisionTimer=setImmediate(()=>{this.decisionTimer=null;this.drainDecisionExports();});
  },
  drainDecisionExports() {
    const jobs=[...(this.decisionPending || [])];this.decisionPending?.clear();
    return Promise.all(jobs.map(id=>this.queueDecisionWork(id,()=>this.exportDecisionSnapshot(id))));
  },
  queueDecisionWork(projectId,work) {
    const prior=this.decisionChains.get(projectId) || Promise.resolve();
    const next=prior.catch(()=>{}).then(work);this.decisionChains.set(projectId,next);
    next.finally(()=>{if(this.decisionChains?.get(projectId)===next)this.decisionChains.delete(projectId);}).catch(()=>{});return next;
  },
  startDecisionRecords() {
    if(!this.dataDir)return;
    this.store.transaction(()=>{const runs=this.store.all('runs');for(const p of this.store.all('projects')) {
      this.captureDecisionChange({table:'projects',previous:null,next:p,backfill:true});
      for(const run of runs.filter(r=>r.projectId===p.id))this.captureDecisionChange({table:'runs',previous:null,next:run,backfill:true});
    }
    });
    for(const p of this.store.all('projects'))this.scheduleDecisionExport(p.id);
    void this.cleanupDecisionTombstones();
    if(!this.decisionRetryTimer){this.decisionRetryTimer=setInterval(()=>{for(const p of this.store.all('projects'))this.scheduleDecisionExport(p.id);void this.cleanupDecisionTombstones();},60000);this.decisionRetryTimer.unref?.();}
  },
  async cleanupDecisionTombstones(projectId=null) {
    if(!this.dataDir)return;
    for(const row of (projectId ? this.store.where('meta','projectId',projectId).filter(x=>x.kind==='decision-tombstone') : this.store.where('meta','kind','decision-tombstone'))) {
      if(!safe(row.projectId) || this.store.get('projects',row.projectId))continue;
      try {await rm(this.recordRoot(row.projectId),{recursive:true,force:true});this.store.purgeDecisionTombstone(row.id,row.projectId);}catch{/* retry on next tick */}
    }
  },
  async exportDecisionSnapshot(projectId) {
    return this.recordSafely(projectId,'decision_snapshot',async()=>{
      if(this.decisionDeleting?.has(projectId) || !this.store.get('projects',projectId))return false;
      const project=this.store.get('projects',projectId),runs=this.store.where('runs','projectId',projectId);
      const grants=await this.readAccessGrants(projectId),access=grants.grants.filter(g=>['granted','denied','revoked'].includes(g.status))
        .map(g=>({id:safe(g.id),kind:safe(g.kind),status:safe(g.status),approvedAt:g.decidedAt || null,approvedBy:safe(g.decidedBy),revokedAt:g.revokedAt || null,revokedBy:safe(g.revokedBy)}));
      this.store.transaction(()=>{if(!this.store.get('projects',projectId) || this.decisionDeleting?.has(projectId))return;
        for(const g of access)if(g.id && g.status) {
          if(g.approvedAt && ['granted','revoked'].includes(g.status))this.decisionRecord(projectId,'access',`${g.id}:granted:${g.approvedAt}`,
            {at:g.approvedAt,role:g.approvedBy?'user':'unknown',channel:g.approvedBy || 'unknown',reference:g.id,action:'granted'});
          if(g.status==='denied')this.decisionRecord(projectId,'access',`${g.id}:denied:${g.approvedAt || 0}`,
            {at:g.approvedAt,role:g.approvedBy?'user':'unknown',channel:g.approvedBy || 'unknown',reference:g.id,action:'denied'});
          if(g.status==='revoked')this.decisionRecord(projectId,'access',`${g.id}:revoked:${g.revokedAt || 0}`,
            {at:g.revokedAt,role:g.revokedBy?'user':'unknown',channel:g.revokedBy || 'unknown',reference:g.id,action:'revoked'});
        }});
      const entries=this.store.where('meta','projectId',projectId).filter(x=>x.kind==='decision-record').sort((a,b)=>(a.at ?? 0)-(b.at ?? 0));
      const p=project;
      const body={schemaVersion:1,projectId,decisions:entries.map(({kind,projectId,...record})=>record),current:{
        spec:p.intake?.status==='confirmed'?{revision:p.intake.revision || 0,source:`intake:${p.intake.revision || 0}`} : null,
        plan:p.intake?.planApproval?.approvalDigest ? {digest:safe(p.intake.planApproval.approvalDigest),at:p.intake.planApproval.approvedAt || null,
          delegateDecisions:p.intake.planApproval.delegateDecisions===true,candidates:(p.intake.planApproval.candidates || []).map(c=>({id:safe(c.id),digest:safe(c.digest),delegateDecisions:c.delegateDecisions===true,approvalId:safe(c.approvalId),
            status:(p.intake.goalChoices || []).some(choice=>(choice.id || `${projectId}:${choice.index}`)===c.id && this.planGoalAuthorization(p,choice)?.approvalId===c.approvalId)?'valid':'stale'}))}:null,
        team:p.roles?{preset:safe(p.roles.preset),lead:seat(p.roles.lead),worker:seat(p.roles.worker),reviewer:seat(p.roles.reviewer)}:null,
        exclusions:(p.continuation?.items || []).filter(x=>x.status==='excluded' && x.exclusion).map(x=>({id:safe(x.id),at:x.exclusion.at || null,contentDigest:safe(x.exclusion.contentDigest),contractDigest:safe(x.exclusion.contractDigest)})),
        runs:runs.map(r=>({id:r.id,version:r.version,status:safe(r.status),delegateDecisions:r.delegateDecisions===true,
          evidenceDeliveryId:safe(r.lastDeliveryId)})),access}};
      const generation=hash(JSON.stringify(body)),json=JSON.stringify({...body,generation},null,2)+'\n';
      if(this.decisionDeleting?.has(projectId) || !this.store.get('projects',projectId))return false;
      const dir=await this.recordDir(projectId),md=path.join(dir,'decisions.md'),currentFile=path.join(dir,'decisions.current.json');
      const prior=await readDecisionFile(md);
      const say=(korean,english)=>projectText(p,korean,english),labels=say(DECISION_LABELS,DECISION_LABELS_EN);
      const lines=[START,say('## 구조화된 결정 이력','## Structured decision history'), `${say('세대','Generation')}: ${generation}`, '',...entries.map(e=>`* ${Number.isSafeInteger(e.at) ? kst(e.at) : say('시각 미상','time unknown')} · ${labels[e.decisionKind]} · ${e.action || say('적용','applied')} · ${e.actor.role}/${e.actor.channel} · ID ${e.id}${e.runId ? ` · ${say('목표','goal')} ${e.runId} v${e.version}`:''}${e.reference ? ` · ${say('근거','reference')} ${e.reference}`:''}`),END];
      const from=prior.indexOf(START),to=prior.indexOf(END),section=lines.join('\n');
      const next=from>=0 && to>from ? `${prior.slice(0,from)}${section}${prior.slice(to+END.length)}` : `${section}\n\n${prior}`;
      const old=await readDecisionFile(currentFile);
      const growth=Math.max(0,Buffer.byteLength(next)-Buffer.byteLength(prior))+Math.max(0,Buffer.byteLength(json)-Buffer.byteLength(old));
      if(growth && !(await this.recordRoom(projectId,growth)))return false;
      try {
        if(this.decisionDeleting?.has(projectId) || !this.store.peek('projects',projectId)){this.recordScan.delete(projectId);return false;}
        if(next!==prior)await writePrivateFile(md,next);
        if(this.decisionDeleting?.has(projectId) || !this.store.peek('projects',projectId)){this.recordScan.delete(projectId);return false;}
        if(old!==json)await writePrivateFile(currentFile,json);
      } catch(error) {this.recordScan.delete(projectId);throw error;}
      return true;
    });
  }
};
