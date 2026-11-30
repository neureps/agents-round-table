import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, symlinkSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { hash } from '../src/core/util.js';
import { manualArtifacts, prepareManualArtifacts, verifiedManualArtifacts } from '../src/goals/manual-artifacts.js';

test('approved current verified text is bound by version and hash; changes and links fail closed', async t => {
  const cwd = mkdtempSync(path.join(os.tmpdir(),'manual-artifact-')); t.after(() => rmSync(cwd,{recursive:true,force:true}));
  const contents = '완료 결과\n비밀 경로 /tmp/private.md'; writeFileSync(path.join(cwd,'report.md'),contents);
  const criterion = {id:'c',type:'file',path:'report.md',status:'passed',evidence:[{source:'file',passed:true,version:2,hash:hash(contents)}]};
  const run={id:'run',cwd,version:2,lastDeliveryId:'delivery',criteria:[criterion],planBasis:{approvalId:'approval',approvedFiles:['report.md']}};
  const manifest = manualArtifacts(run); assert.deepEqual(manifest.files,[{id:'c',name:'report.md'}]);
  const engine = { run: () => run }; const token = await prepareManualArtifacts(engine,run.id,manifest.hash);
  assert.equal(verifiedManualArtifacts(token,run,manifest.hash),true);
  assert.deepEqual(manualArtifacts({...run,planBasis:{approvedFiles:['report.md']}}).files,[]);
  writeFileSync(path.join(cwd,'report.md'),'변경'); await assert.rejects(prepareManualArtifacts(engine,run.id,manifest.hash),/바뀌었습니다/);
  rmSync(path.join(cwd,'report.md')); symlinkSync('/etc/hosts',path.join(cwd,'report.md')); await assert.rejects(prepareManualArtifacts(engine,run.id,manifest.hash),/확인/);
});

// 결함 47: 방해금지의 총괄 승인에는 사용자가 결과 화면에서 본 파일 해시가 실리지 않는다. 승인 파일이 있어도 총괄 승인이 「검증 파일을 다시 확인하세요」로 실패하지 않아야 한다.
import { applyDecisionItem } from '../src/goals/decision-apply.js';
import { Store } from '../src/core/store.js';
test('quiet-lead approval fills the current artifact hash; a user approval without the hash still fails closed', async t => {
  const cwd = mkdtempSync(path.join(os.tmpdir(),'manual-artifact-q-')); t.after(() => rmSync(cwd,{recursive:true,force:true}));
  const contents = '완료 결과'; writeFileSync(path.join(cwd,'README.md'),contents);
  const criterion = {id:'artifact_1',type:'file',path:'README.md',status:'passed',evidence:[{source:'file',passed:true,version:1,hash:hash(contents)}]};
  const run={id:'run',projectId:'p',cwd,version:1,lastDeliveryId:'d',criteria:[criterion],planBasis:{approvalId:'a',approvedFiles:['README.md']}};
  const store = new Store(); t.after(() => store.close());
  const seen = [];
  const engine = { run: () => run, store, now: () => 1, manual: (runId, criterionId, passed, note, seenId, reportHash, artifactHash, artifactToken) => { seen.push({ passed, artifactHash, token: Boolean(artifactToken) }); return {}; } };
  const item = { kind: 'confirm', runId: 'run', criterionId: 'decision' };
  await applyDecisionItem(engine, item, 'approve', '', { quietLead: true }, { seen: 'd' });
  assert.equal(seen.at(-1).token, true, 'the lead approval gets an artifact token'); assert.ok(seen.at(-1).artifactHash);
  await assert.rejects(applyDecisionItem(engine, item, 'approve', '', {}, { seen: 'd' }), /검증 파일/, 'a person approving without the hash still fails');
});
