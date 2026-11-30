import test from 'node:test';
import assert from 'node:assert/strict';
import { execute } from '../src/agents/process.js';

const alive = pid => { try { process.kill(pid, 0); return true; } catch { return false; } };
const kill = pid => { try { process.kill(pid, 'SIGKILL'); } catch { /* 이미 끝남 */ } };

// 결함 38: 에이전트가 띄운 백그라운드 자식이 출력 파이프를 물고 있어도, 최종 결과 이벤트 뒤에는 전달이 닫힌다(자식은 그대로 둔다).
test('result event then CLI never exits and a background child holds the pipes: closes after settle, child survives', async () => {
  const script = `const {spawn}=require('node:child_process');const c=spawn('sleep',['1000'],{stdio:['ignore',1,2]});console.log(JSON.stringify({type:'child',pid:c.pid}));console.log(JSON.stringify({type:'result'}));setInterval(()=>{},1000);`;
  let childPid = null;
  const started = Date.now();
  const result = await execute(process.execPath, ['-e', script], { timeoutMs: 30000, settleMs: 300, onLine: line => { const event = JSON.parse(line); if (event.type === 'child') childPid = event.pid; return event.type === 'result'; } });
  try {
    assert.ok(Date.now() - started < 5000);
    assert.equal(result.forced, true);
    assert.equal(result.code, 0);
    assert.equal(result.reason, null);
    assert.ok(childPid && alive(childPid), 'background child must stay alive');
  } finally { kill(childPid); }
});

test('leader exits but the child holds the pipes (no close): resolves after the exit grace with the real exit code', async () => {
  const script = `const {spawn}=require('node:child_process');const c=spawn('sleep',['1000'],{stdio:['ignore',1,2]});console.log(JSON.stringify({type:'child',pid:c.pid}));process.exit(3);`;
  let childPid = null;
  const result = await execute(process.execPath, ['-e', script], { timeoutMs: 30000, exitGraceMs: 200, onLine: line => { const event = JSON.parse(line); if (event.type === 'child') childPid = event.pid; return false; } });
  try { assert.equal(result.code, 3); assert.equal(result.forced, true); assert.ok(alive(childPid)); } finally { kill(childPid); }
});

test('normal exit after the result does not force anything', async () => {
  const result = await execute(process.execPath, ['-e', `console.log(JSON.stringify({type:'result'}))`], { settleMs: 5000, onLine: () => true });
  assert.equal(result.code, 0); assert.equal(result.forced, undefined);
});

import { shellPolicyLines } from '../src/goals/quiet/needs.js';
test('local server scope tells the agent to detach stdio and record the pid', () => {
  const text = shellPolicyLines({ shell: { workFolder: true, localServer: true } }).join('\n');
  assert.match(text, /nohup/); assert.match(text, /pid/);
});
