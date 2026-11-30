import test from 'node:test';
import assert from 'node:assert/strict';
import { ui } from '../public/ui.js';
import { syncIdeShell } from '../public/views/ui-layout.js';
import { configureTerminal } from '../public/views/terminal.js';

test('seat redraw restores shared reconnect pending and remote project hides seats', async t => {
  const oldDocument=globalThis.document, old={state:ui.state,selectedProject:ui.selectedProject,remoteOnly:ui.remoteOnly};
  t.after(()=>{globalThis.document=oldDocument;Object.assign(ui,old);});
  let finish;const pending=new Promise(resolve=>{finish=resolve;});
  const handlers=new Map(), original={dataset:{reconnect:'s'},disabled:false,closest(){return this;}};
  let current=[original], replacement;
  const seats={dataset:{},hidden:true,set innerHTML(value){this.html=value;replacement={dataset:{reconnect:'s'},disabled:false,closest(){return this;}};current=[replacement];}};
  const document={body:{dataset:{layout:'studio'}},querySelector(selector){return selector==='#workspace'?{hidden:false}:selector==='#roundtable-seats'?seats:null;},
    querySelectorAll(){return current;},addEventListener(type,fn){handlers.set(type,fn);},removeEventListener(type){handlers.delete(type);}};
  globalThis.document=document;
  const dispose=configureTerminal({document,businessDisabled:()=>false,api:()=>pending,refresh:async()=>{},toast:()=>{}});
  t.after(dispose);
  ui.state={projects:[{id:'p',name:'P',roles:{leadSessionId:'s'}}],sessions:[{id:'s',transport:'managed',state:'disconnected'}],runs:[],deliveries:[]};
  ui.selectedProject='p';ui.remoteOnly=false;
  const request=handlers.get('click')({target:original});assert.equal(original.disabled,true);
  syncIdeShell();assert.match(seats.html,/data-reconnect="s"/);assert.equal(replacement.disabled,true);
  ui.remoteOnly=true;syncIdeShell();assert.equal(seats.hidden,true,'remote-only projects do not expose local actions');
  finish({});await request;
});
