import test from 'node:test';
import assert from 'node:assert/strict';
import { normalizeUsage } from '../src/agents/usage.js';
const norm=(provider,raw,scope='delivery')=>normalizeUsage(raw,{provider,route:'cli',scope});
test('Codex cached input is included in input; observed zero is not missing',()=>{
  const a=norm('codex',{input_tokens:100,cached_input_tokens:80,output_tokens:10,reasoning_output_tokens:5});
  assert.equal(a.total,110);assert.equal(a.cacheRead,80);assert.equal(a.status,'measured');
  assert.equal(norm('codex',{input_tokens:0,output_tokens:0}).total,0);
  assert.equal(norm('codex',{input_tokens:2,cached_input_tokens:3,output_tokens:1}).status,'unknown');
});
test('Claude cache components are separate; nested cache breakdown is not counted again',()=>{
  const a=norm('claude',{input_tokens:3,output_tokens:2,cache_read_input_tokens:10,cache_creation_input_tokens:4,cache_creation:{ephemeral_5m_input_tokens:4}});
  assert.equal(a.total,19);assert.equal(a.cacheWrite,4);
  assert.equal(norm('claude',{input_tokens:3,output_tokens:2}).status,'partial');
});
test('unknown, cumulative, malformed, and explicit totals preserve provenance and scope',()=>{
  assert.equal(norm('gemini',{models:{x:{tokens:{total:33}}}}).status,'unknown');
  assert.equal(norm('gemini',{total_tokens:7}).total,7);
  assert.equal(norm(null,{total_tokens:3}).provenance,'explicit-total');
  assert.equal(norm('codex',{input_tokens:-1,output_tokens:0}).status,'partial');
  assert.equal(norm('codex',null).total,null);
  assert.equal(norm('codex',{total_tokens:3},'session').scope,'session');
});
