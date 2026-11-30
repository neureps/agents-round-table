import { providerOff } from '../../agents/providers/index.js';
import {quietTransition} from '../../goals/quiet-transition.js';
import {quietEnabled} from '../../goals/quiet-v2.js';
import { artifactBytes } from '../../goals/artifact-bytes.js';
import { manualArtifacts } from '../../goals/manual-artifacts.js';
// 화면이 읽는 전체 상태 스냅샷 경로.
// server.js의 요청 처리에서 옮겼다. 처리했으면 true, 이 모듈의 경로가 아니면 false를 돌려준다(경로와 응답은 바꾸지 않았다).
import os from 'node:os';
import { overviewDeliveries, deliveryPage } from '../../core/delivery-queries.js';
import { stateOverview, deliverySummary, deliveryDetail, criterionDetail, criterionRevision } from '../state-summary.js';
import { check } from '../../core/util.js';
import { journalOf } from '../../journal/journal.js';
import { fileURLToPath } from 'node:url';
import { desktopContextStatus } from '../../agents/providers/codex-desktop.js';
import { publicState } from '../public-state.js';
import { quietDeciding } from '../../../public/shared/run-status.js';
import { maskSecrets } from '../../core/diagnostics.js';
import path from 'node:path';
import { registerManualReport, readManualReport } from '../../goals/manual-report.js';
import { require as requirePermission } from '../../core/permissions.js';
import { m } from '../../../public/i18n/index.js';


