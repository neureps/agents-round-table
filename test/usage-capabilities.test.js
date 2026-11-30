import test from 'node:test';
import assert from 'node:assert/strict';
import { Store } from '../src/core/store.js';
import { Engine } from '../src/engine.js';
import { executionEnded, referencesReleased, quickAssignmentReleased, editingReleased, terminal } from '../src/goals/states.js';
import { connectionCapabilities } from '../src/agents/providers/index.js';
import { openAgentIds, workerAllowed } from '../src/goals/presets.js';
import { intakeLeadCandidate } from '../src/goals/intake-lead.js';
const nativeId='00000000-0000-4000-8000-000000000001';
const connections=[
  ['codex-cli',{provider:'codex',interface:'cli',transport:'managed'},[true,true,false,false,false,true,true,true]],
  ['claude-cli',{provider:'claude',interface:'cli',transport:'managed'},[true,true,false,false,false,true,true,true]],
  ['gemini-cli',{provider:'gemini',interface:'cli',transport:'managed'},[true,true,false,false,false,true,false,true]],
  ['codex-desktop',{provider:'codex',interface:'app',transport:'managed',connection:'desktop'},[true,false,true,true,true,false,false,true]],
  ['codex-managed',{provider:'codex',interface:'app',transport:'managed',connection:'app-server'},[true,false,true,true,true,false,false,false]],
  ['claude-app',{provider:'claude',interface:'app',transport:'managed',connection:'remote-control'},[true,false,true,false,true,false,false,false]],
  ['mailbox',{provider:'codex',interface:'cli',transport:'mailbox'},[false,false,false,false,false,false,false,false]],
  ['unsupported-app',{provider:'gemini',interface:'app',transport:'managed'},[false,false,false,false,false,false,false,false]]
];
const states=['ready','waiting_result','evaluating','waiting_review','monitoring','awaiting_user','pausing','paused','blocked','completed','cancelled','limit_reached'];
test('registry reports connection facts without expanding app/mailbox support or depending on session role/state',()=>{
  for(const[name,shape,expected]of connections)for(const role of ['actor','reviewer','coordinator','custom'])for(const state of ['prepared','working','terminal']){
    const session={...shape,role,state,nativeId,mode:'workspace-write'},facts=connectionCapabilities(session);
    const keys=['automaticDelivery','modelControl','inspect','update','replyRecovery','intakeCoordinator','terminal'];
    assert.deepEqual(keys.map(key=>facts[key]),expected.slice(0,7),`${name}/${role}/${state}`);
    assert.equal(workerAllowed(session),expected[7]&&(role!=='reviewer'||name==='codex-desktop'),`${name}/${role} worker policy`);
  }
});
test('action × goal state × connection matrix preserves execution, reference, edit, quick and terminal differences',async()=>{
  const store=new Store(),engine=new Engine(store);engine.terminalPlatform='darwin';
  try{
    for(const[name,shape,expected]of connections){
      const session={id:'session',...shape,nativeId,name,instance:'fixture',state:'idle',cwd:'/tmp/fixture',role:'actor',mode:'workspace-write'};
      store.put('sessions',session);
      for(const status of states){
        const ended=['completed','cancelled','limit_reached'].includes(status),released=['completed','cancelled'].includes(status);
        const run={id:'run',sessionId:session.id,status};store.put('runs',run);
        assert.equal(executionEnded(status),ended);assert.equal(terminal.has(status),ended);
        assert.equal(referencesReleased(status),released);assert.equal(editingReleased(status),ended);assert.equal(quickAssignmentReleased(status),ended);
        assert.equal(openAgentIds([run]).has(session.id),!ended,`${name}/${status} quick assignment`);
        assert.equal(engine.sessionDeletionCheck(session.id).canDelete,released,`${name}/${status} deletion references`);
        if(ended)assert.doesNotThrow(()=>engine.assertSessionEditable(session));
        else assert.throws(()=>engine.assertSessionEditable(session),e=>e.status===409);
        const candidate=intakeLeadCandidate(engine,session,{projectId:'target-project',folder:session.cwd});
        assert.equal(candidate.canUse,released&&expected[5],`${name}/${status} intake allocation`);
        assert.equal(engine.terminalBlock(session)===null,expected[6],`${name}/${status} terminal does not borrow run-reference policy`);
      }
    }
  }finally{await engine.shutdown();store.close();}
});
test('capabilities cannot authorize intake roles or terminal execution on their own',async()=>{
  const store=new Store(),engine=new Engine(store);engine.terminalPlatform='linux';
  try{
    const session={id:'session',...connections[0][1],nativeId,name:'fixture',instance:'fixture',state:'working',cwd:'/tmp/fixture'};
    store.put('sessions',session);assert.equal(connectionCapabilities(session).intakeCoordinator,true);
    assert.equal(intakeLeadCandidate(engine,session,{folder:session.cwd}).canUse,false);
    assert.match(engine.terminalBlock(session),/맥/);engine.terminalPlatform='darwin';assert.match(engine.terminalBlock(session),/작업 중/);
  }finally{await engine.shutdown();store.close();}
});
