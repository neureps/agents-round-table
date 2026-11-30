import test from 'node:test';
import assert from 'node:assert/strict';
import {
  chatEntrySnapshot,
  renderProjectChatHeader,
  renderProjectChatFeed,
  renderProjectChatComposer
} from '../public/views/render-project-chat.js';
import { esc } from '../public/shared/esc.js';
import { renderDecisionCard } from '../public/views/render-decisions.js';
import { mountProjectChat, unmountProjectChat } from '../public/views/project-chat.js';

// 글자 무게를 나누는 태그를 걷어 낸 보이는 글(명령 칸의 표시는 남긴다).
const plain = html => html.replace(/<\/?strong[^>]*>/g, '').replace(/<span class="chat-tool-(?:meta|fail)">((?:(?!<\/?span)[\s\S]|<span class="chat-terminal-command">[\s\S]*?<\/span>|<span class="chat-tool-fail">[\s\S]*?<\/span>)*)<\/span>/g, '$1').replace(/<span class="chat-tool-fail">([^<]*)<\/span>/g, '$1');
test('1. 통합 대화방 헤더/탭/피드/컴포저 순수 렌더링 및 XSS 이스케이프 검증', () => {
  const chatView = {
    queuedCount: 2,
    participants: {
      coordinator: { id: 's_coord', name: '총괄 <script>alert(1)</script>', provider: 'codex', busy: true },
      worker: { id: 's_worker', name: '실행자 & "테스터"', provider: 'claude', busy: false },
      reviewer: { id: 's_rev', name: '리뷰', provider: 'gemini', busy: false }
    }
  };

  // 헤더 렌더링 검증
  const headerHtml = renderProjectChatHeader(chatView, { activeTab: 'all', paused: false });
  assert.match(headerHtml, /<h3>실시간 대화<\/h3>/);
  assert.match(headerHtml, /data-chat-tab="all"/);
  assert.match(headerHtml, /data-chat-tab="coordinator"/);
  assert.match(headerHtml, /data-chat-queued-badge/);
  assert.match(headerHtml, /전달 대기 2건/);
  assert.equal(headerHtml.includes('<script>'), false, 'XSS 방어');
  assert.doesNotMatch(headerHtml, /alert\(1\)/, '내부 세션 이름은 표시하지 않는다');
  const providerHtml=renderProjectChatHeader({participants:{worker:{provider:'<script>alert(1)</script>'}}});
  assert.match(providerHtml,/&lt;script&gt;alert\(1\)&lt;\/script&gt;/);

  // 피드 렌더링 검증 (user, supervisor, text, tool hidden, final)
  const deliveries = [
    {
      id: 'd1',
      targetRole: 'coordinator',
      status: 'queued',
      entries: [
        { seq: 1, entry: { type: 'user', text: '진행 상황 <b>알려주세요</b>', targetRole: 'coordinator' } }
      ]
    },
    {
      id: 'd2',
      targetRole: 'worker',
      status: 'succeeded',
      entries: [
        { seq: 2, entry: { type: 'supervisor', summary: '작업 지시 전달', text: '비밀 토큰 및 지시문' } },
        { seq: 3, entry: { type: 'text', text: '작업을 수행했습니다.' } },
        { seq: 4, entry: { type: 'tool', tool: 'Bash', hidden: true } },
        { seq: 5, entry: { type: 'tool_result', hidden: true } },
        { seq: 6, entry: { type: 'final', text: '목표 달성 완료' } }
      ]
    }
  ];

  const feedHtml = renderProjectChatFeed(deliveries, { tab: 'all', participants: chatView.participants });
  assert.match(feedHtml, /chat-user/);
  assert.match(feedHtml, /나 → 총괄/);
  assert.match(feedHtml, /현재 턴 종료 후 자동 전달/);
  assert.equal(feedHtml.includes('<b>알려주세요</b>'), false, '유저 텍스트 XSS 이스케이프');
  assert.ok(feedHtml.includes('&lt;b&gt;알려주세요&lt;/b&gt;'));

  assert.match(feedHtml, /chat-supervisor/);
  assert.match(feedHtml, /원탁 지시/);
  assert.match(feedHtml, /작업 지시 전달/);
  assert.match(feedHtml, /비밀 토큰 및 지시문/);

  assert.match(feedHtml, /chat-agent/);
  assert.match(feedHtml, /작업을 수행했습니다\./);

  assert.match(feedHtml, /chat-tool/);
  assert.match(feedHtml, /\(이 기기에서 보기\)/);

  assert.match(feedHtml, /chat-tool-result/);
  assert.match(feedHtml, /\(출력 숨김\)/);

  assert.match(feedHtml, /chat-final/);
  assert.match(feedHtml, /목표 달성 완료/);

  const statuses = ['held','not_sent','failed','running','sending','abandoned','closed'].map((status,index) => ({
    id:`status-${index}`,status,confirmedAt:['abandoned','closed'].includes(status) ? 1 : null,
    entries:[{entry:{type:'user',text:status}}]
  }));
  const statusHtml=renderProjectChatFeed(statuses);
  for(const label of ['전달 보류','전송되지 않음','전달 실패','전달 중','확인하고 닫음'])assert.ok(statusHtml.includes(label));
  assert.equal((statusHtml.match(/data-chat-resend=/g) || []).length, 1, 'only the message that was not sent gets 다시 보내기');
  assert.match(statusHtml, /data-chat-resend="status-1"[^>]*>다시 보내기/);
  assert.doesNotMatch(renderProjectChatFeed([{status:'closed',entries:[{entry:{type:'user',text:'미확인'}}]}]),/확인하고 닫음/);

  // 컴포저 렌더링 검증
  const compHtml = renderProjectChatComposer(chatView, { targetRole: 'coordinator', sending: false });
  assert.match(compHtml, /<select data-chat-target/);
  assert.match(compHtml, /<textarea data-chat-input/);
  assert.match(compHtml, /data-chat-send/);
  assert.match(compHtml, /보내기/);
});

