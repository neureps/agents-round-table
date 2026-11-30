import path from 'node:path';
import os from 'node:os';
import { X509Certificate } from 'node:crypto';
import { mkdir, readFile } from 'node:fs/promises';
import { id, hash, secret, check, text, integer, uuid } from '../core/util.js';
import { lanAddress, pinnedRequest, privateTlsServer } from '../core/tls.js';
import { dataPaths } from '../core/paths.js';
import { readPrivateFile, writePrivateFile, checkPrivateFile } from '../core/private-files.js';
import { runSessionIds } from '../goals/run-sessions.js';
import { defaultPort } from '../core/ports.js';
import { m, setMsg, isMsg, render } from '../../public/i18n/index.js';

const protocol = 'roundtable-observe/v1';
const STALE_MS = 30000, SHARE_PROJECT_LIMIT = 100, SHARE_BYTES_LIMIT = 500000, SHARE_ITEM_LIMIT = 300;
const activityOf = item => item.finishedAt || item.updatedAt || item.lastSeen || item.startedAt || item.createdAt || 0;
const runStates = new Set([
  'ready',
  'waiting_result',
  'evaluating',
  'waiting_review',
  'monitoring',
  'awaiting_user',
  'pausing',
  'paused',
  'blocked',
  'limit_reached',
  'completed',
  'cancelled'
]);
const compact = (value, size = 1000) => typeof value === 'string' ? value.slice(0,size) : '';
const finite = value => Number.isFinite(value) ? value : null;
const fingerprint = value => String(value || '').replace(/:/g,'').toLowerCase();
export const projectId = cwd => hash(cwd).slice(0,24);
// 저장된 프로젝트의 전송용 id. 옛 버전의 검사(24자리 hex)를 통과하도록 저장 id(uuid)에서 만든다.
export const storedProjectId = key => hash('project:' + key).slice(0,24);

// This module has no Engine/adapter references and never handles commands or model input.
export function sanitizeSnapshot(input, expectedNodeId) {
  check(input?.protocol === protocol && input.node?.id === expectedNodeId && uuid(input.node.epoch), m('srvdevices.observation.protocol'), 400);
  check(Number.isSafeInteger(input.node.seq) && input.node.seq >= 0 && Array.isArray(input.projects) && input.projects.length <= 100, m('srvdevices.observation.badSnapshot'), 400);
  return { protocol,
    node: {
      id: expectedNodeId,
      name: compact(input.node.name,100),
      epoch: input.node.epoch,
      seq: input.node.seq,
      at: finite(input.node.at),
      os: compact(input.node.os,30)
    },
  projects: input.projects.map(p => {
      check(
        typeof p.id === 'string'
          && /^[a-f0-9]{24}$/.test(p.id)
          && Array.isArray(p.runs)
          && p.runs.length <= 300
          && Array.isArray(p.sessions)
          && p.sessions.length <= 300,
        m('srvdevices.observation.badProject')
      );
      return { id: p.id, name: compact(p.name,200), paused: p.paused === true, sessions: p.sessions.map(s => {
        check(uuid(s.id), m('srvdevices.observation.badSession'));
        // name and role are optional additions: a peer on an older version simply omits them.
        return {
          id:s.id,
          nativeId:uuid(s.nativeId)?s.nativeId:null,
          provider:compact(s.provider,30),
          interface:compact(s.interface,20),
          state:compact(s.state,40),
          name:compact(s.name,100),
          role:['actor','reviewer','coordinator','custom'].includes(s.role)?s.role:null
        };
      }), runs: p.runs.map(r => {
        check(uuid(r.id) && runStates.has(r.status) && Array.isArray(r.criteria) && r.criteria.length <= 30, m('srvdevices.observation.badGoal'));
        return {
          id:r.id,
          version:finite(r.version),
          goal:compact(r.goal,2000),
          status:r.status,
          reason:compact(r.reason,1000),
          iteration:finite(r.iteration),
          maxIterations:finite(r.maxIterations),
          recovery:r.recovery
            &&['waiting_connection','waiting_reply','none'].includes(r.recovery.state)
            ?{state:r.recovery.state,pending:finite(r.recovery.pending),since:finite(r.recovery.since)}
            :null,
          sessionId:uuid(r.sessionId)?r.sessionId:null,
          criteria:r.criteria.map(c => ({
            id:compact(c.id,40),
            label:compact(c.label,500),
            type:compact(c.type,30),
            status:compact(c.status,40),
            evidence:c.evidence
              ?{
                id:finite(c.evidence.id),
                source:compact(c.evidence.source,30),
                at:finite(c.evidence.at),
                version:finite(c.evidence.version),
                passed:c.evidence.passed===true,
                hash:compact(c.evidence.hash,64),
                value:finite(c.evidence.value)
              }
              :null
          }))
        };
      }) };
    }) };
}

