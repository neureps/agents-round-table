import test from 'node:test';
import assert from 'node:assert/strict';

test('an open project refreshes join applicability and does not hide on a failed grant read',async()=>{
  const card={hidden:false,innerHTML:'',dataset:{}},handlers=new Map();
  globalThis.document={querySelector:selector=>selector==='#relay-consent-card'?card:null,
    addEventListener:(name,fn)=>handlers.set(name,fn)};
  let now=10000,setup={applicability:'not_applicable'},grants=[],failList=false;
  const originalNow=Date.now;Date.now=()=>now;
  globalThis.fetch=async url=>{
    if(url.startsWith('/api/relay/setup'))return {ok:true,json:async()=>setup};
    if(failList)throw Error('offline');
    return {ok:true,json:async()=>({grants})};
  };
  const {ui}=await import('../public/ui.js'),{refreshRelayConsent}=await import('../public/views/relay-consent.js');
  ui.selectedProject='project';ui.csrf='test';const flush=()=>new Promise(resolve=>setImmediate(resolve));
  try {
    refreshRelayConsent('project');await flush();assert.equal(card.hidden,true);
    now+=6000;setup={applicability:'applicable',hubNodeId:'abcdefgh1234',hubName:'hub'};
    refreshRelayConsent('project');await flush();assert.equal(card.hidden,false);assert.match(card.innerHTML,/name="review" required/);
    now+=6000;grants=[{id:'grant',hubNodeId:'abcdefgh1234',revokedAt:null,expiresAt:now+60000}];
    refreshRelayConsent('project');await flush();assert.match(card.innerHTML,/동의 철회/);
    now+=6000;setup={applicability:'not_applicable'};failList=true;
    refreshRelayConsent('project');await flush();assert.equal(card.hidden,false);assert.match(card.innerHTML,/서버에 연결할 수 없습니다/);
    assert.doesNotMatch(card.innerHTML,/name="review"/);assert.match(card.innerHTML,/동의 철회/,'previously known manageable grants remain visible');
  } finally {Date.now=originalNow;delete globalThis.document;delete globalThis.fetch;}
});
