import test from 'node:test';
import assert from 'node:assert/strict';
import { refreshMemory } from '../public/views/memory.js';

test('leaving and reopening a project invalidates its earlier in-flight memory response', async t => {
  const previousDocument=globalThis.document,previousFetch=globalThis.fetch;
  t.after(()=>{globalThis.document=previousDocument;globalThis.fetch=previousFetch;});
  const elements=new Map(),host={dataset:{},isConnected:true,replaceChildren(){elements.clear();},
    querySelector(key){if(!elements.has(key))elements.set(key,{textContent:'',innerHTML:'',addEventListener(){}});return elements.get(key);},
    querySelectorAll(){return [];},set innerHTML(value){elements.clear();this.html=value;}};
  globalThis.document={querySelector:selector=>selector==='#project-memory'?host:null};
  const requests=[];globalThis.fetch=()=>new Promise(resolve=>requests.push(resolve));
  const respond=(n,items)=>requests[n]({ok:true,json:async()=>({items,status:'ready',nextAction:'확인',policy:{},localOwner:false})});
  refreshMemory('local-project');
  refreshMemory(null);
  assert.equal(host.dataset.project,undefined);
  refreshMemory('local-project');
  respond(1,2);await new Promise(resolve=>setImmediate(resolve));
  assert.match(host.querySelector('[data-memory-main] > summary').textContent,/2개/);
  respond(0,99);await new Promise(resolve=>setImmediate(resolve));
  assert.match(host.querySelector('[data-memory-main] > summary').textContent,/2개/);
  refreshMemory(null);
  assert.equal(host.dataset.project,undefined);
});
