import { m } from '../../../public/i18n/index.js';
import { check, hash } from '../../core/util.js';
const pick=(object,fields)=>Object.fromEntries(fields.filter(k=>object?.[k]!==undefined).map(k=>[k,object[k]]));
export function recoverLegacyCheckpoint(engine,run) {
  check(run.status==='completed'&&run.projectId,m('srvgoals.checkpoint.legacy'),409);
  const existing=engine.store.get('meta',`goal-checkpoint:${run.id}:${run.version}`);if(existing) return existing;
  check(!engine.store.get('meta',`goal-handoff-pending:${run.id}:${run.version}`)&&!engine.store.get('meta',`goal-cleanup:${run.id}:${run.version}`)
    &&!engine.store.all('meta').some(row=>row.kind==='goal-start'&&row.runId===run.id),m('srvgoals.checkpoint.recover'),409);
  const deliveries=engine.store.where('deliveries','runId',run.id).filter(d=>d.version===run.version)
    .map(d=>pick(d,['id','runId','version','sessionId','kind','status','createdAt','finishedAt','evaluated','requestedModel','actualModel','resultSource']));
  const snapshot={schemaVersion:1,legacy:true,run,project:null,sessions:[],deliveries};
  const checkpoint={id:`goal-checkpoint:${run.id}:${run.version}`,kind:'goal-checkpoint',runId:run.id,version:run.version,
    projectId:run.projectId,digest:hash(JSON.stringify(snapshot)),snapshot,createdAt:engine.now(),legacy:true};
  engine.store.put('meta',checkpoint);return checkpoint;
}

// Call after final run and delivery writes, inside the same transaction.
export function finalizeCompletion(engine,runId,version) {
  const {store}=engine, run=store.get('runs',runId);
  check(store.depth>0,m('srvgoals.checkpoint.sameTransaction'),500);
  if(!run || run.version!==version || run.status!=='completed') return null;
  store.afterCommit(()=>engine.quietOnRunCompleted(runId));      // 방해금지: 완료 직후 끝 상태(변경 여부)를 잰다
  const key=`goal-checkpoint:${runId}:${version}`,existing=store.get('meta',key);
  if(existing) {
    check(existing.runId===runId && existing.version===version && existing.digest===hash(JSON.stringify(existing.snapshot)),
      m('srvgoals.checkpoint.integrity'),409);
    const identity=rows=>rows.map(d=>[d.id,d.runId,d.version,d.sessionId,d.kind]).sort((a,b)=>a[0].localeCompare(b[0]));
    const deliveries=store.where('deliveries','runId',runId).filter(d=>d.version===version);
    check(JSON.stringify(existing.snapshot.run.criteria)===JSON.stringify(run.criteria)
      && JSON.stringify(identity(existing.snapshot.deliveries))===JSON.stringify(identity(deliveries)),
    m('srvgoals.checkpoint.mismatch'),409);
    return existing;
  }
  const project=run.projectId && store.get('projects',run.projectId);
  const sessions=[...new Set(engine.runSessionIds(run).filter(Boolean))].map(id=>store.get('sessions',id)).filter(Boolean)
    .map(s=>pick(s,['id','name','provider','role','model','effort','mode','interface','connection','createdFor','createdForRunId','instance']));
  const deliveries=store.where('deliveries','runId',runId).filter(d=>d.version===version)
    .map(d=>pick(d,['id','runId','version','sessionId','kind','status','createdAt','finishedAt','evaluated','requestedModel','actualModel','resultSource']));
  const snapshot={schemaVersion:1,run,project:project?{id:project.id,intake:pick(project.intake,['revision','spec','sources','questions']),roles:project.roles||null}:null,sessions,deliveries};
  const digest=hash(JSON.stringify(snapshot));
  const checkpoint={id:key,kind:'goal-checkpoint',runId,version,projectId:run.projectId||null,digest,snapshot,createdAt:engine.now()};
  store.put('meta',checkpoint);
  store.put('meta',{id:`goal-handoff-pending:${runId}:${version}`,kind:'goal-handoff-pending',runId,version,projectId:run.projectId||null,checkpointDigest:digest,status:'pending'});
  store.put('meta',{id:`goal-cleanup:${runId}:${version}`,kind:'goal-cleanup',runId,version,projectId:run.projectId||null,checkpointDigest:digest,status:'pending'});
  return checkpoint;
}
