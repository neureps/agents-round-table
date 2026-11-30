// 직접 확인(mailbox) 연결의 초대·등록·helper 자격·읽기·회신 메서드.
// 이 객체의 메서드는 Engine.prototype에 그대로 붙는다(this는 Engine). engine.js에서 옮기기만 했고 로직은 바꾸지 않았다.
import { id, secret, hash, check, text, directory, uuid } from '../core/util.js';
import { composeHandoffDelivery, validateHandoff } from '../goals/lifecycle/handoff.js';
import { active } from '../goals/states.js';
import { m, setMsg } from '../../public/i18n/index.js';
import { withReplyLanguage } from '../core/reply-language.js';

export const mailbox = {
  cancelUnexposedMailbox(run) {
    for(const d of this.store.where('deliveries','runId',run.id)) {
      const s=this.store.get('sessions',d.sessionId);
      if(d.status!=='running'||d.mailboxExposure||s?.transport!=='mailbox'||s.instance!==d.instance) continue;
      d.status='not_sent';setMsg(d,'reason',m('srvagents.mailbox.notShown'));d.finishedAt=this.now();
      s.state='idle';this.store.put('deliveries',d);this.store.put('sessions',s);
      run.messages=Math.max(0,(run.messages||0)-1);
      if(!['review','decision','resource_plan'].includes(d.kind)) run.iteration=Math.max(0,(run.iteration||0)-1);
      this.store.event('delivery.finished',{deliveryId:d.id,runId:run.id,status:'not_sent'},this.now());
    }
  },
  invite(input) {
    const session = this.session(input.sessionId);
    check(session.transport === 'mailbox', m('srvagents.mailbox.only'));
    const code = secret();
    const invite = { id: hash(code), sessionId: session.id, instance: session.instance, expiresAt: this.now() + 5 * 60000, used: false };
    this.store.put('invites', invite);
    return {
      code,
      expiresAt: invite.expiresAt,
      sessionId: session.id,
      cwd: session.cwd,
      instance: session.instance,
      provider: session.provider,
      interface: session.interface
    };
  },
  async mailboxSession(input) {
    check(['cli', 'app'].includes(input.interface || 'cli'), m('srvagents.mailbox.interface'));
    const session = await this.createSession({ ...input, name: input.name || `${input.provider} · 기존 채팅 수동 연결`, interface: 'cli' });
    session.transport = 'mailbox';
    session.interface = input.interface || 'cli';
    if (session.interface === 'app') Object.assign(session, { model: null, effort: null });      // 앱 연결은 앱이 모델을 정한다(WO-10)
    delete session.restartRecovered;session.state = 'disconnected';
    session.capability = { receive: 'pull', observe: 'unknown', remote: 'unverified' };
    this.store.put('sessions', session);
    return { session, ...this.invite({ sessionId: session.id }) };
  },
  async register({ code, nativeId, cwd, provider }) {
    check(uuid(nativeId), m('srvagents.mailbox.uuid'));
    const canonical = await directory(cwd);
    return this.store.transaction(() => {
      const invite = this.store.get('invites', hash(String(code)));
      check(invite && !invite.used && invite.expiresAt > this.now(), m('srvagents.mailbox.codeExpired'), 401);
      const session = this.session(invite.sessionId);
      check(session.cwd === canonical, m('srvagents.mailbox.folderMismatch'));
      check(session.instance === invite.instance, m('srvagents.mailbox.oldGeneration'), 401);
      check(provider === undefined || provider === session.provider, m('srvagents.mailbox.providerMismatch'));
      const unfinished = this.store.where('deliveries', 'sessionId', session.id).some(d => ['running', 'claimed', 'uncertain'].includes(d.status));
      check(!unfinished, m('srvagents.mailbox.checkDelivery'), 409);
      check(
        !this.store.all('sessions').some(s => s.id !== session.id && s.provider === session.provider && s.nativeId === nativeId),
        m('srvagents.mailbox.uuidTaken'),
        409
      );
      const token = secret();
      session.nativeId = nativeId;
      session.identitySource = 'self_report';
      session.instance = id();
      session.state = 'idle';
      session.credentialHash = hash(token);
      invite.used = true;
      this.store.put('invites', invite);
      this.store.put('sessions', session);
      this.store.event('session.registered', { sessionId: session.id }, this.now());
      return { sessionId: session.id, token, identitySource: 'self_report', receive: 'pull' };
    });
  },
  helper(token) {
    const credential = hash(String(token));
    const s = this.store.all('sessions').find(s => s.credentialHash === credential && s.transport === 'mailbox');
    check(s, m('srvagents.mailbox.credentialExpired'), 401);
    return s;
  },
  mailboxRead(token) {
    const s = this.helper(token);
    let attempted=null;
    try {return this.store.transaction(()=>this.store.where('deliveries', 'sessionId', s.id).filter(d => d.instance === s.instance && d.status === 'running').map(d=>{
      attempted=d;
      const run=this.run(d.runId);check(active.has(run.status)&&run.version===d.version&&this.runSessionIds(run).includes(s.id),m('srvagents.mailbox.notCurrent'),409);
      if(['work','nudge','review','decision','resource_plan'].includes(d.kind)) {
        if(d.mailboxExposure) {
          check(hash(d.sentBody)===d.mailboxExposure.sentHash,m('srvagents.mailbox.bodyChanged'),409);
          if(d.handoffManifest) validateHandoff(this,run,s,{...d,body:d.sentBody},d.handoffManifest);
        }
        else {
          composeHandoffDelivery(this,run,s,d,{force:true});
          if(d.handoffManifest) d.handoffManifest.status='exposed';
          d.mailboxExposure={sentHash:hash(d.sentBody),at:this.now()};
          this.store.put('deliveries',d);
          if(run.handoffIssue) {delete run.handoffIssue;this.store.put('runs',run);}
        }
      }
      const {handoffManifest,memoryBaseBody,mailboxExposure,...shown}=d;return {...shown,body:withReplyLanguage(this.store,{...d,body:d.sentBody??d.body}).body};      // 보인 본문의 해시 확인(sentBody)은 그대로다
    }));} catch(error) {
      if(attempted&&!attempted.mailboxExposure&&error.handoffCode) {
        const run=this.store.get('runs',attempted.runId),code=error.handoffCode;
        if(run) {run.handoffIssue={code,...(error.sourceBasisDigest?{sourceBasisDigest:error.sourceBasisDigest}:{})};this.store.put('runs',run);}
        this.finish(attempted.id,{status:'not_sent',reason:error.message,...(error.msg?{reasonMsg:error.msg}:{})});
      }
      throw error;
    }
  },
  async mailboxReply(token, key, body) {
    const s = this.helper(token), d = this.store.get('deliveries', key);
    check(d?.sessionId === s.id && d.instance === s.instance && d.status === 'running', m('srvagents.mailbox.notYours'), 409);
    const result = text(body, '회신', 48000);
    this.finish(key, { status: 'succeeded', result });
    await this.evaluate(key);
    return { saved: true };
  },
};
