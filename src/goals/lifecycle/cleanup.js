import { m, setMsg } from '../../../public/i18n/index.js';
import { runSessionIds } from '../run-sessions.js';
import { hash } from '../../core/util.js';
function validChain(first,history,current) {
  if(typeof first!=='string'||!first||!Array.isArray(history)) return false;
  let at=first;for(const step of history) {if(!step||step.from!==at||typeof step.to!=='string'||!step.to||!step.recoveryId)return false;at=step.to;}
  return at===current;
}

const HELD_RETRY_MS=5*60*1000;
// A deletion and its receipt share a transaction; a failed delete rolls everything back.
export function cleanupCompleted(engine) {
  const {store}=engine;
  const rows=store.db.prepare("SELECT data FROM meta WHERE json_extract(data,'$.kind')='goal-cleanup' AND json_extract(data,'$.status')!='done'")
    .all().map(r=>JSON.parse(r.data));
  for(const row of rows) {
    const run=store.peek('runs',row.runId),checkpoint=store.peek('meta',`goal-checkpoint:${row.runId}:${row.version}`);      // 읽기만 한다(공유 조회)
    if(!run||run.status!=='completed'||run.version!==row.version||!checkpoint||checkpoint.digest!==row.checkpointDigest
      ||hash(JSON.stringify(checkpoint.snapshot))!==checkpoint.digest) continue;
    const owned=store.peekAll('sessions').filter(s=>s.createdForRunId===run.id&&s.ownership==='exclusive');
    for(const original of owned) {
      const prior=row.results?.[original.id];
      if(prior?.status==='held'&&engine.now()-(prior.at||0)<HELD_RETRY_MS) continue;      // 보류 이유는 금방 바뀌지 않는다: 매 tick(250ms) 전체 기록을 다시 읽지 않고 5분마다 다시 본다
      try {
        store.transaction(()=>{
          const current=store.get('meta',row.id),session=store.get('sessions',original.id),fresh=store.get('runs',run.id);
          if(!current||!session||fresh?.status!=='completed'||fresh.version!==row.version) return;
          const results={...(current.results||{})};
          const proven=store.all('meta').some(m=>m.runId===run.id && (m.kind==='goal-start'&&m.status==='bound'
            &&Object.values(m.roles||{}).some(slot=>slot.ownership==='exclusive'&&slot.binding?.sessionId===session.id
              &&slot.binding?.instance===session.instance&&validChain(slot.instance,slot.instanceHistory||[],session.instance))
            ||m.kind==='goal-role-owned'&&m.ownership==='exclusive'&&m.sessionId===session.id
              &&validChain(m.instance,m.instanceHistory||[],session.instance)));
          const referenced=store.all('runs').some(r=>r.id!==run.id&&runSessionIds(r).includes(session.id));
          const approval=engine.approvals.list().some(a=>a.sessionId===session.id);
          const blockers=engine.sessionDeletionCheck(session.id).blockers;
          const own=!proven?'ownership':referenced?'referenced':approval?'approval':null;
          const reason=own?String(m(`srvgoals.goalCleanup.${own}`)):blockers.map(b=>b.reason).join(' ');
          if(reason) {
            const msg=own?m(`srvgoals.goalCleanup.${own}`):blockers.every(b=>b.reasonMsg)?m('srvgoals.goalCleanup.joined',...blockers.map(b=>b.reasonMsg)):null;
            results[session.id]={status:'held',reason,...(msg?{reasonMsg:msg}:{}),at:engine.now()};
          }
          else {
            engine.deleteSession(session.id,{confirm:true,instance:session.instance,name:session.name},{by:'goal-cleanup'});
            results[session.id]={status:'removed',instance:session.instance};
          }
          store.put('meta',{...current,results,updatedAt:engine.now()});
        });
      } catch(error) {
        const current=store.get('meta',row.id);
        const reason=String(error.message||m('srvgoals.goalCleanup.waiting')).slice(0,300),msg=error.message?error.msg:m('srvgoals.goalCleanup.waiting');
        const held={status:'held',reason,at:engine.now()};
        if(msg&&String(msg)===reason) setMsg(held,'reason',msg);
        if(current) store.put('meta',{...current,results:{...current.results,[original.id]:held},updatedAt:engine.now()});
      }
    }
    const current=store.get('meta',row.id);
    if(current&&!store.peekAll('sessions').some(s=>s.createdForRunId===run.id&&s.ownership==='exclusive'))
      store.put('meta',{...current,status:'done',updatedAt:engine.now()});
  }
}
