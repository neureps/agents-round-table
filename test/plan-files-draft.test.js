import test from 'node:test';
import assert from 'node:assert/strict';

test('saving a normalized file list clears only its draft and preserves other candidates', async t => {
  const oldDocument=globalThis.document, oldCss=globalThis.CSS, listeners={};
  globalThis.document={addEventListener:(name,fn)=>{listeners[name]=fn;}};globalThis.CSS={escape:value=>value};
  t.after(()=>{if(oldDocument===undefined)delete globalThis.document;else globalThis.document=oldDocument;
    if(oldCss===undefined)delete globalThis.CSS;else globalThis.CSS=oldCss;});
  const {planFilesSaved,restorePlanDrafts}=await import('../public/views/decision-card.js');
  const fields=[0,1].map(i=>({dataset:{planFiles:String(i)},value:i?'other.py':'hello.py\nhello.py',defaultValue:i?'':'hello.py',
    matches:()=>true}));
  const checkbox={checked:true,matches:()=>true}, card={dataset:{decisionCard:'fixture',planDigest:'old'},querySelector:selector=>selector.includes('"0"')?fields[0]:selector==='[data-plan-delegate]'?checkbox:null,
    querySelectorAll:()=>fields};for(const field of fields)field.closest=()=>card;
  checkbox.closest=()=>card;listeners.change({target:checkbox});
  listeners.input({target:fields[0]});listeners.input({target:fields[1]});
  planFilesSaved(card,'0',['hello.py'],'new');
  assert.equal(fields[0].value,fields[0].defaultValue);assert.equal(fields[0].value,'hello.py');
  card.dataset.planDigest='new';fields[1].value='';
  restorePlanDrafts({querySelectorAll:()=>[card]});assert.equal(fields[1].value,'other.py');assert.equal(checkbox.checked,false);
});

test('plan candidate edit drafts preserve title, desc, verify, minutes, and checkboxes until saved', async t => {
  const oldDocument=globalThis.document, oldCss=globalThis.CSS, listeners={};
  globalThis.document={addEventListener:(name,fn)=>{listeners[name]=fn;}};globalThis.CSS={escape:value=>value};
  t.after(()=>{if(oldDocument===undefined)delete globalThis.document;else globalThis.document=oldDocument;
    if(oldCss===undefined)delete globalThis.CSS;else globalThis.CSS=oldCss;});
  const {planCandidateSaved,restorePlanDrafts}=await import('../public/views/decision-card.js?v=2');
  const title={dataset:{planTitle:'0'},value:'새 제목',matches:()=>false};
  const desc={dataset:{planDesc:'0'},value:'새 설명',matches:()=>false};
  const verify={dataset:{planVerify:'0'},value:'npm test',matches:()=>false};
  const minutes={dataset:{planMinutes:'0'},value:'45',matches:()=>false};
  const candDel={dataset:{planCandDelegate:'0'},checked:true,matches:()=>false};
  const skip={dataset:{planSkip:'0'},checked:true,matches:()=>false};
  const all=[title,desc,verify,minutes,candDel,skip];
  const card={dataset:{decisionCard:'c2',planDigest:'d1'},querySelector:()=>null,querySelectorAll:()=>all};
  for(const el of all) el.closest=()=>card;
  listeners.input({type:'input',target:title});
  listeners.input({type:'input',target:desc});
  listeners.input({type:'input',target:verify});
  listeners.input({type:'input',target:minutes});
  listeners.change({type:'change',target:candDel});
  listeners.change({type:'change',target:skip});
  title.value='';desc.value='';verify.value='';minutes.value='';candDel.checked=false;skip.checked=false;
  restorePlanDrafts({querySelectorAll:()=>[card]});
  assert.equal(title.value,'새 제목');assert.equal(desc.value,'새 설명');
  assert.equal(verify.value,'npm test');assert.equal(minutes.value,'45');
  assert.equal(candDel.checked,true);assert.equal(skip.checked,true);
  planCandidateSaved(card,'0','d2');
  card.dataset.planDigest='d2';
  title.value='';desc.value='';candDel.checked=false;
  restorePlanDrafts({querySelectorAll:()=>[card]});
  assert.equal(title.value,'');assert.equal(desc.value,'');assert.equal(candDel.checked,false);
});

test('plan drafts live in drafts.js: they survive a new card element (navigation), clear with the login scope, and stay under fifty cards', async t => {
  const oldDocument=globalThis.document, oldCss=globalThis.CSS, listeners={};
  globalThis.document={addEventListener:(name,fn)=>{listeners[name]=fn;}};globalThis.CSS={escape:value=>value};
  t.after(()=>{if(oldDocument===undefined)delete globalThis.document;else globalThis.document=oldDocument;
    if(oldCss===undefined)delete globalThis.CSS;else globalThis.CSS=oldCss;});
  const {restorePlanDrafts}=await import('../public/views/decision-card.js?v=3');
  const {drafts,PLAN_DRAFTS}=await import('../public/lib/drafts.js');
  const makeCard=(key,digest,value)=>{const field={dataset:{planTitle:'0'},value,matches:()=>false};
    const card={dataset:{decisionCard:key,planDigest:digest},querySelector:()=>null,querySelectorAll:()=>[field]};field.closest=()=>card;return {card,field};};
  const first=makeCard('nav','d1','쓰던 제목');
  listeners.input({type:'input',target:first.field});
  const second=makeCard('nav','d1','');      // 화면을 오간 뒤 새로 그린 카드
  restorePlanDrafts({querySelectorAll:()=>[second.card]});assert.equal(second.field.value,'쓰던 제목');
  const changed=makeCard('nav','d2','새 계획의 제목');restorePlanDrafts({querySelectorAll:()=>[changed.card]});
  assert.equal(changed.field.value,'새 계획의 제목','a different plan digest does not get the old draft');
  for(let i=0;i<60;i++){const c=makeCard(`many-${i}`,'d',`v${i}`);listeners.input({type:'input',target:c.field});}
  assert.ok(drafts.names(PLAN_DRAFTS).length<=50);
  drafts.clear();      // 로그인 범위가 바뀔 때
  const afterLogin=makeCard('nav','d1','');restorePlanDrafts({querySelectorAll:()=>[afterLogin.card]});assert.equal(afterLogin.field.value,'');
});
