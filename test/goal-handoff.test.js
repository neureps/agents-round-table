import test from 'node:test';
import assert from 'node:assert/strict';
import { Store } from '../src/core/store.js';
import { Engine } from '../src/engine.js';
import { finalizeCompletion,recoverLegacyCheckpoint } from '../src/goals/lifecycle/checkpoint.js';
import { composeHandoffDelivery,validateHandoff,prepareHandoff,materializePendingHandoffs } from '../src/goals/lifecycle/handoff.js';
import { hash } from '../src/core/util.js';

test('handoff is bound to current source, body, session and recoverable exact document',async t=>{
  const store=new Store(),engine=new Engine(store);t.after(async()=>{await engine.shutdown();store.close();});
  const project={id:'p',intake:{revision:1,spec:{outcome:'사양 🧪'},questions:[]}};store.put('projects',project);
  const old={id:'old',version:1,projectId:'p',status:'completed',sessionId:'s',goal:'이전 목표',criteria:[{id:'c',label:'검증',status:'passed',evidence:[]}]};
  const session={id:'s',instance:'i',state:'idle',provider:'codex',transport:'managed',interface:'cli'};store.put('sessions',session);store.put('runs',old);
  store.transaction(()=>finalizeCompletion(engine,'old',1));
  await materializePendingHandoffs(engine);
  const run={id:'new',version:1,projectId:'p',status:'ready',sessionId:'s',criteria:[]};store.put('runs',run);
  const delivery={id:'d',runId:'new',version:1,sessionId:'s',instance:'i',status:'claimed',kind:'work',body:'기본'};store.put('deliveries',delivery);
  const {sent}=composeHandoffDelivery(engine,run,session,delivery);store.put('deliveries',delivery);
  assert.match(sent.body,/필수 프로젝트 인계/);assert.match(sent.body,/checkpoints\/old\/1/);
  assert.equal(delivery.handoffManifest.finalSentHash,hash(sent.body));validateHandoff(engine,run,session,sent,delivery.handoffManifest);
  const docId=delivery.handoffManifest.docId;store.db.prepare('DELETE FROM meta WHERE id=?').run(docId);
  assert.throws(()=>validateHandoff(engine,run,session,sent,delivery.handoffManifest),/인계 문서/);
  assert.throws(()=>prepareHandoff(engine,run,session,delivery),/인계 문서/);
  const pending=store.get('meta','goal-handoff-pending:old:1');
  store.put('meta',{id:pending.docId,kind:'goal-handoff',projectId:'p',revision:1,basisHash:pending.basisHash,body:pending.recoveryBody,bodyHash:pending.bodyHash});
  validateHandoff(engine,run,session,sent,delivery.handoffManifest);
  store.put('journal',{id:'project:p',projectId:'p',revision:1,status:'in_progress',notes:'새 결정'});
  assert.throws(()=>validateHandoff(engine,run,session,sent,delivery.handoffManifest),/변경/);
  store.put('projects',{...project,intake:{...project.intake,spec:{outcome:'변경'}}});
  assert.throws(()=>validateHandoff(engine,run,session,sent,delivery.handoffManifest),/변경/);
});

