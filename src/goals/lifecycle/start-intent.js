import { m } from '../../../public/i18n/index.js';
import { check, hash, id } from '../../core/util.js';
import { isAppInterface } from '../../agents/providers/index.js';

export function beginStart(store,{requestId,requestDigest,projectId,template,now,projectSnapshot=null}) {
  const key=`goal-start:${requestId}`, prior=store.get('meta',key), templateDigest=hash(JSON.stringify(template??null));
  if(prior) {
    check(prior.requestDigest===requestDigest,m('srvgoals.start.changed'),409);
    check(prior.projectId===projectId && prior.templateDigest===templateDigest,m('srvgoals.start.rolesChanged'),409);
    if(prior.status==='rolled_back') {
      const resumed={...prior,status:'preparing',roles:Object.fromEntries(Object.entries(prior.roles).map(([role,slot])=>
        [role,slot.ownership==='exclusive'&&!store.get('sessions',slot.sessionId)?{...slot,status:'planned'}:slot]))};
      store.put('meta',resumed);return resumed;
    }
    return prior;
  }
  const intent={id:key,kind:'goal-start',requestId,requestDigest,projectId,templateDigest,projectSnapshot,runId:id(),status:'preparing',createdAt:now,
    roles:Object.fromEntries(['agent','worker','reviewer'].map(role=>[role,{sessionId:id(),instance:id(),creationId:id(),status:'planned'}]))};
  store.put('meta',intent);return intent;
}
export function commitStart(store,intent,run) {
  check(store.depth>0,m('srvgoals.start.sameTransaction'),500);
  const current=store.get('meta',intent.id);check(current&&current.runId===run.id&&current.requestDigest===intent.requestDigest,m('srvgoals.start.requestChanged'),409);
  store.put('meta',{...current,status:'bound',boundAt:Date.now()});
  store.put('meta',{id:`quick-goal:${current.requestId}`,runId:run.id,bodyHash:current.requestDigest,createdAt:current.createdAt});
}

export async function prepareRole(engine,intent,role,{existing=null,provider,cwd,mode,model,effort,name,sessionRole}) {
  const key=intent.id,slot=intent.roles[role];
  const planned={provider,cwd,mode,model:model??null,effort:effort??null,role:sessionRole,name};
  let current=engine.store.get('meta',key), saved=current.roles[role];
  if(saved.status==='ready') {
    check(['provider','cwd','mode','model','effort','role'].every(k=>saved.planned[k]===planned[k]),m('srvgoals.start.roleChanged'),409);
    if(saved.ownership==='shared') check(existing?.id===saved.binding?.sessionId,m('srvgoals.start.sharedRole'),409);
    const session=engine.store.get('sessions',saved.binding?.sessionId);check(session&&session.instance===saved.binding?.instance,m('srvgoals.start.roleMissing'),409);
    const actual={provider:session.provider,cwd:session.cwd,mode:session.mode,model:session.model??null,effort:session.effort??null,role:session.role,
      interface:session.interface,connection:session.connection??null,transport:session.transport,createdFor:session.createdFor??null,
      createdForRunId:session.createdForRunId??null,ownership:session.ownership??null};
    check(JSON.stringify(saved.bindingSnapshot)===JSON.stringify(actual),m('srvgoals.start.roleBindingChanged'),409);
    return {session,created:saved.ownership==='exclusive'};
  }
  const bindingSnapshot=s=>({provider:s.provider,cwd:s.cwd,mode:s.mode,model:s.model??null,effort:s.effort??null,role:s.role,
    interface:s.interface,connection:s.connection??null,transport:s.transport,createdFor:s.createdFor??null,createdForRunId:s.createdForRunId??null,ownership:s.ownership??null});
  if(existing) {
    engine.store.transaction(()=>{
      current=engine.store.get('meta',key);current.roles[role]={...saved,binding:{sessionId:existing.id,instance:existing.instance},status:'ready',ownership:'shared',planned,
        bindingSnapshot:bindingSnapshot(existing)};
      engine.store.put('meta',current);
    });
    return {session:existing,created:false};
  }
  const session=await engine.prepareSession({provider,cwd,mode,model,effort,name,role:sessionRole,authMode:'subscription'});
  check(!isAppInterface(session),m('srvgoals.start.noAppAgent'),409);
  Object.assign(session,{id:slot.sessionId,instance:slot.instance,createdFor:intent.projectId,createdForRunId:intent.runId,ownership:'exclusive'});
  engine.store.transaction(()=>{
    current=engine.store.get('meta',key);saved=current.roles[role];
    check(saved.status==='planned'&&!engine.store.get('sessions',session.id),m('srvgoals.start.roleState'),409);
    engine.store.put('sessions',session);current.roles[role]={...saved,binding:{sessionId:session.id,instance:session.instance},status:'ready',ownership:'exclusive',planned,
      bindingSnapshot:bindingSnapshot(session)};
    engine.store.put('meta',current);engine.store.event('session.created',{sessionId:session.id},engine.now());
  });
  return {session,created:true};
}
