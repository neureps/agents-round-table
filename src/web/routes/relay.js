import { check, hash, uuid } from '../../core/util.js';
import { manualDecisionVersion,manualRequiresGate } from '../../relay/manual-gate.js';
import { actorOf, requireLocal } from '../actor.js';
import { m } from '../../../public/i18n/index.js';

// Source-side consent is created only from the device's authenticated local UI.
export async function relayRoutes({req,res,url,relay,engine,local,publicReq,actor=actorOf({publicReq,local}),json,body}) {
  if(!url.pathname.startsWith('/api/relay/'))return false;
  if(url.pathname==='/api/relay/manual-version'&&req.method==='GET'){
    const runId=url.searchParams.get('runId'),criterionId=url.searchParams.get('criterionId');
    check(uuid(runId),m('srvother.relay.checkGoal'));const run=engine.run(runId);
    if(!manualRequiresGate(engine.store,run.projectId,engine.now())){json(res,200,{required:false});return true;}
    check(run.criteria.some(c=>c.id===criterionId&&c.type==='manual'),m('srvother.relay.noCriterion'),404);
    const delivery=engine.store.get('deliveries',run.lastDeliveryId);
    json(res,200,{required:true,runId:run.id,runVersion:run.version,deliveryId:run.lastDeliveryId,
      deliveryDetailVersion:hash(JSON.stringify(delivery)),decisionVersion:manualDecisionVersion(run,delivery),
      criteriaVersions:run.criteria.map(c=>({id:c.id,detailVersion:hash(JSON.stringify(c))}))});return true;
  }
  check(relay,m('srvother.relay.localOnly'),403);requireLocal(actor,m('srvother.relay.localOnly'));
  if(url.pathname==='/api/relay/setup'&&req.method==='GET'){
    const projectId=url.searchParams.get('projectId');
    if(await relay.source.cardApplicability(projectId)==='not_applicable')json(res,200,{applicability:'not_applicable'});
    else json(res,200,{applicability:'applicable',...await relay.source.setup(projectId)});
    return true;
  }
  if(url.pathname==='/api/relay/remote'&&req.method==='GET'){
    check(relay.hub,m('srvother.relay.unavailable'),409);
    json(res,200,{projects:relay.hub.list()});return true;
  }
  if(url.pathname==='/api/relay/review'&&req.method==='POST'){
    check(relay.hub,m('srvother.relay.unavailable'),409);const input=await body(req);
    check(input&&Object.keys(input).every(k=>['sourceNodeId','projectId','grantId','grantRevision','decisionId'].includes(k)),
      m('srvother.relay.checkReview'));
    json(res,200,relay.hub.requestReview(input));return true;
  }
  const review=url.pathname.match(/^\/api\/relay\/review\/([^/]+)(?:\/(answer|close))?$/);
  if(review){
    check(relay.hub&&uuid(review[1]),m('srvother.relay.checkReview'));
    if(req.method==='GET'&&!review[2]){json(res,200,relay.hub.reviewState(review[1]));return true;}
    if(req.method==='POST'&&review[2]==='close'){await body(req);json(res,200,relay.hub.closeReview(review[1]));return true;}
    if(req.method==='POST'&&review[2]==='answer'){
      const input=await body(req);check(input&&Object.keys(input).every(k=>['packetHash','action','detail','confirmed'].includes(k)),
        m('srvother.relay.checkAnswer'));
      json(res,200,relay.hub.answerReview({...input,requestId:review[1]}));return true;
    }
  }
  if(url.pathname==='/api/relay/grants'&&req.method==='GET'){
    const projectId=url.searchParams.get('projectId');check(uuid(projectId),m('srvother.relay.checkProject'));
    const grants=relay.source.grants.store.all('meta').filter(row=>row.kind==='decision-grant'&&row.projectId===projectId)
      .map(row=>({id:row.grantId,hubNodeId:row.hubNodeId,projectId:row.projectId,joinRequestId:row.joinRequestId,
        scopes:row.scopes,publicAudience:row.publicAudience,createdAt:row.createdAt,expiresAt:row.expiresAt,revision:row.revision,revokedAt:row.revokedAt}));
    json(res,200,{grants});return true;
  }
  if(url.pathname==='/api/relay/grants'&&req.method==='POST'){
    const input=await body(req);
    check(input&&Object.keys(input).every(k=>['projectId','expectedHubNodeId','expectedJoinRequestId','scopes','expiresAt','publicAudience'].includes(k))
      &&typeof input.publicAudience==='boolean',m('srvother.relay.checkGrant'));
    json(res,200,{grant:await relay.source.createConsent(input)});return true;
  }
  const revoke=url.pathname.match(/^\/api\/relay\/grants\/([^/]+)\/revoke$/);
  if(revoke&&req.method==='POST'){
    await body(req);check(uuid(revoke[1]),m('srvother.relay.checkGrant'));
    json(res,200,await relay.source.revokeConsent(revoke[1]));return true;
  }
  const connect=url.pathname.match(/^\/api\/relay\/grants\/([^/]+)\/connect$/);
  if(connect&&req.method==='POST'){
    await body(req);check(uuid(connect[1]),m('srvother.relay.checkGrant'));
    await relay.source.bootstrapConsent(connect[1]);
    json(res,200,{connected:true,...await relay.source.publishConsent(connect[1])});return true;
  }
  const publish=url.pathname.match(/^\/api\/relay\/grants\/([^/]+)\/publish$/);
  if(publish&&req.method==='POST'){
    await body(req);check(uuid(publish[1]),m('srvother.relay.checkGrant'));
    json(res,200,await relay.source.publishConsent(publish[1]));return true;
  }
  return false;
}