test('large historical evidence uses a compact summary with explicit original references',async t=>{
  const store=new Store(),engine=new Engine(store);t.after(async()=>{await engine.shutdown();store.close();});
  store.put('projects',{id:'p',intake:{spec:{outcome:'핵심 사양'},questions:[]}});
  const criteria=Array.from({length:20},(_,i)=>({id:`c${i}`,label:'검증',status:'passed',evidence:[{id:i+1,version:1,source:'file',passed:true,detail:'근거'}]}));
  const old={id:'old',version:1,projectId:'p',status:'completed',sessionId:'s',goal:'완료',criteria};store.put('runs',old);
  for(let i=0;i<300;i++)store.put('deliveries',{id:`d${i}`,runId:'old',version:1,resultSource:{bodyHash:'a'.repeat(64)}});
  store.transaction(()=>finalizeCompletion(engine,'old',1));
  await materializePendingHandoffs(engine);
  const run={id:'new',version:1,projectId:'p',status:'ready',sessionId:'s',criteria:[]};store.put('runs',run);
  const result=prepareHandoff(engine,run,{id:'s',instance:'i'},{id:'d',kind:'work'},{force:true}),doc=store.get('meta',result.manifest.docId);
  const body=JSON.parse(doc.body);assert.equal(body.summaryOmitted,true);assert.equal(body.previousGoals[0].criteria.length,20);
  assert.match(body.previousGoals[0].checkpointRef,/checkpoints\/old\/1/);assert(Buffer.byteLength(doc.body)<=32768);
});

test('oversized essential journal requires a reviewed source-bound summary without changing the current spec',async t=>{
  const store=new Store(),engine=new Engine(store);t.after(async()=>{await engine.shutdown();store.close();});
  store.put('projects',{id:'p',intake:{spec:{outcome:'필수 사양'},questions:[]}});
  store.put('journal',{id:'project:p',projectId:'p',revision:1,notes:'기록 🧪'.repeat(8000)});
  const run={id:'r',version:1,projectId:'p',status:'ready',sessionId:'s',criteria:[]};store.put('runs',run);
  const session={id:'s',instance:'i'},delivery={id:'d',kind:'work'};
  {      // 결함 34: 상한을 넘어도 실행을 막지 않고 앱이 결정적으로 줄인다(긴 기록은 앞부분만, 원본은 참조 주소로)
    const auto=prepareHandoff(engine,run,session,delivery),shown=JSON.parse(store.get('meta',auto.manifest.docId).body);
    assert.equal(shown.compaction.level,'compact');assert.equal(shown.journal[0].notesTruncated,true);assert(Buffer.byteLength(JSON.stringify(shown))<=32768);
  }
  const source=prepareHandoff(engine,run,session,delivery,{inspect:true}),body='사용자 검토 요약';
  const key=`goal-handoff-summary:p:${source.sourceBasisDigest}`,versionId=`${key}:${hash(body)}`;
  store.put('meta',{id:versionId,kind:'goal-handoff-summary-version',body,bodyHash:hash(body)});
  store.put('meta',{id:key,kind:'goal-handoff-summary-pointer',revision:1,currentId:versionId,bodyHash:hash(body)});
  const selected=prepareHandoff(engine,run,session,delivery),doc=store.get('meta',selected.manifest.docId),shown=JSON.parse(doc.body);
  assert.equal(shown.spec.spec.outcome,'필수 사양');assert.equal(shown.reviewedSummary.body,body);
  const journal=store.get('journal','project:p');journal.revision++;journal.notes+='changed';store.put('journal',journal);
  assert.ok(prepareHandoff(engine,run,session,delivery).manifest.docId,'a changed oversized journal is still sent compacted, not blocked');
});

test('lost modern checkpoint is not silently replaced as legacy',async t=>{
  const store=new Store(),engine=new Engine(store);t.after(async()=>{await engine.shutdown();store.close();});
  const run={id:'old',version:1,projectId:'p',status:'completed',sessionId:'s',criteria:[]};store.put('runs',run);
  store.put('meta',{id:'goal-cleanup:old:1',kind:'goal-cleanup',status:'pending'});
  assert.throws(()=>recoverLegacyCheckpoint(engine,run),/체크포인트/);
});