test('chat presents the worker as 실행 while retaining original messages and role binding', () => {
  const participants={worker:{id:'worker-session'}};
  const delivery={id:'d',targetRole:'worker',sessionId:'worker-session',status:'succeeded',entries:[
    {entry:{type:'user',targetRole:'worker',text:'원문 실행 Worker'}},
    {entry:{type:'text',text:'실행 원문'}}, {entry:{type:'tool',tool:'Bash'}}, {entry:{type:'final',text:'완료 원문'}}]};
  const html=renderProjectChatFeed([delivery],{participants});
  assert.match(html,/나 → 실행/);assert.match(html,/chat-role-worker">실행</);
  assert.match(plain(html),/실행 · 터미널 명령/);assert.match(html,/실행 완료/);
  assert.match(html,/원문 실행 Worker/);assert.match(html,/실행 원문/);
  assert.match(renderProjectChatComposer({participants}),/value="worker"[^>]*>실행에게 말하기/);
  assert.match(renderProjectChatHeader({participants}),/data-chat-tab="worker"[^>]*>실행/);
  assert.match(renderProjectChatFeed([{...delivery,targetRole:null}],{participants}),/chat-sender chat-role-agent">에이전트</);
});

test('2. intakeplan 표면 단순화 및 <details> 내부 목표별 세부 설정 컨트롤 렌더링 검증', () => {
  const planItem = {
    id: 'intakeplan:p1',
    kind: 'intakeplan',
    projectId: 'p1',
    planDigest: 'digest1234567890',
    delegateDecisions: true,
    options: [{ id: 'approve', label: '계획 승인' }],
    plan: {
      folder: '/Users/test/project',
      mode: 'auto',
      canDelegate: true,
      roles: { preset: 'pair', lead: { provider: 'claude', model: 'opus' }, worker: { provider: 'codex' } },
      fields: { outcome: '사양 전체 완료', scope_in: '기능 구현', constraints: '외부 라이브러리 추가 금지' },
      codebaseProfile: { summary: '테스트 코드베이스 요약', verifyCommands: ['npm test'] },
      candidates: [
        {
          index: 0,
          title: '첫 번째 단위 작업',
          description: '단위 작업 설명',
          autonomy: 'auto',
          verifyCommand: 'npm test',
          files: ['src/a.js'],
          minutes: 30,
          delegateDecision: true,
          skip: false,
          editRevision: 1
        },
        {
          index: 1,
          title: '두 번째 단위 작업',
          description: '건너뛸 작업 설명',
          autonomy: 'manual',
          skip: true,
          editRevision: 0
        }
      ]
    }
  };

  const html = renderDecisionCard(planItem, { embedded: true });

  // 1-Depth 표면 검증
  assert.match(html, /<h2>이번에 할 일 확인<\/h2>/);
  assert.match(html, /<p class="work-outcome">사양 전체 완료<\/p>/);
  assert.match(html, /<ol class="plan-candidates">/);
  assert.match(html, /첫 번째 단위 작업/);
  assert.match(html, /<span class="badge success">자동 진행<\/span>/);
  assert.match(html, /두 번째 단위 작업/);
  assert.match(html, /<span class="badge warning">제외됨<\/span>/);
  assert.match(html, /data-decision-option="approve"/);

  // 세부 설정 <details class="advanced-fold"> 내부 검증
  assert.match(html, /<details class="advanced-fold" data-adv="plan-expert-p1"><summary>세부 설정 · 목표별 조건·검증 명령·위임 조정<\/summary>/);
  assert.match(html, /data-plan-delegate/);

  // 후보별 편집 컨트롤
  assert.match(html, /data-plan-title="0"/);
  assert.match(html, /data-plan-desc="0"/);
  assert.match(html, /data-plan-verify="0"/);
  assert.match(html, /data-plan-files="0"/);
  assert.match(html, /data-plan-minutes="0"/);
  assert.match(html, /data-plan-cand-delegate="0"/);
  assert.match(html, /data-plan-skip="0"/);
  assert.match(html, /data-save-plan-candidate="0"/);
  assert.match(html, /data-save-plan-files="0"/);
  // 결함 9(D20): 저장 버튼에 이동용 data-project가 있으면 눌렀을 때 일반 이동 처리기도 받아 프로젝트 화면으로 이동했다. 저장 전용 이름을 쓴다.
  for (const [tag] of html.matchAll(/<button[^>]*data-save-plan-(?:files|candidate)=[^>]*>/g)) {
    assert.doesNotMatch(tag, /\sdata-project=/, tag);
    assert.match(tag, /data-plan-project="/, tag);
  }

  // 코드베이스 프로필 및 사양 정보
  assert.match(html, /코드베이스 분석 요약/);
  assert.match(html, /테스트 코드베이스 요약/);
  assert.match(html, /npm test/);
});

test('3. renderDecisionCard의 packetSummary (변경 요약 / 통과한 검증 / 미검증·결정 사항) 렌더링 검증', () => {
  const confirmItem = {
    id: 'confirm:p1:r1:c1',
    kind: 'confirm',
    title: '작업 결과 승인',
    detail: '모든 단위 테스트를 통과했습니다.',
    options: [{ id: 'approve', label: '승인' }],
    packetSummary: {
      changes: ['src/core.js 파일 수정', '새 라우트 추가'],
      verification: ['npm test 통과 (315 passed)'],
      unresolved: ['배포 환경 환경변수 설정 필요']
    }
  };

  const html = renderDecisionCard(confirmItem);

  assert.match(html, /<div class="packet-summary card">/);
  assert.match(html, /<strong>변경 요약<\/strong>/);
  assert.match(html, /src\/core\.js 파일 수정/);
  assert.match(html, /새 라우트 추가/);

  assert.match(html, /<strong>통과한 검증<\/strong>/);
  assert.match(html, /npm test 통과 \(315 passed\)/);

  assert.match(html, /<strong>미검증·결정 사항<\/strong>/);
  assert.match(html, /배포 환경 환경변수 설정 필요/);
});

test('4. mountProjectChat -> unmountProjectChat -> 같은 프로젝트 재마운트 시 [data-chat-input] 유지/복원 및 중복 바인딩 방지 검증', async t => {
  class MockElement {
    constructor(tag = 'div') {
      this.tagName = tag.toUpperCase();
      this.dataset = {};
      this.children = [];
      this.attributes = {};
      this._innerHTML = '';
      this.value = '';
      this.textContent = '';
      this.hidden = false;
      this.disabled = false;
      this.listeners = new Map();
    }
    addEventListener(type, fn) {
      const list = this.listeners.get(type) || [];
      list.push(fn);
      this.listeners.set(type, list);
    }
    get innerHTML() {
      return this._innerHTML;
    }
    set innerHTML(html) {
      this._innerHTML = html;
      this.children = [];
      if (!html) return;
      const tags = [...html.matchAll(/<([a-zA-Z0-9\-]+)([^>]*)>/g)];
      for (const match of tags) {
        const tag = match[1];
        const attrStr = match[2];
        const el = new MockElement(tag);
        const attrs = [...attrStr.matchAll(/([a-zA-Z0-9\-]+)(?:=["']([^"']*)["'])?/g)];
        for (const [_, name, val] of attrs) {
          el.attributes[name] = val !== undefined ? val : '';
          if (name.startsWith('data-')) {
            const key = name.slice(5).replace(/-([a-z])/g, (_, c) => c.toUpperCase());
            el.dataset[key] = val !== undefined ? val : '';
          }
        }
        this.children.push(el);
      }
    }
    querySelector(sel) {
      if (sel.startsWith('[')) {
        const match = sel.match(/\[([a-zA-Z0-9\-]+)(?:=["']?([^"']*)["']?)?\]/);
        if (match) {
          const [_, name, expected] = match;
          for (const child of this.children) {
            if (name in child.attributes) {
              if (expected === undefined || child.attributes[name] === expected) return child;
            }
            const nested = child.querySelector(sel);
            if (nested) return nested;
          }
        }
      }
      return null;
    }
    querySelectorAll() {
      return [];
    }
    matches(sel) { return sel === '[data-chat-input]' && 'data-chat-input' in this.attributes; }
    closest(sel) { return this.matches(sel) ? this : null; }
  }

  const origFetch = globalThis.fetch;
  t.after(() => {
    globalThis.fetch = origFetch;
  });

  globalThis.fetch = async () => ({
    ok: true,
    status: 200,
    headers: new Headers({ 'content-type': 'application/json' }),
    json: async () => ({
      project: { id: 'p1', name: '테스트 프로젝트' },
      participants: {
        coordinator: { id: 's1', name: '총괄', provider: 'codex', busy: false },
        worker: null,
        reviewer: null
      },
      activeRun: null,
      queuedCount: 0,
      deliveries: []
    })
  });

  const panel = new MockElement('section');

  // 1) 최초 마운트: 대화방 및 입력창 생성
  await mountProjectChat(panel, 'p1');
  assert.equal(panel.dataset.mountedProjectId, 'p1');
  assert.equal(panel.dataset.chatEventsBound, '1');
  assert.ok(panel.querySelector('[data-chat-composer-box]'), '컴포저 박스 생성');
  assert.ok(panel.querySelector('[data-chat-input]'), '입력창 생성');

  const clickListenersCount = panel.listeners.get('click')?.length || 0;
  assert.ok(clickListenersCount > 0, '이벤트 리스너 등록됨');

  const draft = panel.querySelector('[data-chat-input]');
  draft.value = '한글 초안';
  panel.listeners.get('input')[0]({target:draft});
  let prevented = false;
  await panel.listeners.get('keydown')[0]({target:draft,key:'Enter',isComposing:true,preventDefault(){prevented=true;}});
  assert.equal(prevented,false,'IME composition is never submitted');
  await panel.listeners.get('keydown')[0]({target:draft,key:'Enter',keyCode:229,preventDefault(){prevented=true;}});
  assert.equal(prevented,false,'legacy IME composition is never submitted');

  // 2) 언마운트: dataset.mountedProjectId 제거 및 내용 비움
  unmountProjectChat(panel);
  assert.equal(panel.dataset.mountedProjectId, undefined);
  assert.equal(panel.innerHTML, '');
  assert.equal(panel.hidden, true);
  assert.equal(panel.querySelector('[data-chat-input]'), null, '언마운트 시 입력창 없음');

  // 3) 같은 프로젝트 재마운트: 다시 정상 생성 및 컴포저 복원
  await mountProjectChat(panel, 'p1');
  assert.equal(panel.dataset.mountedProjectId, 'p1');
  assert.ok(panel.querySelector('[data-chat-composer-box]'), '재마운트 시 컴포저 박스 복원');
  assert.ok(panel.querySelector('[data-chat-input]'), '재마운트 시 입력창 복원');
  assert.equal(panel.querySelector('[data-chat-input]').value, '한글 초안');

  // 이벤트 중복 바인딩 방지 확인 (리스너 수가 늘어나지 않아야 함)
  const clickListenersCountAfter = panel.listeners.get('click')?.length || 0;
  assert.equal(clickListenersCountAfter, clickListenersCount, '이벤트 리스너 중복 바인딩 방지');
});

test('tool details pair only one explicit ID within a delivery and hide unmatched and public contents', () => {
  const row = (seq, entry) => ({seq,at:seq,entry});
  const d = {id:'one',entries:[row(1,{type:'tool',tool:'Bash',target:'echo secret',toolId:'x'}),row(2,{type:'text',text:'middle'}),row(3,{type:'tool_result',text:'result',toolId:'x',code:0}),row(4,{type:'tool_result',text:'orphan'})]};
  const html=renderProjectChatFeed([d,{id:'two',entries:[row(5,{type:'tool_result',text:'other',toolId:'x'})]}]);
  assert.match(plain(html),/터미널 명령 · <span class="chat-terminal-command">echo secret<\/span> · 성공 · 실행 상세 보기/);
  assert.match(html, /종료 코드 0/);
  assert.equal((html.match(/<details/g)||[]).length,3);
  assert.ok(html.indexOf('echo secret') < html.indexOf('result'));
  assert.ok(html.indexOf('middle') < html.indexOf('orphan'));
  const failure=renderProjectChatFeed([{id:'f',entries:[row(1,{type:'tool',tool:'Bash',toolId:'f'}),row(2,{type:'tool_result',toolId:'f',error:true})]}]);
  assert.match(plain(failure),/터미널 명령 · 실패 · 실행 상세 보기/);
  const pending=renderProjectChatFeed([{id:'f',entries:[row(1,{type:'tool',tool:'Bash'})]}]);
  assert.match(plain(pending),/터미널 명령 · 결과 미수신 · 실행 상세 보기/);
  const duplicate=renderProjectChatFeed([{id:'d',entries:[row(1,{type:'tool',toolId:'x'}),row(2,{type:'tool_result',toolId:'x'}),row(3,{type:'tool_result',toolId:'x'})]}]);
  assert.equal((duplicate.match(/<details/g)||[]).length,3);
  const publicHtml=renderProjectChatFeed([{id:'p',entries:[row(1,{type:'tool',hidden:true}),row(2,{type:'tool_result',hidden:true})]}]);
  assert.doesNotMatch(publicHtml,/Bash|echo secret|toolId/);
  const escaped=renderProjectChatFeed([{id:'safe',entries:[row(1,{type:'tool',tool:'Bash',target:'echo <img src=x>'})]}]);
  assert.match(escaped,/<span class="chat-terminal-command">echo &lt;img src=x&gt;<\/span>/);
  assert.doesNotMatch(escaped,/<img src=x>/);
});

test('chat filter shows role and provider without internal names and exposes the summary action', () => {
  const html=renderProjectChatHeader({participants:{worker:{name:'작업 <담당>',provider:'codex',availability:'disconnected'}}},{activeTab:'worker'});
  assert.match(html,/data-chat-tab="worker" aria-pressed="true"/);
  assert.match(html,/>실행 \(codex\)/);
  assert.doesNotMatch(html,/작업 &lt;담당&gt;|chat-tab-person/);
  assert.match(html,/>리뷰<\/button>/);
  assert.match(html,/aria-label="연결 끊김"/);
  assert.match(html,/data-chat-summary hidden>작업 요약으로/);
});

test('participant status labels distinguish disconnected, uncertain, working, and idle', () => {
  for (const [availability,label] of [['disconnected','연결 끊김'],['uncertain','결과 확인 필요'],['working','작업 중'],['idle','유휴']]) {
    const html=renderProjectChatHeader({participants:{reviewer:{name:'리뷰',provider:'codex',availability}}});
    assert.ok(html.includes(`aria-label="${label}"`));
    assert.ok(html.includes(`chat-status-dot ${availability}`));
  }
});


test('new count uses raw delivery and sequence even when a result joins an existing folded row', () => {
  const call={seq:10,at:100,entry:{type:'tool',toolId:'item'}};
  const result={seq:11,at:100,entry:{type:'tool_result',toolId:'item'}};
  const delivery={id:'d',targetRole:'worker',entries:[call]};
  const options={tab:'worker'};
  const initial=chatEntrySnapshot([delivery],options);
  assert.equal(initial.added,0);
  const after=chatEntrySnapshot([{...delivery,entries:[call,result,result]}],options,initial);
  assert.equal(after.added,1,'same-time result is counted once');
  assert.equal(chatEntrySnapshot([{...delivery,entries:[call,result]}],options,after).added,0,'repeated signal is not counted');
  const older={seq:9,at:100,entry:{type:'text',text:'older'}};
  assert.equal(chatEntrySnapshot([{...delivery,entries:[older,call,result]}],options,after).added,0,'older history is not new');
  assert.equal(chatEntrySnapshot([{...delivery,entries:[call,result]}],{tab:'reviewer'}).added,0,'tab starts with no unread count');
  assert.equal(chatEntrySnapshot([{...delivery,entries:[call,result]}],{tab:'reviewer'},chatEntrySnapshot([],{tab:'reviewer'})).added,0,'other tab is excluded');
});


test('review deliveries sharing a pair coordinator appear in reviewer tab', () => {
  const participants={coordinator:{id:'shared'},reviewer:{id:'shared'}};
  const delivery={id:'review',kind:'review',targetRole:'reviewer',sessionId:'shared',entries:[{seq:1,entry:{type:'text',text:'검토 결과'}}]};
  assert.match(renderProjectChatFeed([delivery],{tab:'reviewer',participants}),/리뷰/);
  assert.equal(chatEntrySnapshot([delivery],{tab:'reviewer',participants}).seen.size,1);
});


test('unknown historical roles never adopt current participant roles in filter, unread or display', () => {
  const participants={worker:{id:'shared'},coordinator:{id:'shared'}};
  const d={id:'x',kind:'verify',targetRole:null,sessionId:'shared',entries:[{seq:1,entry:{type:'text',text:'원문'}},
    {seq:2,entry:{type:'user',targetRole:'worker',text:'사용자 원문'}}]};
  const html=renderProjectChatFeed([d],{participants});
  assert.match(html,/chat-role-agent">에이전트/);assert.match(html,/나 → 에이전트/);
  assert.doesNotMatch(renderProjectChatFeed([d],{tab:'worker',participants}),/사용자 원문/);
  assert.equal(chatEntrySnapshot([d],{tab:'worker',participants}).seen.size,0);
  assert.equal(chatEntrySnapshot([d],{tab:'all',participants}).seen.size,2);
});

test('structured decision cards keep raw JSON and final duplicate removal requires exact same delivery text',()=>{
 const row=(seq,entry)=>({seq,at:seq,entry}),card={conclusion:'결론',reason:'검토 근거',nextAction:'다음 행동'};
 const decision={id:'decision',targetRole:'coordinator',status:'succeeded',decisionSummary:'결론',decisionCard:card,entries:[row(1,{type:'text',text:'{"decision":',decisionJson:true,rawIncomplete:true}),row(2,{type:'final',text:'결론'})]};
 const html=renderProjectChatFeed([decision]);assert.match(html,/결론:<\/strong> 결론/);assert.match(html,/근거:<\/strong> 검토 근거/);assert.match(html,/다음 행동:<\/strong> 다음 행동/);assert.match(html,/원문 보기 \(일부\)/);assert.match(html,/\{&quot;decision&quot;:/);
 const same={id:'same',entries:[row(1,{type:'text',text:'one line'}),row(2,{type:'final',text:'one line',exactText:true})]};assert.equal((renderProjectChatFeed([same]).match(/one line/g)||[]).length,1);
 const unknown={...same,entries:[row(1,{type:'text',text:'one line'}),row(2,{type:'final',text:'one line'})]};assert.equal((renderProjectChatFeed([unknown]).match(/one line/g)||[]).length,2);
 const different={id:'other',entries:[row(1,{type:'final',text:'one line',exactText:true})]};assert.equal((renderProjectChatFeed([same,different]).match(/one line/g)||[]).length,2);
});
test('tool outcomes use one-to-one IDs and never invent success for missing evidence',()=>{
 const row=(seq,entry)=>({seq,at:seq,entry}),tools=[{id:'one',targetRole:'worker',entries:[row(1,{type:'tool',tool:'Read',target:'a.txt',toolId:'a'}),row(2,{type:'tool_result',toolId:'a'})]},
 {id:'two',targetRole:'reviewer',entries:[row(1,{type:'tool',tool:'Bash',target:'false',toolId:'b'}),row(2,{type:'tool_result',toolId:'b',code:1})]}];
 const html=renderProjectChatFeed(tools);assert.match(plain(html),/실행 · Read · a.txt · 결과 수신 · 성공 여부 미확인/);assert.match(plain(html),/리뷰 · 터미널 명령 · <span class="chat-terminal-command">false<\/span> · 실패/);
 const duplicates=renderProjectChatFeed([{id:'d',entries:[row(1,{type:'tool',tool:'Read',target:'one',toolId:'x'}),row(2,{type:'tool',tool:'Read',target:'two',toolId:'x'}),row(3,{type:'tool_result',toolId:'x',code:0})]}]);
 assert.equal((duplicates.match(/결과 미수신/g)||[]).length,2);assert.equal((duplicates.match(/<details/g)||[]).length,3);
});

test('a failed paired tool keeps an independent row at the result timestamp',()=>{
 const row=(seq,entry)=>({seq,at:seq,entry}),d={id:'f',targetRole:'worker',entries:[row(1,{type:'tool',tool:'Bash',target:'false',toolId:'x'}),row(2,{type:'text',text:'later commentary'}),row(3,{type:'tool_result',toolId:'x',code:1,text:'failed output'})]};
 const html=renderProjectChatFeed([d]);assert.ok(html.indexOf('later commentary')<html.indexOf('failed output'));assert.match(plain(html),/실행 · 실패 · 종료 코드 1/);assert.match(html,/data-chat-row="\[&quot;f&quot;,3\]"/);
});
test('an exact one-line final preserves the completion row and a structured card',()=>{
 const row=(seq,entry)=>({seq,at:seq,entry}),d={id:'x',kind:'work',targetRole:'worker',status:'succeeded',decisionCard:{conclusion:'완료',reason:'근거'},entries:[row(1,{type:'text',text:'one line'}),row(2,{type:'final',text:'one line',exactText:true})]};
 const html=renderProjectChatFeed([d]);assert.match(html,/chat-final/);assert.match(html,/결론:<\/strong> 완료/);assert.equal((html.match(/one line/g)||[]).length,1);
});