// 인증서 지문이 고정값과 같을 때까지 헤더와 키를 보내지 않는다(core/tls.js). 상대가 거절하면 응답 코드를 메시지에 남긴다.
// 여러 안내를 한 줄로 잇는 문장(하나면 그대로).
const joined = list => (list.length === 1 ? list[0] : m('srvdevices.observation.noteList', ...list));

export async function directExchange(peer, snapshot) {
  check(Buffer.byteLength(JSON.stringify(snapshot)) <= 512000, m('srvdevices.observation.snapshotTooLarge'));
  try {
    return await pinnedRequest(
      { url: peer.url, fingerprint: peer.fingerprint, token: peer.key },
      { path: '/v1/exchange', body: snapshot, maxBodyBytes: 512000, maxResponseBytes: 512000 }
    );
  }
  catch (error) {
    const refused = m('srvdevices.observation.refused', error.status);
    throw error.remote ? Object.assign(new Error(String(refused)), { msg: refused }) : error;
  }
}

export class PeerObserver {
  constructor(store, {now=()=>Date.now(), exchange=directExchange, dataDir=null, onSharePolicyChange=null}={}) {
    this.listenerFile=dataDir?dataPaths(dataDir).observationListener:null;
    this.listenerConfig={enabled:false};
    this.listenerError=null;
    this.configuring=false;
    this.store=store;
    this.now=now;
    this.exchange=exchange;
    this.onSharePolicyChange=onSharePolicyChange;
    this.epoch=id();
    this.inflight=new Set();
    this.jobs=new Set();
    this.listener=null;
    this.listenerInfo=null;
    this.closed=false;
    let node=store.get('meta','node');
    if(!node){
      node={id:'node',nodeId:id(),name:os.hostname()};
      store.put('meta',node);
    }
    this.node=node;
  }
  // 상대에게 보여 줄 프로젝트 묶음. 저장된 프로젝트(이름·소속 목표)를 기준으로 하고, 프로젝트에 속하지 않은 목표와 어디에도 묶이지 않은 에이전트는
  // 작업 폴더마다 하나로 묶는다(id는 폴더 경로의 해시, 이름은 폴더 이름). 같은 폴더에 프로젝트가 둘이면 카드도 둘이다.
  groups() {
    const projects = this.store.all('projects'), runs = this.store.all('runs'), sessions = this.store.all('sessions');
    // 프로젝트 일시정지로 멈춘 목표만 센다(재시작 복구 등으로 멈춘 목표는 제외).
    const pausedOf = members => members.some(r => r.projectPause && ['pausing', 'paused'].includes(r.status));
    const bound = new Set();
    const stored = projects.map(project => {
      const members = runs.filter(r => r.projectId === project.id);
      const ids = new Set([project.intake?.lead?.sessionId, ...members.flatMap(runSessionIds)].filter(Boolean));
      const selected = sessions.filter(session => ids.has(session.id));
      selected.forEach(session => bound.add(session.id));
      const cwds = [...new Set([...members.map(r => r.cwd), ...selected.map(s => s.cwd)].filter(Boolean))];
      return { id: storedProjectId(project.id), kind: 'project', name: project.name, cwds, runs: members, sessions: selected, paused: pausedOf(members) };
    });
    const known = new Set(projects.map(project => project.id));
    const loose = runs.filter(r => !known.has(r.projectId));
    const unbound = sessions.filter(session => !bound.has(session.id));
    const folders = new Set([...loose.map(r => r.cwd), ...unbound.map(session => session.cwd)].filter(Boolean));
    const byFolder = [...folders].map(cwd => {
      const members = loose.filter(r => r.cwd === cwd);
      return { id: projectId(cwd), kind: 'folder', name: path.basename(cwd), cwds: [cwd], runs: members,
        sessions: unbound.filter(session => session.cwd === cwd), paused: pausedOf(members) };
    });
    return [...stored, ...byFolder];
  }
  // 수동 공유 목록과 상태 화면에 쓰는 요약(id·이름·작업 폴더). 목표나 명시적으로 연결된 접수 총괄의 폴더가 있으면 표시한다.
  localProjects() {
    return this.groups().map(group => ({ id: group.id, kind: group.kind, name: group.name, cwd: group.cwds[0] || '', paused: group.paused }));
  }
  // 프로젝트 하나에 담는 세션·목표는 300개까지다. 넘으면 예외 대신 최근 활동순으로 남기고 이유를 모은다(snapshotFor가 shareLimit에 기록한다).
  recent(list,label,context) {
    if(list.length<=SHARE_ITEM_LIMIT)return list;
    const note=m('srvdevices.observation.itemLimit', label, SHARE_ITEM_LIMIT);
    context.notes.add(String(note));
    context.noteMsgs?.set(String(note),note);
    return [...list].sort((a,b)=>activityOf(b)-activityOf(a)).slice(0,SHARE_ITEM_LIMIT);
  }
  // context는 호출한 쪽이 넘기는 보조 정보다: notes(자른 이유)와 runActivity(목표별 마지막 활동)를 snapshot이 채운다.
  snapshot(sharedProjects,context={notes:new Set(),runActivity:new Map()}) {
    const groups = this.groups();
    const allowed = new Set(sharedProjects);
    const seq=Number(this.store.db.prepare("SELECT COALESCE(MAX(seq),0) AS seq FROM events WHERE kind NOT LIKE 'peer.%'").get().seq);
    const runs=this.store.all('runs'),deliveries=this.store.where('deliveries','status','uncertain');
    // 상한 때문에 덜어 낼 때 최근 활동을 가리는 기준
    context.runActivity=new Map(runs.map(r=>[r.id,activityOf(r)]));
    const recovery = run => {
      const pending = deliveries.filter(d => d.runId === run.id && d.version === run.version && d.status === 'uncertain');
      return {
        state: run.restartRecovery ? 'waiting_connection' : pending.length ? 'waiting_reply' : 'none',
        pending: pending.length,
        since: run.restartRecovery?.at || null
      };
    };
    const result={protocol, node:{id:this.node.nodeId,name:this.node.name,epoch:this.epoch,seq,at:this.now(),os:process.platform},
    projects:groups.filter(group=>allowed.has(group.id)).slice(0,SHARE_PROJECT_LIMIT).map(group=>({
      id:group.id,name:group.name,paused:group.paused,
      sessions:this.recent(group.sessions,m('srvdevices.label.agents'),context)
        .map(s=>({id:s.id,nativeId:s.nativeId,provider:s.provider,interface:s.interface,state:s.state,name:s.name,role:s.role})),
      runs:this.recent(group.runs,m('srvdevices.label.goals'),context)
        .map(r=>({
          id:r.id,
          version:r.version,
          goal:r.goal,
          status:r.status==='pausing'?'paused':r.status,      // 옛 버전은 pausing을 모른다. 프로젝트 paused 표시가 마무리 중임을 전한다.
          reason:r.reason,
          iteration:r.iteration,
          maxIterations:r.limits.iterations,
          recovery:recovery(r),
          sessionId:r.sessionId,
          criteria:r.criteria.map(c=>({id:c.id,label:c.label,type:c.type,status:c.status,evidence:c.evidence.at(-1)||null}))
        }))
    }))};
    return sanitizeSnapshot(result,this.node.nodeId);
  }
  status() {
    return {node:{id:this.node.nodeId,name:this.node.name,epoch:this.epoch}, projects:this.localProjects(),
    listener:{...(this.listenerInfo||setMsg({enabled:false},'reason',m('srvdevices.observation.noListener'))),saved:this.listenerConfig.enabled===true,error:this.listenerError,
      ...(this.listenerError&&this.listenerErrorMsg?{errorMsg:this.listenerErrorMsg}:{})},
    peers:this.store.all('peers').filter(p=>p.enabled).map(p=>({id:p.id,name:p.name,url:p.url||null,transport:p.transport,shareAll:p.shareAll===true,
        ...this.shareLimitOf(p),sharedProjects:this.sharedFor(p),snapshot:p.snapshot||null,
        receivedAt:p.receivedAt||null,lastError:p.lastError||null,
        ...(p.lastError&&p.lastErrorMsg?{lastErrorMsg:p.lastErrorMsg}:{}),
        stale:!p.receivedAt||this.now()-p.receivedAt>STALE_MS,staleAt:p.staleAt||null,canControl:false})),
      scope:'private-network',...setMsg({},'reason',m('srvdevices.observation.scope'))};
  }
  // 프로젝트별 마지막 활동 시각(소속 목표와 작업 폴더 에이전트의 가장 최근 기록). 공유 상한을 넘을 때 최근 것부터 남기는 데 쓴다.
  recentProjects() {
    const lastActivity = group => Math.max(
      0,
      ...group.runs.map(activityOf),
      ...group.sessions.map(session => session.lastSeen || session.createdAt || 0)
    );
    return this.groups()
      .map(group => ({ id: group.id, kind: group.kind, name: group.name, cwd: group.cwds[0] || '', paused: group.paused, at: lastActivity(group) }))
      .sort((a, b) => b.at - a.at)
      .map(({ at, ...project }) => project);
  }
  // 상대에게 지금 보여 줄 프로젝트 id. shareAll이면 교환하는 그 시점의 로컬 프로젝트(연결 뒤에 생긴 프로젝트 포함, 상한 100개는 최근 활동순), 아니면 명시한 목록.
  // 명시한 목록은 지금 존재하는 묶음(저장 프로젝트·폴더 묶음)의 id만 남기고, 맞지 않는 옛 선택(이전 버전의 폴더 선택 등)은 따로 센다.
  sharedFor(peer) { return peer.shareAll === true ? this.recentProjects().slice(0,SHARE_PROJECT_LIMIT).map(p=>p.id) : this.explicitShare(peer).kept; }
  // 지금 존재하는 묶음 id만 남기고, 버린 선택을 원인별로 센다: grouped = 그 폴더가 지금도 있지만 목표가 저장 프로젝트로 묶여 폴더 묶음이 사라짐,
  // unknown = 알 수 없는 id(이전 버전의 폴더 선택 등).
  explicitShare(peer) {
    const present = new Set(this.groups().map(group => group.id));
    const folders = new Set([...this.store.all('runs'), ...this.store.all('sessions')].map(item => item.cwd).filter(Boolean).map(projectId));
    const kept = [], dropped = { grouped: 0, unknown: 0 };
    for (const key of peer.sharedProjects || []) {
      if (present.has(key)) kept.push(key);
      else if (folders.has(key)) dropped.grouped += 1;
      else dropped.unknown += 1;
    }
    return { kept, dropped };
  }
  // 버린 선택 안내: 이미 지운 것(peer.droppedShares)과 아직 목록에 남아 있는 것(첫 교환 전에도 상태에서 보인다)을 합친다.
  shareNotice(peer) { return this.shareNotices(peer).join(' · '); }
  shareNotices(peer) {
    const live = this.explicitShare(peer).dropped, saved = peer.droppedShares || {};
    const grouped = (saved.grouped || 0) + live.grouped, unknown = (saved.unknown || 0) + live.unknown;
    return [
      grouped ? m('srvdevices.observation.droppedGrouped', grouped) : null,
      unknown ? m('srvdevices.observation.droppedUnknown', unknown) : null
    ].filter(Boolean);
  }
  // 화면에 보이는 공유 안내(저장해 둔 상한 안내 + 버린 선택 안내). 모든 조각에 키가 있을 때만 shareLimitMsg를 붙인다.
  shareLimitOf(peer) {
    const notices=this.shareNotices(peer),saved=peer.shareLimit;
    const text=[saved,notices.join(' · ')].filter(Boolean).join(' · ')||null;
    const known=!saved||(isMsg(peer.shareLimitMsg)&&render(peer.shareLimitMsg,'ko')===saved);
    if(!text||!known)return {shareLimit:text};
    return {shareLimit:text,shareLimitMsg:joined([...(saved?[peer.shareLimitMsg]:[]),...notices])};
  }
  // 교환할 스냅샷. shareAll이 상한(프로젝트 100개·500KB)을 넘으면 예외 대신 최근 활동순으로 잘라 보내고 peer.shareLimit에 이유를 남긴다.
  snapshotFor(peer) {
    const context={notes:new Set(),noteMsgs:new Map(),runActivity:new Map()};
    const ids=this.sharedFor(peer),snapshot=this.snapshot(ids,context),order=new Map(ids.map((key,index)=>[key,index])),notes=[...context.notes];
    const dropped=peer.shareAll===true?{grouped:0,unknown:0}:this.explicitShare(peer).dropped;
    const size=()=>Buffer.byteLength(JSON.stringify(snapshot));
    const add=msg=>{context.noteMsgs.set(String(msg),msg);notes.push(String(msg));};
    if(peer.shareAll===true&&this.localProjects().length>SHARE_PROJECT_LIMIT){
      add(m('srvdevices.observation.projectCap', SHARE_PROJECT_LIMIT, SHARE_PROJECT_LIMIT));
    }
    snapshot.projects.sort((a,b)=>order.get(a.id)-order.get(b.id));
    let capNote=null;
    while(snapshot.projects.length>1&&size()>SHARE_BYTES_LIMIT){
      snapshot.projects.pop();
      capNote=m('srvdevices.observation.byteCapProjects', SHARE_BYTES_LIMIT/1000, snapshot.projects.length);
    }
    if(capNote)add(capNote);
    const only=snapshot.projects[0];
    if(only&&size()>SHARE_BYTES_LIMIT){      // 프로젝트 하나가 상한을 넘으면 그 안의 오래된 목표부터 덜어 낸다
      only.runs.sort((a,b)=>(context.runActivity.get(b.id)||0)-(context.runActivity.get(a.id)||0));
      while(only.runs.length>1&&size()>SHARE_BYTES_LIMIT)only.runs.length=Math.max(1,Math.floor(only.runs.length*0.8));
      add(m('srvdevices.observation.byteCapGoals', SHARE_BYTES_LIMIT/1000, only.runs.length));
    }
    const note=notes.length?[...new Set(notes)].join(' · '):null,current=this.store.get('peers',peer.id);
    if(current&&dropped.grouped+dropped.unknown>0){      // 맞지 않는 옛 선택은 공유하지 않고 목록에서 지우며, 다시 고를 때까지 안내를 남긴다
      const saved=current.droppedShares||{grouped:0,unknown:0};
      current.sharedProjects=this.explicitShare(current).kept;
      current.droppedShares={grouped:saved.grouped+dropped.grouped,unknown:saved.unknown+dropped.unknown};
      this.store.put('peers',current);
    }
    if(current&&(current.shareLimit||null)!==note){
      if(note){current.shareLimit=note;current.shareLimitMsg=joined([...new Set(notes)].map(text=>context.noteMsgs.get(text)));}
      else {delete current.shareLimit;delete current.shareLimitMsg;}
      this.store.put('peers',current);
    }
    return snapshot;
  }
  // 합류로 만든 연결을 전부 공유로 바꾼다(이전 버전이 합류 시점의 프로젝트 목록으로 고정해 둔 레코드를 시작 때 옮긴다).
  setShareAll(key, value) {
    const peer=this.store.get('peers',key);
    if(!peer?.enabled||peer.shareAll===value)return false;
    const before=this.sharePolicy(peer);
    return this.store.transaction(()=>{
      peer.shareAll=value;
      if(value){peer.sharedProjects=[];delete peer.droppedShares;}
      this.store.put('peers',peer);this.sharePolicyChanged(key,before,this.sharePolicy(peer));return true;
    });
  }
  sharePolicy(peer) {
    return {enabled:peer?.enabled===true,shareAll:peer?.shareAll===true,
      sharedProjects:Array.isArray(peer?.sharedProjects)?[...peer.sharedProjects]:[]};
  }
  sharePolicyChanged(key,before,after) {
    const result=this.onSharePolicyChange?.(key,before,after);
    if(result&&typeof result.then==='function'){
      Promise.resolve(result).catch(()=>{});check(false,m('srvdevices.observation.syncPolicy'));
    }
  }
  // 이전 버전이 만든 연결 중 첫 교환을 이미 마쳐 장기 자격을 받은 것(peer.key가 합류 때의 일회 키가 아닌 것)에 paired를 표시한다.
  markPaired(key, oneTimeKey) {
    const peer=this.store.get('peers',key);
    if(!peer?.enabled||peer.paired===true||typeof peer.key!=='string'||peer.key.length<32||peer.key===oneTimeKey)return false;
    peer.paired=true;
    this.store.put('peers',peer);
    return true;
  }
  share(ids) {
    check(Array.isArray(ids)&&ids.length<=100&&ids.every(key=>this.localProjects().some(p=>p.id===key)), m('srvdevices.observation.pickProjects'));
    return [...new Set(ids)];
  }
  // ---- 관측 listener 설정의 영속(재시작 뒤 복원). 설정 파일은 소유자 전용 0600이며 인증서 키도 0600이어야 한다. ----
  validateListener(input) {
    check(input&&typeof input.enabled==='boolean'&&Object.keys(input).every(k=>['enabled','certPath','keyPath','host','port'].includes(k)),m('srvdevices.observation.checkSettings'));
    if(!input.enabled)return {...input,enabled:false};
    check(
      typeof input.certPath==='string'&&path.isAbsolute(input.certPath)&&typeof input.keyPath==='string'&&path.isAbsolute(input.keyPath),
      m('srvdevices.observation.certPaths')
    );
    check(
      input.host==='0.0.0.0'||(typeof input.host==='string'&&input.host!=='localhost'&&lanAddress(input.host)),
      m('srvdevices.observation.pickAddress')
    );
    check(Number.isInteger(input.port)&&input.port>=0&&input.port<=65535,m('srvdevices.observation.checkPort'));
    return {enabled:true,certPath:input.certPath,keyPath:input.keyPath,host:input.host,port:input.port};
  }
  listenerOptions(config) {
    const {enabled,...options}=config;
    return options;
  }
  async checkListenerKey(config) {await checkPrivateFile(config.keyPath,{maxBytes:1048576});}
  async restoreListener() {
    if(!this.listenerFile)return this.status().listener;
    try {
      let saved=null;
      try{
        saved=JSON.parse((await readPrivateFile(this.listenerFile)).text);
      }catch(error){
        if(error.code!=='ENOENT')throw error;
      }
      if(saved){this.listenerConfig=this.validateListener(saved);}
      if(this.listenerConfig.enabled){
        await this.checkListenerKey(this.listenerConfig);
        await this.listen(this.listenerOptions(this.listenerConfig));
      }
      this.listenerError=null;
    } catch {
      setMsg(this,'listenerError',m('srvdevices.observation.restoreFailed'));
    }
    return this.status().listener;
  }
  // 켜거나 끈다. 새 설정을 적용하지 못하면 저장된 이전 설정과 이전 연결을 되살린다.
  // 서버를 다시 켜지 않고 저장된 인증서·키 경로만 바꾼다(새 인증서를 임시 이름으로 켠 뒤 정식 이름으로 확정할 때).
  async adoptListenerPaths({ certPath, keyPath }) {
    check(!this.configuring && !this.closed, m('srvdevices.observation.configBusy'), 409);
    check(this.listenerConfig.enabled === true, m('srvdevices.observation.listenerOff'), 409);
    this.configuring = true;
    try {
      const next = { ...this.listenerConfig, certPath, keyPath };
      if (this.listenerFile) {
        await mkdir(path.dirname(this.listenerFile), { recursive: true, mode: 0o700 });
        await writePrivateFile(this.listenerFile, next, { indent: 2 });
      }
      this.listenerConfig = next;
    } finally {
      this.configuring = false;
    }
  }
  async configureListener(input) {
    check(!this.configuring&&!this.closed,m('srvdevices.observation.configBusy'),409);
    this.configuring=true;
    try {
      const next=this.validateListener(input?.enabled===false?{...this.listenerConfig,...input}:input),previous=this.listenerConfig;
      if(next.enabled)await this.checkListenerKey(next);
      const wasActive=Boolean(this.listener);
      if(wasActive)await this.stopListener();
      try {
        if(next.enabled)await this.listen(this.listenerOptions(next));
        if(this.listenerFile) {
          await mkdir(path.dirname(this.listenerFile),{recursive:true,mode:0o700});
          await writePrivateFile(this.listenerFile,next,{indent:2});
        }
        this.listenerConfig=next;
        this.listenerError=null;
      } catch {
        if(this.listener)await this.stopListener();
        if(wasActive&&previous.enabled){
          try{
            await this.listen(this.listenerOptions(previous));
          }catch{
            setMsg(this,'listenerError',m('srvdevices.observation.reopenFailed'));
          }
        }
        throw new Error('상태 연결 설정을 적용하지 못했습니다. 저장된 이전 설정은 유지합니다.');
      }
      return this.status().listener;
    } finally {
      this.configuring=false;
    }
  }
  rename(name) {
    this.node.name=text(name,m('srvdevices.label.deviceName'),100);
    this.store.put('meta',this.node);
    this.store.event('node.renamed',{},this.now());
    return this.status().node;
  }
  grant(input) {
    check(uuid(input.nodeId)&&input.nodeId!==this.node.nodeId,m('srvdevices.observation.otherNodeId'));
    const previous=this.store.get('peers',input.nodeId),key=secret();
    check(previous?.enabled||this.store.all('peers').filter(p=>p.enabled).length<20,m('srvdevices.observation.peerLimit'));
    const peer={
      ...previous,
      id:input.nodeId,
      generation:id(),
      name:text(input.name,m('srvdevices.label.peerName'),100),
      enabled:true,
      // 같은 기기를 다시 승인하면 이전 연결의 수신·끊김 기록을 이어받지 않는다(첫 교환 전에 거짓 끊김이 뜨지 않게).
      receivedAt:undefined,
      snapshot:undefined,
      lastError:null,
      staleAt:undefined,
      oldEpochs:[],
      transport:previous?.transport||'inbound-tls',
      keyHash:null,
      pairingHash:hash(key),
      pairingExpiresAt:this.now()+(Number.isFinite(input.ttlMs)&&input.ttlMs>=60000&&input.ttlMs<=3600000?input.ttlMs:5*60000),
      pairingRetried:false,
      droppedShares:undefined,
      shareAll:false,
      sharedProjects:this.share(input.sharedProjects||[])
    };
    this.store.transaction(()=>{
      this.store.put('peers',peer);this.sharePolicyChanged(peer.id,this.sharePolicy(previous),this.sharePolicy(peer));
      this.store.event('node.sharing',{peerId:peer.id},this.now());
    });
    return {peerId:peer.id,key,expiresAt:peer.pairingExpiresAt,nodeId:this.node.nodeId,permission:'observe',oneTime:true};
  }
  connect(input) {
    check(uuid(input.nodeId)&&input.nodeId!==this.node.nodeId,m('srvdevices.observation.peerNodeId'));
    check(URL.canParse(input.url),m('srvdevices.observation.lanUrl'));
    const url=new URL(input.url);
    check(url.protocol==='https:'&&!url.username&&!url.password&&!url.search&&!url.hash&&url.pathname==='/', m('srvdevices.observation.urlShape'));
    check(lanAddress(url.hostname),m('srvdevices.observation.privateOnly'));
    const pin=fingerprint(input.fingerprint);
    check(/^[a-f0-9]{64}$/.test(pin),m('srvdevices.observation.checkFingerprint'));
    const key=text(input.key,m('srvdevices.label.readKey'),200);
    check(key.length>=32,m('srvdevices.observation.keyShort'));
    const previous=this.store.get('peers',
      input.nodeId),reuse=input.reuseLongTerm===true&&previous?.paired===true&&typeof previous.key==='string'&&previous.key.length>=32;
    // "다시 연결"은 이미 장기 자격으로 바뀐 연결이면 소비된 일회 키로 장기 자격을 덮어쓰지 않고 그대로 다시 시도한다.
    // 새 자격이면 이전 연결의 수신 기록을 이어받지 않는다
    const shareAll=input.shareAll===true,fresh=reuse?{}:{receivedAt:undefined,snapshot:undefined};
    const peer={...previous,...fresh,id:input.nodeId,generation:id(),name:text(input.name,m('srvdevices.label.peerName'),100),url:url.origin,fingerprint:pin};
    Object.assign(peer,{key:reuse?previous.key:key,paired:reuse,enabled:true,transport:'direct-tls',lastError:null,oldEpochs:[],staleAt:undefined});
    Object.assign(peer,{shareAll,sharedProjects:shareAll?[]:this.share(input.sharedProjects||[]),droppedShares:undefined});
    check(previous?.enabled||this.store.all('peers').filter(p=>p.enabled).length<20,m('srvdevices.observation.peerLimit'));
    this.store.transaction(()=>{
      this.store.put('peers',peer);this.sharePolicyChanged(peer.id,this.sharePolicy(previous),this.sharePolicy(peer));
      this.store.event('node.sharing',{peerId:peer.id},this.now());
    });
    return {peerId:peer.id};
  }
  revoke(key) {
    const p=this.store.get('peers',key);
    check(p,m('srvdevices.observation.noPeer'),404);
    const before=this.sharePolicy(p);
    this.store.transaction(()=>{
      p.enabled=false;p.key=null;p.keyHash=null;p.pairingHash=null;p.snapshot=null;
      this.store.put('peers',p);this.sharePolicyChanged(key,before,this.sharePolicy(p));
      this.store.event('peer.revoked',{peerId:key},this.now());
    });
  }
  receive(key, snapshot, expectedGeneration) {
    const peer=this.store.get('peers',key);
    check(peer?.enabled,m('srvdevices.observation.revoked'),401);
    check(!expectedGeneration||peer.generation===expectedGeneration,m('srvdevices.observation.staleGeneration'),409);
    const clean=sanitizeSnapshot(snapshot,key),previous=peer.snapshot?.node;
    peer.oldEpochs ||= [];
    if(previous&&clean.node.epoch!==previous.epoch) {
      check(!peer.oldEpochs.includes(clean.node.epoch),m('srvdevices.observation.staleEpoch'),409);
      peer.oldEpochs.push(previous.epoch);
      peer.oldEpochs=peer.oldEpochs.slice(-32);
    }
    const changed=!previous||clean.node.epoch!==previous.epoch||clean.node.seq>previous.seq;
    if(changed)peer.snapshot=clean;
    const recovered=peer.staleAt;
    peer.receivedAt=this.now();
    peer.lastError=null;
    delete peer.staleAt;
    this.store.put('peers',peer);
    this.store.event('peer.received',{peerId:key,changed},this.now());
    // 끊김 뒤 처음 받은 순간 한 번만
    if(recovered)this.store.event('peer.recovered',{peerId:key,staleAt:recovered},this.now());
    return changed;
  }
  // 한 번 받은 적 있는 상대의 수신이 STALE_MS 넘게 없으면 peer.stale을 한 번만 남긴다(다시 받으면 receive가 peer.recovered를 남긴다).
  markStale() {
    for(const peer of this.store.all('peers')){
      if(!peer.enabled||!peer.receivedAt||peer.staleAt||this.now()-peer.receivedAt<=STALE_MS)continue;
      peer.staleAt=this.now();
      this.store.put('peers',peer);
      this.store.event('peer.stale',{peerId:peer.id,lastReceivedAt:peer.receivedAt},this.now());
    }
  }
  async tick() {
    if(this.closed)return;
    this.markStale();
    const jobs=this.store.all('peers').filter(p=>p.enabled&&p.transport==='direct-tls'&&!this.inflight.has(p.id)).map(async peer=>{
      this.inflight.add(peer.id);
      try {
        const response=await this.exchange(peer,this.snapshotFor(peer));
        if(!this.closed){
          this.receive(peer.id,response.snapshot||response,peer.generation);
          if(response.credential) {
            check(typeof response.credential==='string'&&response.credential.length>=32&&response.credential.length<=200, m('srvdevices.observation.badCredential'));
            const current=this.store.get('peers',peer.id);
            current.key=response.credential;
            current.paired=true;
            this.store.put('peers',current);
          }
        }
      }
      catch(error){
        const current=this.store.get('peers',peer.id);
        if(current?.enabled&&current.generation===peer.generation&&!this.closed) {
          current.lastError=compact(error.message,300);
          if(error.msg)current.lastErrorMsg=error.msg;
          else delete current.lastErrorMsg;
          this.store.put('peers',current);
          this.store.event('peer.disconnected',{peerId:peer.id,reason:current.lastError},this.now());
        }
      }
      finally{
        this.inflight.delete(peer.id);
      }
    });
    for(const job of jobs)this.jobs.add(job);
    try{
      await Promise.all(jobs);
    }finally{
      for(const job of jobs)this.jobs.delete(job);
    }
  }
  async listen({certPath,keyPath,host='127.0.0.1',port=defaultPort('observation')}) {
    check(!this.listener,m('srvdevices.observation.listening'),409);
    check(host==='0.0.0.0'||(typeof host==='string'&&host!=='localhost'&&lanAddress(host)),m('srvdevices.observation.binding'));
    check(typeof certPath==='string'&&typeof keyPath==='string'&&path.isAbsolute(certPath)&&path.isAbsolute(keyPath),m('srvdevices.observation.tlsAbsolute'));
    integer(port,defaultPort('observation'),0,65535);
    const cert=await readFile(certPath),key=await readFile(keyPath);
    const certificate=new X509Certificate(cert);
    const tlsServer=await privateTlsServer({cert, key, host, port, maxBodyBytes:512000, fallbackStatus:400, fallbackMessage:'관측 스냅샷 처리 실패',
    handler:async({req,readJson})=>{
      check(!this.closed,m('srvdevices.observation.closing'),503);
      check(req.url==='/v1/exchange'&&req.method==='POST',m('srvdevices.observation.readOnlyPath'),404);
      check(req.headers['content-type']?.split(';')[0]==='application/json',m('srvdevices.observation.jsonOnly'),415);
      const keyValue=req.headers.authorization?.match(/^Bearer (.+)$/)?.[1];
      check(keyValue,m('srvdevices.observation.needAuth'),401);
      const keyDigest=hash(keyValue);
      const peer=this.store.all('peers').find(p=>p.enabled&&(p.keyHash===keyDigest||(p.pairingHash===keyDigest&&p.pairingExpiresAt>this.now())));
      check(peer,m('srvdevices.observation.invalidKey'),401);
      check(!peer.lastAttemptAt||this.now()-peer.lastAttemptAt>=500,m('srvdevices.observation.rate'),429);
      peer.lastAttemptAt=this.now();
      this.store.put('peers',peer);
      const snapshot=await readJson();
      let credential;
      this.store.transaction(()=>{
        const current=this.store.get('peers',peer.id);
        check(current.enabled&&(current.keyHash===keyDigest||(current.pairingHash===keyDigest&&current.pairingExpiresAt>this.now())),m('srvdevices.observation.usedPairing'),401);
        this.receive(peer.id,snapshot);
        const saved=this.store.get('peers',peer.id);
        // 장기 키로 처음 교환하면 일회 키를 닫는다
        if(current.keyHash===keyDigest){
          if(saved.pairingHash){
            saved.pairingHash=null;
            this.store.put('peers',saved);
          }
        }
        else if(current.pairingHash===keyDigest){
          // 일회 키는 처음 쓸 때 장기 자격으로 바뀐다. 응답이 유실되면 같은 일회 키로 한 번 더 받을 수 있다(그때 장기 자격을 새로 발급한다).
          if(current.keyHash){
            check(!current.pairingRetried,m('srvdevices.observation.usedPairing'),401);
            saved.pairingRetried=true;
          }
          credential=secret();
          saved.keyHash=hash(credential);
          this.store.put('peers',saved);
        }
      });
      return {snapshot:this.snapshotFor(peer),...(credential?{credential}:{})};
    }});
    const listener=tlsServer.server;
    this.listener=listener;
    this.tlsServer=tlsServer;
    const addresses=host!=='0.0.0.0'
      ?[host]
      :[
        ...new Set(Object.values(os.networkInterfaces()).flat().filter(
          entry=>entry?.family==='IPv4'&&!entry.internal&&lanAddress(entry.address)
        ).map(entry=>entry.address))
      ];
    this.listenerInfo={
      enabled:true,
      host,
      port:listener.address().port,
      addresses:addresses.map(ip=>`https://${ip}:${listener.address().port}`),
      fingerprint:fingerprint(certificate.fingerprint256),
      nodeId:this.node.nodeId,
      permission:'observe'
    };
    this.store.event('peer.listener',{},this.now());
    return this.listenerInfo;
  }
  async stopListener() {
    if(this.stoppingListener)return this.stoppingListener;
    if(!this.listener)return;
    const listener=this.listener;
    this.stoppingListener=(async()=>{
      await this.tlsServer.close();
      this.listener=null;
      this.listenerInfo=null;
      this.tlsServer=null;
      this.store.event('peer.listener.stopped',{},this.now());
    })();
    try{
      await this.stoppingListener;
    }finally{
      this.stoppingListener=null;
    }
  }
  async close() {
    this.closed=true;
    await this.stopListener();
    await Promise.allSettled([...this.jobs]);
  }
}