test('the final guard never recreates a lost checkpoint',async t=>{
  const store=new Store(),engine=new Engine(store);t.after(async()=>{await engine.shutdown();store.close();});
  store.put('projects',{id:'p',intake:{spec:{outcome:'spec'},questions:[]}});
  const s={id:'s',instance:'i',state:'idle',provider:'codex',transport:'managed',interface:'cli'};store.put('sessions',s);
  store.put('runs',{id:'old',version:1,projectId:'p',status:'completed',sessionId:'s',criteria:[]});
  store.transaction(()=>finalizeCompletion(engine,'old',1));await materializePendingHandoffs(engine);
  const run={id:'new',version:1,projectId:'p',status:'ready',sessionId:'s',criteria:[]};store.put('runs',run);
  const d={id:'d',runId:'new',version:1,sessionId:'s',instance:'i',status:'claimed',kind:'work',body:'base'};store.put('deliveries',d);
  const {sent}=composeHandoffDelivery(engine,run,s,d);store.put('deliveries',d);
  store.db.prepare('DELETE FROM meta WHERE id=?').run('goal-checkpoint:old:1');
  assert.throws(()=>validateHandoff(engine,run,s,sent,d.handoffManifest),/완료 기록/);
  assert.equal(store.get('meta','goal-checkpoint:old:1'),null);
});

test('two pending checkpoints materialize independently and remain done on restart pass',async t=>{
  const store=new Store(),engine=new Engine(store);t.after(async()=>{await engine.shutdown();store.close();});
  store.put('projects',{id:'p',intake:{spec:{outcome:'합성'},questions:[]}});
  for(const id of ['a','b']) {store.put('runs',{id,version:1,projectId:'p',status:'completed',sessionId:'s',criteria:[]});
    store.transaction(()=>finalizeCompletion(engine,id,1));}
  await materializePendingHandoffs(engine);
  for(const id of ['a','b']) assert.equal(store.get('meta',`goal-handoff-pending:${id}:1`).status,'done');
  const ids=['a','b'].map(id=>store.get('meta',`goal-handoff-pending:${id}:1`).docId);
  await materializePendingHandoffs(engine);assert.deepEqual(['a','b'].map(id=>store.get('meta',`goal-handoff-pending:${id}:1`).docId),ids);
});

test('disk copy failure leaves valid SQLite handoff usable for the next goal',async t=>{
  const store=new Store(),engine=new Engine(store);t.after(async()=>{await engine.shutdown();store.close();});
  engine.dataDir='/synthetic-fixture';engine.recordWrite=async()=>{throw Object.assign(Error('disk unavailable'),{code:'EACCES'});};
  store.put('projects',{id:'p',intake:{spec:{outcome:'합성'},questions:[]}});
  const old={id:'old',version:1,projectId:'p',status:'completed',sessionId:'s',criteria:[]};store.put('runs',old);
  store.transaction(()=>finalizeCompletion(engine,'old',1));await materializePendingHandoffs(engine);
  assert.equal(store.get('meta','goal-handoff-pending:old:1').status,'done');assert.equal(engine.recordErrors.get('p').what,'handoff');
  const run={id:'new',version:1,projectId:'p',status:'ready',sessionId:'s',criteria:[]};store.put('runs',run);
  assert.ok(prepareHandoff(engine,run,{id:'s',instance:'i'},{id:'d',kind:'work'},{force:true}).text);
  engine.dataDir=null;
});

