import test from 'node:test';
import assert from 'node:assert/strict';
import { selectLocalMemory, memoryRank } from '../src/memory/select-local.js';
import { bytes } from '../src/memory/protocol.js';

const item=(id,extra={})=>({id:String(id),lifetime:'history',updatedAt:'2026-01-01',kind:'evidence',facts:[{text:'실패 🧪',sourceRefs:['evidence']}],
  hypotheses:[],changedConditions:[],nextActions:[],verification:{state:'failed',outcome:'failed',limitations:[]},
  contentIntegrity:{omitted:false,truncated:false,sourceUnavailable:false,details:[]},
  sourceRefs:[{id:'evidence',runId:'r',runVersion:1,criterionId:'c',sourceType:'command',sha256:null,evidenceId:id,deliveryId:`d${id}`}],...extra});
const select=(items,options={})=>selectLocalMemory(items,{profile:'work',order:new Map(items.map(i=>[i.id,i.sourceRefs[0].evidenceId])),limit:12288,show:i=>i,...options});
test('verified identical mechanical evidence selects newest and preserves distinct content',()=>{
  const a=item(1),b=item(2), changed=item(3,{facts:[{text:'다른 실패',sourceRefs:['evidence']}]});
  const result=select([a,b,changed]);assert.deepEqual(result.selected.map(x=>x.item.id),['2','3']);
  assert.equal(result.duplicateEvidenceCount,1);assert.equal(result.candidateCount,3);
  for(const patch of [{verification:{state:'passed',outcome:'passed',limitations:[]}},{contentIntegrity:{omitted:false,truncated:false,sourceUnavailable:false,details:['제한']}},
    {changedConditions:[{text:'조건',sourceRefs:['evidence']}]},{hypotheses:[{text:'가설',sourceRefs:['evidence']}]},
    {sourceRefs:[{...b.sourceRefs[0],sha256:'other'}]}]) assert.equal(select([a,item(2,patch)]).duplicateEvidenceCount,0);
});
test('ambiguous references, missing fields, incomplete content and unverified order never deduplicate',()=>{
  const a=item(1);for(const patch of [{facts:[{text:'실패 🧪',sourceRefs:['dangling']}]},{sourceRefs:[a.sourceRefs[0],a.sourceRefs[0]]},
    {contentIntegrity:{omitted:false,truncated:true,sourceUnavailable:false}}])
    assert.equal(select([a,item(2,patch)]).duplicateEvidenceCount,0);
  const missing=item(2);delete missing.verification;assert.equal(select([a,missing]).duplicateEvidenceCount,0);
  assert.equal(select([a,item(2)],{order:new Map()}).duplicateEvidenceCount,0);
});
test('budget rejection of newest representative disables duplicate removal',()=>{
  const old=item(1),latest=item(2),show=i=>({text:i.id==='2'?'긴 내용 '.repeat(100):'짧음 🧪'});
  const result=select([old,latest],{show,limit:bytes(show(old))});
  assert.deepEqual(result.selected.map(x=>x.item.id),['1']);assert.equal(result.budgetOmittedCount,1);assert.equal(result.duplicateEvidenceCount,0);
});
test('profiles rank structured types and unspecified profile keeps old order',()=>{
  const rows=[item(1,{kind:'context',lifetime:'working'}),item(2,{kind:'decision'}),item(3),item(4,{kind:'note',nextActions:[{text:'다음',sourceRefs:['evidence']}]})];
  assert.equal(memoryRank(rows[3],'work'),0);assert.equal(memoryRank(rows[2],'review'),0);assert.equal(memoryRank(rows[1],'decision'),0);
  assert.equal(select(rows,{profile:null}).selected[0].item.kind,'context');
});
test('multiple equal groups retain their slots and order each newest first',()=>{
  const a=item(1),b=item(2),c=item(3,{facts:[{text:'다른 그룹',sourceRefs:['evidence']}]}),d=item(4,{facts:[{text:'다른 그룹',sourceRefs:['evidence']}]});
  const selected=select([a,b,c,d]);assert.deepEqual(selected.selected.map(x=>x.item.id),['2','4']);assert.equal(selected.duplicateEvidenceCount,2);
});
test('review and decision prioritize failed evidence within budget',()=>{
  const passed=item(1,{verification:{state:'passed',outcome:'passed',limitations:[]}}),failure=item(2);
  const limit=bytes(failure);for(const profile of ['review','decision']) {
    const result=select([passed,failure],{profile,limit});assert.deepEqual(result.selected.map(x=>x.item.id),['2']);assert.equal(result.budgetOmittedCount,1);
  }
});
test('rejected newest does not suppress older equal or unrelated candidate',()=>{
  const old=item(1),newest=item(2),other=item(3,{facts:[{text:'다른 기록',sourceRefs:['evidence']}]});
  const show=i=>({text:i.id==='2'?'oversized '.repeat(100):i.id});
  const result=select([old,newest,other],{show,limit:bytes(show(old))+bytes(show(other))});
  assert.deepEqual(result.selected.map(x=>x.item.id),['1','3']);assert.equal(result.duplicateEvidenceCount,0);assert.equal(result.budgetOmittedCount,1);
});
