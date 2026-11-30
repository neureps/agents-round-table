import { check } from '../../core/util.js';
import { bytes, LIMITS } from '../../memory/protocol.js';
import { require as requirePermission } from '../../core/permissions.js';

export async function memoryConnectorRoutes({req,res,url,engine,bearer,json,body}) {
  if(!url.pathname.startsWith('/api/memory/')) return false;
  const match=url.pathname.match(/^\/api\/memory\/v1\/projects\/([^/]+)\/(snapshot|changes|context|receipts)$/);
  check(match,'memory_route_not_found',404);
  check(!req.headers.cookie,'mixed_credentials',403);
  const projectId=match[1], action=match[2], connections=engine.memoryConnections;
  const c=connections.authenticate(bearer,projectId,{gone:['snapshot','changes'].includes(action)});
  if(req.method==='GET'&&['snapshot','changes'].includes(action)) {
    connections.require(c,'project:read');
    const limit=Number(url.searchParams.get('limit')||100);
    const result=action==='snapshot'?engine.memory.snapshot(projectId,c.id,{limit,pageToken:url.searchParams.get('pageToken')})
      :engine.memory.changes(projectId,c.id,{limit,cursor:url.searchParams.get('cursor')});
    connections.require(c,'project:read'); json(res,200,result); return true;
  }
  if(req.method==='PUT'&&action==='context') { json(res,200,connections.context(c,await body(req,32768))); return true; }
  if(req.method==='GET'&&action==='context') { json(res,200,connections.contextScope(c)); return true; }
  if(req.method==='POST'&&action==='receipts') { const input=await body(req,32768); connections.authenticate(bearer,projectId); json(res,200,connections.receipt(c,input)); return true; }
  if(req.method==='GET'&&action==='receipts') { json(res,200,{receipts:connections.receipts(c)}); return true; }
  check(false,'memory_method_not_allowed',405);
}

export async function memoryOwnerRoutes({req,res,url,engine,publicReq,local,actor,json,body}) {
  const match=url.pathname.match(/^\/api\/projects\/([^/]+)\/memory(?:\/(backfill|items|archive|export|policy|connections)(?:\/([^/]+)\/(revoke))?)?$/);
  if(!match) return false;
  const [ ,projectId,action,connectionId]=match;
  if(!action&&req.method==='GET') { json(res,200,{...engine.memory.status(projectId),localOwner:!publicReq&&local,externalProcessing:engine.memoryConnections.ownerReportSummary(projectId)}); return true; }
  requirePermission(actor,'memoryOwner');
  if(action==='items'&&req.method==='GET') {json(res,200,engine.memory.recent(projectId,Number(url.searchParams.get('limit')||20)));return true;}
  if(action==='archive'&&req.method==='GET') {json(res,200,engine.memory.archive(projectId,{pageToken:url.searchParams.get('pageToken'),limit:Number(url.searchParams.get('limit')||100)}));return true;}
  if(action==='backfill'&&req.method==='POST') { engine.memory.rebuild(projectId); json(res,200,engine.memory.status(projectId)); return true; }
  if(action==='export'&&req.method==='GET') {
    const format=url.searchParams.get('format')||'json'; check(['json','markdown'].includes(format),'invalid_format');
    engine.memory.ensure(projectId);check(engine.memory.repo.count('items',projectId)<=100,'archive_required',413);
    const result=engine.memory.export(projectId,format),response=format==='markdown'?{markdown:result}:result;
    check(bytes(response)<=LIMITS.response,'archive_required',413);json(res,200,response);return true;
  }
  if(action==='policy'&&req.method==='PATCH') { json(res,200,{policy:engine.memory.policy(projectId,await body(req))}); return true; }
  if(action==='connections'&&req.method==='POST') {
    json(res,connectionId?200:201,connectionId?engine.memoryConnections.revoke(projectId,connectionId):engine.memoryConnections.create(projectId,await body(req))); return true;
  }
  check(false,'memory_method_not_allowed',405);
}