export async function stateRoutes(ctx) {
  const { req, res, url, store, engine, join, observer, resourceHost, defaultCwd, json, cleanSession, publicReq, admin, local, body } = ctx;
  const report = url.pathname.match(/^\/api\/runs\/([^/]+)\/manual-report(?:\/(full))?$/);
  if (report && req.method === 'POST' && !report[2]) {
    requirePermission(ctx.actor, 'manualReport');
    json(res, 201, { report: registerManualReport(engine, report[1], await body(req)) });
    return true;
  }
  if (report && req.method === 'GET') {
    json(res, 200, { report: readManualReport(engine, report[1], report[2] === 'full') });
    return true;
  }
  const manualFile = url.pathname.match(/^\/api\/projects\/([^/]+)\/runs\/([^/]+)\/manual-artifacts(?:\/([^/]+))?$/);
  if (manualFile && req.method === 'GET') {
    const run = store.get('runs', manualFile[2]);
    check(run && run.projectId === manualFile[1], m('srvother.state.noManualResult'), 404);
    const manifest = manualArtifacts(run);
    if (!manifest.hash && !manualFile[3]) { json(res,200,manifest); return true; }
    check(run.status === 'awaiting_user' && run.criteria?.some(c => c.type === 'manual' && c.status !== 'passed'), m('srvother.state.noManualResult'), 404);
    const delivery = store.get('deliveries', run.lastDeliveryId);
    check(delivery?.runId === run.id && delivery.version === run.version && delivery.status === 'succeeded', m('srvother.state.currentResult'), 409);
    if (!manualFile[3]) { json(res, 200, manifest); return true; }
    const criterion = run.criteria.find(c => c.id === manualFile[3]);
    check(manifest.files.some(file => file.id === manualFile[3]) && criterion, m('srvother.state.noVerifiedFile'), 404);
    const bytes = await artifactBytes(run, criterion), text = bytes.toString('utf8');
    check(!text.includes('\0') && Buffer.from(text).equals(bytes), m('srvother.state.textOnly'), 409);
    const latest = store.get('runs',run.id), latestDelivery = latest?.lastDeliveryId && store.get('deliveries',latest.lastDeliveryId);
    check(latest?.projectId === run.projectId && latest.status === 'awaiting_user' && latestDelivery?.status === 'succeeded'
      && latestDelivery.version === latest.version && manualArtifacts(latest).hash === manifest.hash, m('srvother.state.verificationChanged'), 409);
    const clean = maskSecrets(text).replace(/(^|[\s`"'(])\/(?!\/)[^\s`"'<>),;]+/gm, '$1[경로 가림]')
      .replace(/\b[A-Za-z]:\\(?:[^\s`"'<>]+\\)*[^\s`"'<>]*/g, '[경로 가림]');
    json(res,200,{...manifest,text:clean}); return true;
  }
  const artifact = url.pathname.match(/^\/api\/projects\/([^/]+)\/runs\/([^/]+)\/artifacts\/([^/]+)$/);
  if (artifact && req.method === 'GET') {
    const project = store.get('projects', artifact[1]), run = store.get('runs', artifact[2]);
    const c = run?.criteria?.find(item => item.id === artifact[3]), proof = c?.evidence?.at(-1);
    const verified = project?.continuation?.items?.some(item => item.status === 'verified' && item.runId === run?.id && item.runVersion === run?.version);
    check(project && run?.projectId === project.id && run.status === 'completed' && verified && c?.type === 'file' && c.status === 'passed'
      && proof?.source === 'file' && proof.passed === true && proof.version === run.version, m('srvother.state.noVerifiedArtifact'), 404);
    const bytes = await artifactBytes(run, c);
    const latestRun = store.get('runs', run.id), latestProject = store.get('projects', project.id);
    const latestCriterion = latestRun?.criteria?.find(item => item.id === c.id);
    check(latestRun?.projectId === project.id && latestRun.status === 'completed' && latestRun.version === run.version
      && latestCriterion && criterionRevision(latestCriterion) === criterionRevision(c)
      && latestProject?.continuation?.items?.some(item => item.status === 'verified' && item.runId === run.id && item.runVersion === run.version),
    m('srvother.state.verificationChangedRetry'), 409);
    res.writeHead(200, { 'Content-Type': 'application/octet-stream', 'Content-Disposition': `attachment; filename*=UTF-8''${encodeURIComponent(path.basename(c.path))}`,
      'Content-Length': bytes.length, 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' });
    res.end(bytes); return true;
  }
  const criterion = url.pathname.match(/^\/api\/runs\/([^/]+)\/criteria\/([^/]+)$/);
  if (criterion && req.method === 'GET') {
    const run = store.get('runs', criterion[1]), found = run?.criteria?.find(c => c.id === criterion[2]);
    check(found, m('srvother.state.noCriterion'), 404);
    json(res, 200, { runId: run.id, version: run.version, detailVersion: criterionRevision(found), criterion: criterionDetail(found) }); return true;
  }
  const detail = url.pathname.match(/^\/api\/deliveries\/([^/]+)$/);
  if (detail && req.method === 'GET') {
    const delivery = store.get('deliveries', detail[1]); check(delivery, m('srvother.state.noDelivery'), 404);
    const shown = deliveryDetail(delivery, { actor: ctx.actor });
    if (!publicReq && delivery.runId) {
      const run=store.get('runs',delivery.runId);
      if(run?.id===delivery.runId && run.version===delivery.version) shown.observedEvidence=(run.criteria||[]).flatMap(c=>
        (c.evidence||[]).filter(e=>e.deliveryId===delivery.id && e.version===delivery.version && ['file','command','numeric'].includes(e.source))
          .map(e=>({criterionId:c.id,evidenceId:e.id??null,source:e.source,passed:e.passed,version:e.version})));
    }
    if (!publicReq && delivery.hardwareExecution) {
      const proof = engine.resources?.status?.()?.executions?.find(e => e.executionId === delivery.id)?.verification;
      if (proof) shown.hardwareVerification = { evidence: maskSecrets(String(proof.evidence || '')) };
    }
    json(res, 200, { delivery: shown }); return true;
  }
  const history = url.pathname.match(/^\/api\/runs\/([^/]+)\/deliveries$/);
  if (history && req.method === 'GET') {
    check(store.get('runs', history[1]), m('srvother.route.noGoal'), 404);
    const before = Number(url.searchParams.get('before') || Number.MAX_SAFE_INTEGER), limit = Number(url.searchParams.get('limit') || 40);
    check(Number.isSafeInteger(before) && before > 0 && Number.isSafeInteger(limit) && limit > 0 && limit <= 100, m('srvother.state.historyRange'));
    const page = deliveryPage(store, history[1], { before, limit });
    json(res, 200, { ...page, deliveries: page.deliveries.map(deliverySummary) }); return true;
  }
  if (url.pathname === '/api/progress' && req.method === 'GET') {      // 도는 목표의 「지금 하는 일」만(스트림 신호가 올 때 전체 상태 대신 읽는다)
    json(res, 200, { progress: store.readScope(() => engine.progressView({ actor: ctx.actor })) });
    return true;
  }
  const summary = url.pathname === '/api/state/summary';
  if ((summary || url.pathname === '/api/state') && req.method === 'GET') {
    // 확인 대기 목표의 마지막 결과는 화면에 그대로 보이므로 비밀 값을 가려서 내보낸다(저장된 기록은 그대로).
    const result = store.readScope(() => {      // 한 요청 안에서 같은 테이블은 한 번만 읽는다(프로젝트마다 전체를 다시 파싱하던 비용)
    const shownResults = new Set(store.all('runs').filter(r => r.status === 'awaiting_user' && r.lastDeliveryId).map(r => r.lastDeliveryId));
    let decisionSnapshot=null;
    if(summary)try {const {problems,...list}=engine.decisions({join,observer,actor:ctx.actor,defaultCwd});decisionSnapshot=list;} catch { /* Report unavailable instead of mixing snapshots. */ }
    const state = {
        decisionSnapshot,
        disabledProviders: providerOff('antigravity') ? ['antigravity'] : [],
        journalStorage: journalOf(store).status(),
        journal: store.all('journal').filter(e => !e.archived),
        projects: store.all('projects').map(stored => {
          const project = engine.syncContinuation(stored.id, { persist: false }) || stored;      // 이어하기 목록은 메모리에서 계산해 보여 준다(조회는 쓰지 않는다, D33)
          const runs = store.all('runs').filter(run => run.projectId === project.id);
          const event = store.eventsFor({ projectId: project.id, runIds: runs.map(run => run.id), limit: 1 })[0];
          return { ...project, quietTransition:quietTransition(project,{runs,deliveries:store.peekAll('deliveries'),sessions:store.peekAll('sessions')}), lastActivityAt: event?.at ?? null };
        }),
        archivedSessions: engine.archivedSessions(),
        sessions: store.all('sessions').map(s => {
          const clean=cleanSession(s,store), test=clean.connectionTest;
          if(test) clean.connectionTest={...test,...Object.fromEntries(['responses','passes'].filter(k=>Array.isArray(test[k])).map(k=>
            [k,test[k].map(entry=>{
              if(entry===null || typeof entry!=='object' || Array.isArray(entry)) return entry;
              const {telemetry,...shown}=entry;return shown;
            })]))};
          return clean;
        }),
        runs: (() => { const quietOf = new Map();return store.all('runs').map(run=>({...run,quietActive:Boolean(run.projectId && (quietOf.has(run.projectId) ? quietOf.get(run.projectId) : (quietOf.set(run.projectId, quietEnabled(store.get('projects',run.projectId))), quietOf.get(run.projectId))))})); })(),      // 프로젝트 행(큼)을 목표마다 다시 해석하지 않고 프로젝트마다 한 번
        runInfo: engine.runInfo(),
        progress: engine.progressView({ actor: ctx.actor }),
        capacity: engine.capacityView({ actor: ctx.actor }),
        deliveries: summary ? overviewDeliveries(store, store.all('runs'), store.all('sessions')).map(deliverySummary)
          : store.all('deliveries').map(d => {
            const {memoryBaseBody,telemetry,resultPacket,resultSource,handoffManifest,mailboxExposure,...shown}=d;
            if(d.memoryContext||d.handoffManifest) delete shown.sentBody;      // Context bodies live behind explicit detail/export, never overview.
            return shownResults.has(d.id)&&typeof d.result==='string'?{...shown,result:maskSecrets(d.result)}:shown;
          }),
        pauses: engine.pauseView(),
        cursor: store.sequence(),
        events: url.searchParams.has('after') ? store.events(Math.max(0, Number(url.searchParams.get('after')) || 0), 200) : store.latestEvents(),
        adapters: engine.adapters.probes,
        observation: observer?.status() || null,
        resources: engine.resources?.status() || null,
        resourceHost: resourceHost?.status() || null,
        runtimeContext: desktopContextStatus(),
        lifecycle: engine.draining ? 'draining' : 'running',
        lastStop: engine.lastStop ?? null,
        platform: { os: process.platform, node: process.version, verified: process.platform === 'darwin' ? 'verified' : 'unverified' },
        defaultCwd: engine.folderAllowed(defaultCwd) ? defaultCwd : '',      // 앱 저장소처럼 작업 폴더로 못 쓰는 곳은 칸에 미리 채우지 않는다
        helperPath: fileURLToPath(new URL('../../cli.js', import.meta.url)),
        home: os.homedir()
    };
    // 방해금지 총괄이 대신 결정 중인 목표를 표시한다: 화면들이 「내 결정 필요」 대신 같은 말을 쓴다(결함 148). 결정함 목록을 못 만들었으면 표시하지 않는다.
    if (decisionSnapshot) for (const run of state.runs) if (quietDeciding(run, decisionSnapshot.items)) run.quietDeciding = true;
    return summary ? stateOverview(state) : state;
    });
    json(res, 200, publicReq ? publicState(result, folder => engine.folderToken(folder)) : result);
    return true;
  }
  return false;
}
