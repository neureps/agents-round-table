import test from 'node:test';
import assert from 'node:assert/strict';
import {readSetupDraft,saveSetupDraft,clearSetupDraft} from '../public/views/setup-role-draft.js';
import {rolesReady,rolesRequest} from '../public/views/render-setup-roles.js';

test('draft preserves explicit roles across reload and isolates session and project without credentials',()=>{
 const map=new Map(),storage={getItem:k=>map.get(k),setItem:(k,v)=>map.set(k,v),removeItem:k=>map.delete(k)};
 const roles={workMode:'lead',worker:{provider:'codex',model:'gpt-6-luna',effort:'medium'},reviewer:{provider:'codex',model:'gpt-6-astra',effort:'high'}};
 saveSetupDraft(storage,'safe-fingerprint','project-a','intake-a',{kind:'existing',sessionId:'s',snapshot:{selectionKey:'SECRET',instance:'SECRET2'},csrf:'SECRET3'},roles);
 assert.equal([...map.values()][0].includes('SECRET'),false);
 const restored=readSetupDraft(storage,'safe-fingerprint','project-a','intake-a');assert.deepEqual(restored.roles,roles);assert.equal(restored.values.snapshot,undefined);
 assert.equal(readSetupDraft(storage,'other-auth','project-a','intake-a'),null);assert.equal(readSetupDraft(storage,'safe-fingerprint','project-b','intake-a'),null);
 clearSetupDraft(storage,'project-a','intake-a');assert.equal(map.size,0);
});
test('explicit team is required and unsupported selected role model blocks submission',()=>{
 assert.equal(rolesRequest(null),null);assert.equal(rolesReady({workMode:'lead',worker:{provider:'codex'}}),false);
 const lead={workMode:'lead',worker:{provider:'codex',model:'gpt-6-luna',effort:'medium'},reviewer:{provider:'codex',model:'gpt-6-astra',effort:'high'}};
 const ctx={providers:[{provider:'codex',usable:true}],catalog:{codexActor:{status:'ready',models:[{id:'gpt-6-luna',efforts:['medium']},{id:'gpt-6-astra',efforts:['high']}]}}};
 assert.equal(rolesReady(lead,ctx),true);assert.equal(rolesReady({...lead,reviewer:{...lead.reviewer,effort:'bad'}},ctx),false);
 assert.equal(rolesReady({...lead,reviewer:{...lead.reviewer,model:'removed'}},ctx),false);
 assert.equal(rolesReady({workMode:'pair',worker:lead.worker},ctx),true);
});