test('many completed goals no longer hit the handoff size limit: the oldest become reference-only, the newest four stay detailed, the document stays within the limit and says what was compacted',async t=>{
  const store=new Store(),engine=new Engine(store);t.after(async()=>{await engine.shutdown();store.close();});
  store.put('projects',{id:'p',intake:{spec:{outcome:'핵심 사양'},questions:[]}});
  const N=40;
  for(let g=0;g<N;g++){
    const criteria=Array.from({length:6},(_,i)=>({id:`c${i}`,label:`검증 ${i}`,status:'passed',evidence:[{id:i+1,version:1,source:'file',passed:true,detail:'근거 '.repeat(30)}]}));
    store.put('runs',{id:`old${g}`,version:1,projectId:'p',status:'completed',sessionId:'s',goal:`완료한 목표 ${g}`,criteria,createdAt:g+1});
    store.transaction(()=>finalizeCompletion(engine,`old${g}`,1));
  }
  await materializePendingHandoffs(engine);
  const run={id:'new',version:1,projectId:'p',status:'ready',sessionId:'s',criteria:[]};store.put('runs',run);
  const result=prepareHandoff(engine,run,{id:'s',instance:'i'},{id:'d',kind:'work'},{force:true}),doc=store.get('meta',result.manifest.docId),body=JSON.parse(doc.body);
  assert(Buffer.byteLength(doc.body)<=32768,'within the limit');
  assert.equal(body.previousGoals.length,N,'every earlier goal is still listed');
  assert.ok(body.compaction&&body.compaction.olderGoalsRefsOnly>0&&body.compaction.recentGoalsDetailed<=4);
  const refsOnly=body.previousGoals.filter(g=>g.criteriaCount!==undefined),detailed=body.previousGoals.filter(g=>g.criteriaCount===undefined);
  assert.equal(refsOnly.length,body.compaction.olderGoalsRefsOnly);assert.equal(detailed.length,body.compaction.recentGoalsDetailed);
  assert.match(refsOnly[0].checkpointRef,/checkpoints\/old0\/1/,'the original stays reachable by reference');
  assert.deepEqual(body.previousGoals.slice(-detailed.length).map(g=>g.runId),detailed.map(g=>g.runId),'the newest goals are the detailed ones');
  assert.ok(detailed.every(g=>Array.isArray(g.criteria)&&g.criteria.length===6));
});

// 결함 34: 목표 40개 이상 + 긴 대화 지시·긴 이력이 있는 실제 모양에서도 인계가 상한 안으로 들어가고 work 전달이 막히지 않는다.
test('many completed goals with long evidence, many run journals and other history still fit in the handoff limit (deterministic compaction, no review needed)',async t=>{
  const store=new Store(),engine=new Engine(store);t.after(async()=>{await engine.shutdown();store.close();});
  store.put('projects',{id:'p',intake:{spec:{outcome:'핵심 사양'},questions:[]}});
  const criteria=Array.from({length:6},(_,i)=>({id:`c${i}`,label:`검증 ${'긴 설명 '.repeat(20)}`,status:'passed',evidence:[{id:i+1,version:1,source:'file',passed:true,detail:'근거 '.repeat(200)}]}));
  for(let n=0;n<60;n++){
    store.put('runs',{id:`old${n}`,version:1,projectId:'p',status:'completed',sessionId:'s',goal:`완료한 목표 ${n} ${'설명 '.repeat(80)}`,createdAt:n+1,criteria});
    store.put('journal',{id:`run:old${n}`,projectId:'p',revision:3,status:'done',notes:`기록 ${n} `.repeat(300)});
    for(let k=0;k<2;k++)store.put('deliveries',{id:`d${n}-${k}`,runId:`old${n}`,version:1,resultSource:{bodyHash:'a'.repeat(64)}});
    store.transaction(()=>finalizeCompletion(engine,`old${n}`,1));
    store.put('runs',{id:`skip${n}`,version:1,projectId:'p',status:'skipped',sessionId:'s',goal:`건너뜀 ${n}`,createdAt:n+1,criteria:[]});
  }
  await materializePendingHandoffs(engine);
  const run={id:'new',version:1,projectId:'p',status:'ready',sessionId:'s',criteria:[]};store.put('runs',run);
  const result=prepareHandoff(engine,run,{id:'s',instance:'i'},{id:'d',kind:'work'},{force:true}),doc=store.get('meta',result.manifest.docId),body=JSON.parse(doc.body);
  assert(Buffer.byteLength(doc.body)<=32768,`fits: ${Buffer.byteLength(doc.body)}`);
  assert.equal(body.summaryOmitted,true);assert.ok(body.compaction,'the reduction is stated');assert.match(body.refs.checkpoint,/checkpoints\/<runId>/);
  assert.ok(JSON.stringify(body).includes('old59'),'the newest goals stay by name');
});

