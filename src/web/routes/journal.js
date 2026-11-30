// 프로젝트 인계와 프로젝트 저널 경로.
// server.js의 요청 처리에서 옮겼다. 처리했으면 true, 이 모듈의 경로가 아니면 false를 돌려준다(경로와 응답은 바꾸지 않았다).
import { check, text, hash } from '../../core/util.js';
import { journalOf, pauseCheckpoints } from '../../journal/journal.js';
import { prepareHandoff } from '../../goals/lifecycle/handoff.js';
import { require as requirePermission } from '../../core/permissions.js';
import { m } from '../../../public/i18n/index.js';

export async function journalRoutes(ctx) {
  const { req, res, url, store, json, body, cleanSession, engine, actor } = ctx;
  const source=url.pathname.match(/^\/api\/projects\/([^/]+)\/handoff\/source\/([^/]+)$/);
  if(source&&req.method==='GET') {
    requirePermission(actor,'handoffSource');
    const run=store.get('runs',source[2]);check(run?.projectId===source[1],m('srvother.route.noGoal'),404);
    const session=store.get('sessions',run.sessionId);check(session,m('srvother.route.noGoalAgent'),409);
    json(res,200,prepareHandoff(engine,run,session,{id:'preview',kind:'work'},{inspect:true}));return true;
  }
  const summaryPath=url.pathname.match(/^\/api\/projects\/([^/]+)\/handoff\/summary$/);
  if(summaryPath&&req.method==='POST') {
    requirePermission(actor,'handoffSummarySave');
    const input=await body(req),run=store.get('runs',input.runId);check(run?.projectId===summaryPath[1],m('srvother.route.noGoal'),404);
    const session=store.get('sessions',run.sessionId);check(session,m('srvother.route.noGoalAgent'),409);
    const summary=text(input.summary,m('srvother.name.handoffSummary'),32000);
    store.transaction(()=>{
      const current=prepareHandoff(engine,store.get('runs',run.id),session,{id:'preview',kind:'work'},{inspect:true});
      check(current.sourceBasisDigest===input.sourceBasisDigest,m('srvother.route.handoffChanged'),409);
      const key=`goal-handoff-summary:${run.projectId}:${current.sourceBasisDigest}`,old=store.get('meta',key),bodyHash=hash(summary);
      check((old?.revision??0)===(input.expectedSummaryRevision??0)&&(old?.bodyHash??null)===(input.expectedSummaryHash??null),
        m('srvother.route.summaryChanged'),409);
      prepareHandoff(engine,store.get('runs',run.id),session,{id:'preview',kind:'work'},{candidateSummary:summary});
      const versionId=`${key}:${bodyHash}`,saved=store.get('meta',versionId);
      if(!saved) store.put('meta',{id:versionId,kind:'goal-handoff-summary-version',projectId:run.projectId,sourceBasisDigest:current.sourceBasisDigest,
        body:summary,bodyHash,createdAt:Date.now()});
      store.put('meta',{id:key,kind:'goal-handoff-summary-pointer',projectId:run.projectId,sourceBasisDigest:current.sourceBasisDigest,
        currentId:versionId,bodyHash,revision:(old?.revision??0)+1});
    });
    json(res,200,{saved:true});return true;
  }
  const checkpoint=url.pathname.match(/^\/api\/projects\/([^/]+)\/checkpoints\/([^/]+)\/(\d+)$/);
  if(checkpoint&&req.method==='GET') {
    requirePermission(actor,'completionSource');
    const row=store.get('meta',`goal-checkpoint:${checkpoint[2]}:${checkpoint[3]}`);
    check(row?.projectId===checkpoint[1],m('srvother.route.noCompletionRecord'),404);json(res,200,{checkpoint:row});return true;
  }
  const repair=url.pathname.match(/^\/api\/projects\/([^/]+)\/handoff\/regenerate$/);
  if(repair&&req.method==='POST') {
    requirePermission(actor,'handoffRestore');
    const input=await body(req),run=store.get('runs',input.runId);
    check(run?.projectId===repair[1],m('srvother.route.noGoal'),404);
    let restored=0;
    for(const pending of store.all('meta').filter(m=>m.kind==='goal-handoff-pending'&&m.projectId===repair[1]&&m.status==='done'&&m.docId)) {
      const old=store.get('meta',pending.docId);if(old&&old.bodyHash===pending.bodyHash&&hash(old.body)===pending.bodyHash)continue;
      const cp=store.get('meta',`goal-checkpoint:${pending.runId}:${pending.version}`);
      check(cp?.digest===pending.checkpointDigest&&hash(JSON.stringify(cp.snapshot))===cp.digest
        &&typeof pending.recoveryBody==='string'&&hash(pending.recoveryBody)===pending.bodyHash,m('srvother.route.handoffEvidence'),409);
      store.put('meta',{id:pending.docId,kind:'goal-handoff',projectId:repair[1],revision:1,basisHash:pending.basisHash,
        body:pending.recoveryBody,bodyHash:pending.bodyHash,createdAt:pending.createdAt||Date.now()});restored++;
    }
    if(restored) {json(res,200,{restored:true,count:restored});return true;}
    const delivery=store.where('deliveries','runId',run.id).filter(d=>d.version===run.version).at(-1);
    check(delivery,m('srvother.route.noHandoffDelivery'),409);
    const session=store.get('sessions',delivery.sessionId);check(session,m('srvother.route.noHandoffAgent'),409);
    const result=prepareHandoff(engine,run,session,delivery,{force:true,repair:true});
    json(res,200,{restored:true,revision:result.manifest.revision});return true;
  }
  const handoffPath = url.pathname.match(/^\/api\/projects\/([^/]+)\/handoff$/);
  if (handoffPath && req.method === 'GET') {
    const projectId = handoffPath[1];
    check(store.get('projects', projectId), m('srvother.route.noProject'), 404);
    const runs = store.all('runs').filter(r => r.projectId === projectId);
    const ids = new Set(runs.map(r => r.id));
    const roles = new Set(runs.flatMap(r => [r.sessionId, r.workerId, r.reviewerId]));
    json(
      res,
      200,
      {
        project:store.get('projects', projectId),
        journal:store.all('journal').filter(e => e.projectId === projectId),
        runs,
        pauseCheckpoints:pauseCheckpoints(runs),
        sessions:store.all('sessions').filter(s => roles.has(s.id)).map(s => cleanSession(s, store)),
        deliveries:store.all('deliveries').filter(d => ids.has(d.runId)),
        historyDirectory:journalOf(store).directory
      }
    );
    return true;
  }
  const journalPath = url.pathname.match(/^\/api\/projects\/([^/]+)\/journal(?:\/([^/]+))?$/);
  if (journalPath) {
    const [, projectId, rawEntryId] = journalPath;
    let entryId;try {entryId=rawEntryId===undefined?undefined:decodeURIComponent(rawEntryId);}catch{check(false,m('srvother.route.journalId'),400);}
    check(store.get('projects', projectId), m('srvother.route.noProject'), 404);
    if (req.method === 'GET') {
      json(res, 200, url.searchParams.has('history')
        ? store.all('journal_history').filter(e => e.projectId === projectId && (!entryId || e.entryId === entryId))
        : store.all('journal').filter(e => e.projectId === projectId && !e.archived));
      return true;
    }
    if (req.method === 'POST') {
      const input = await body(req), old = store.get('journal', entryId || 'project:' + projectId);
      check(!entryId || old?.projectId === projectId, m('srvother.route.noJournalEntry'), 404);
      check(!old || input.revision === old.revision, m('srvother.route.revisionChanged'), 409);
      const status = input.status ?? old?.status ?? 'backlog';
      check(['backlog','in_progress','paused','completed'].includes(status), m('srvother.route.journalStatus'));
      check(input.archived === undefined || typeof input.archived === 'boolean', m('srvother.route.archivedFlag'));
      check(input.notes === undefined || typeof input.notes === 'string' && input.notes.length <= 16000, m('srvother.route.notesLength'));
      const entry = { ...old, id: old?.id || 'project:' + projectId, projectId,
        title: text(input.title ?? old?.title, m('srvother.name.title'), 160), notes: input.notes ?? old?.notes ?? '', status,
        archived: input.archived ?? old?.archived ?? false, createdAt: old?.createdAt || Date.now(), updatedAt: Date.now(),
        revision: (old?.revision || 0) + 1 };
      json(res, old ? 200 : 201, journalOf(store).save(entry, entry.archived ? 'archived' : old ? 'edited' : 'created'));
      return true;
    }
  }
  return false;
}