// 2026-11-30 운영: 목표가 12개를 넘자 앞 목표가 「참조만」으로 줄면서 리뷰·총괄이 남긴 빈틈 항목이 다음 목표에 전해지지 않았다(남긴 주소는 에이전트가 읽을 수 없다).
const reviewed = (runId, kind, n, unresolved) => ({ id: `${kind}-${runId}`, runId, projectId: 'p', version: 1, kind, createdAt: n, status: 'succeeded', resultPacket: { kind: 'model_claim', claim: { decisions: [], changes: [], verification: [], unresolved, references: [] } } });
async function finished(t, goals, items) {
  const store = new Store(), engine = new Engine(store);t.after(async () => { await engine.shutdown();store.close(); });
  store.put('projects', { id: 'p', intake: { spec: { outcome: '핵심 사양' }, questions: [] } });
  const criteria = Array.from({ length: 4 }, (_, i) => ({ id: `c${i}`, label: '검증', status: 'passed', evidence: [{ id: i + 1, version: 1, source: 'file', passed: true, detail: '근거 '.repeat(150) }] }));
  for (let n = 0; n < goals; n++) {
    store.put('runs', { id: `old${n}`, version: 1, projectId: 'p', status: 'completed', sessionId: 's', goal: `완료한 목표 ${n}`, createdAt: n + 1, criteria });
    for (const [k, kind] of ['review', 'decision'].entries()) { const list = items(n, kind);if (list.length) store.put('deliveries', reviewed(`old${n}`, kind, k + 1, list)); }
    store.transaction(() => finalizeCompletion(engine, `old${n}`, 1));
  }
  await materializePendingHandoffs(engine);
  const run = { id: 'new', version: 1, projectId: 'p', status: 'ready', sessionId: 's', criteria: [] };store.put('runs', run);
  const result = prepareHandoff(engine, run, { id: 's', instance: 'i' }, { id: 'd', kind: 'work' }, { force: true }), doc = store.get('meta', result.manifest.docId);
  assert(Buffer.byteLength(doc.body) <= 32768, `fits: ${Buffer.byteLength(doc.body)}`);
  return JSON.parse(doc.body);
}

test('open items a Reviewer and the Coordinator left stay verbatim in the handoff even when the goal is reduced to references', async t => {
  const body = await finished(t, 20, (n, kind) => (n === 2 ? [`${kind} 빈틈: 가장 작은 화면의 스크롤 유무를 따로 적지 않음`] : []));
  const old = body.previousGoals.find(g => g.runId === 'old2');
  assert.ok(body.compaction, 'the goal list was reduced');
  assert.deepEqual(old.openItems, { review: ['review 빈틈: 가장 작은 화면의 스크롤 유무를 따로 적지 않음'], decision: ['decision 빈틈: 가장 작은 화면의 스크롤 유무를 따로 적지 않음'] });
  assert.match(body.openItemsNote, /원문/);
  assert.equal(body.previousGoals.filter(g => g.openItems).length, 1);
});

test('open items that do not fit are counted with where the original is; the newest goals keep theirs verbatim', async t => {
  const body = await finished(t, 14, (n, kind) => (kind === 'review' ? Array.from({ length: 8 }, (_, i) => `목표 ${n} 빈틈 ${i}: ${'아직 확인하지 못한 내용 '.repeat(12)}`) : []));
  const entry = n => body.previousGoals.find(g => g.runId === `old${n}`);
  assert.equal(entry(13).openItems.review.length, 8);
  assert.deepEqual(entry(0).openItems, { omitted: 8, source: ['/api/deliveries/review-old0'] });
});

test('a project whose goals left no open items gets the same handoff text as before', async t => {
  const body = await finished(t, 3, () => []);
  assert.equal(body.openItemsNote, undefined);assert.equal(body.previousGoals.some(g => g.openItems), false);
});
