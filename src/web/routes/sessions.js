// 에이전트(세션) 생성·연결·수정·테스트와 직접 확인 연결 경로.
// server.js의 요청 처리에서 옮겼다. 처리했으면 true, 이 모듈의 경로가 아니면 false를 돌려준다(경로와 응답은 바꾸지 않았다).

import { modelCatalog } from '../../agents/models.js';
import { claudeModelList, FAMILIES as FAMILY_IDS } from '../../agents/claude-models.js';
import { isCodexProvider } from '../../agents/providers/index.js';

export async function sessionRoutes(ctx) {
  const { req, res, url, store, engine, json, body, cleanSession, publicReq, actor, defaultCwd } = ctx;
  // 사용 가능한 에이전트 감지(모델 호출 0회). 실행 파일 경로는 로컬 경로라서 공개 주소로는 보내지 않는다.
  // 모델·추론 강도 카탈로그와 용도별 기본값(WO-10, 정적·모델 호출 0회).
  if (url.pathname === '/api/agents/models' && req.method === 'GET') {
    const catalog = modelCatalog();
    // Claude: 캐시된 CLI 목록(없으면 고정 목록)과 실제 전달에서 확인된 별칭 → 실제 ID. 읽기는 백그라운드에서만 한다(이 요청은 기다리지 않는다).
    if (engine.adapters.claudeModels) {
      engine.adapters.claudeModels.refresh({ force: url.searchParams.get('refresh') === '1' }).catch(() => {});
      const list = claudeModelList(engine.adapters.claudeModels.snapshot(), engine.adapters.claudeModels.actualIds());
      const latest = alias => (FAMILY_IDS.includes(alias) ? list.ids[alias] : alias);      // 기본값의 별칭은 계열의 최신 정확한 ID로 바꾼다
      const defaults = Object.fromEntries(Object.entries(catalog.claude.defaults || {}).map(([purpose, d]) => [purpose, { ...d, model: latest(d.model) }]));
      catalog.claude = { ...catalog.claude, ...list, defaults };
    }
    const projectId = url.searchParams.get('projectId');
    const project = projectId ? store.get('projects', projectId) : null;
    const requestedSession = url.searchParams.get('sessionId');
    const session = requestedSession ? store.get('sessions', requestedSession)
      : url.searchParams.get('new') !== '1' && project?.intake?.lead?.sessionId ? store.get('sessions', project.intake.lead.sessionId) : null;
    const requestedFolder = project?.intake?.status === 'setup' && url.searchParams.get('folder')
      ? engine.intakeLeadFolder(url.searchParams.get('folder'), { actor, defaultCwd, projectId }) : null;
    const cwd = requestedFolder ? await engine.workFolder(requestedFolder) : session?.cwd || project?.intake?.folder || defaultCwd;
    const authMode = isCodexProvider(session) ? session.authMode || 'subscription' : 'subscription';
    try {
      const found = await engine.adapters.codexModels.list({ cwd, authMode, refresh: url.searchParams.get('refresh') === '1' });
      catalog.codex = { ...catalog.codex, ...found, efforts: [...new Set(found.models.flatMap(model => model.efforts))],
        provisional: !requestedFolder && !session?.cwd && !project?.intake?.folder };
    } catch {
      catalog.codex = { ...catalog.codex, models: [], efforts: [], status: 'failed', source: 'codex-cli', checkedAt: null,
        provisional: !requestedFolder && !session?.cwd && !project?.intake?.folder };
    }
    if (authMode === 'api') {
      try {
        const actor = await engine.adapters.codexModels.list({ cwd, authMode: 'subscription', refresh: url.searchParams.get('refresh') === '1' });
        catalog.codexActor = { ...catalog.codex, ...actor, efforts: [...new Set(actor.models.flatMap(model => model.efforts))] };
      } catch {
        catalog.codexActor = { ...catalog.codex, models: [], efforts: [], status: 'failed', checkedAt: null };
      }
    }
    json(res, 200, { catalog });
    return true;
  }
  if (url.pathname === '/api/agents/detect' && req.method === 'GET') {
    const cwd = engine.recentFolder(defaultCwd);
    const agents = await engine.detectAgents({ cwd, refresh: url.searchParams.get('refresh') === '1' });
    const hidePath = agent => ({ ...agent, path: null, alternate: agent.alternate && { ...agent.alternate, path: null } });
    json(res, 200, { agents: publicReq ? agents.map(hidePath) : agents, checkedAt: engine.detectCache?.at ?? engine.now(),
      needsProject: !engine.folderAllowed(cwd) });      // 쓸 수 있는 최근 폴더가 없다: 에이전트는 첫 프로젝트를 시작할 때 만든다
    return true;
  }
  if (url.pathname === '/api/agents/quick' && req.method === 'POST') {
    json(res, 201, cleanSession(await engine.quickAgent(await body(req), defaultCwd), store));
    return true;
  }
  if (url.pathname === '/api/sessions/attach' && req.method === 'POST') {
    json(res, 200, cleanSession(await engine.attachSession(await body(req)), store));
    return true;
  }
  if (url.pathname === '/api/sessions' && req.method === 'POST') {
    json(res, 201, cleanSession(await engine.createSession(await body(req)), store));
    return true;
  }
  if (url.pathname === '/api/session-creations/recover' && req.method === 'POST') {
    json(res, 200, cleanSession(await engine.recoverSessionCreation(await body(req)), store));
    return true;
  }
  const removal = url.pathname.match(/^\/api\/sessions\/([^/]+)\/(delete-check|delete)$/);
  if (removal && req.method === (removal[2] === 'delete-check' ? 'GET' : 'POST')) {
    json(res, 200, removal[2] === 'delete-check' ? engine.sessionDeletionCheck(removal[1])
      : engine.deleteSession(removal[1], await body(req), { by: actor.channel }));
    return true;
  }
  const sessionModel = url.pathname.match(/^\/api\/sessions\/([^/]+)\/model$/);
  if (sessionModel && req.method === 'POST') {
    json(res, 200, cleanSession(engine.setSessionModel(sessionModel[1], await body(req), { by: actor.channel }), store));
    return true;
  }
  const sessionMode = url.pathname.match(/^\/api\/sessions\/([^/]+)\/mode$/);
  if (sessionMode && req.method === 'POST') {
    json(res, 200, cleanSession(engine.setSessionMode(sessionMode[1], (await body(req)).mode), store));
    return true;
  }
  const sessionEdit = url.pathname.match(/^\/api\/sessions\/([^/]+)\/edit$/);
  if (sessionEdit && req.method === 'POST') {
    json(res, 200, cleanSession(await engine.updateSession(sessionEdit[1], await body(req)), store));
    return true;
  }
  if (url.pathname === '/api/mailbox' && req.method === 'POST') {
    const input = await body(req);
    json(res, 201, await engine.mailboxSession(input));
    return true;
  }
  const clearApproval = url.pathname.match(/^\/api\/sessions\/([^/]+)\/clear-approval$/);
  if (clearApproval && req.method === 'POST') {
    await body(req);
    json(res, 200, cleanSession(engine.clearApprovalState(clearApproval[1]), store));
    return true;
  }
  const reconnect = url.pathname.match(/^\/api\/sessions\/([^/]+)\/reconnect$/);
  if (reconnect && req.method === 'POST') {
    await body(req);
    json(res, 200, cleanSession(await engine.reconnect(reconnect[1], { by: actor.channel }), store));
    return true;
  }
  // 터미널에서 열기·돌려받기(WO-12b). 열기는 이 기기 앞에서만 되고(서버가 공개 주소를 막는다) 돌려받기는 상태만 바꾸므로 공개 주소에서도 된다.
  const terminal = url.pathname.match(/^\/api\/sessions\/([^/]+)\/terminal(\/release)?$/);
  if (terminal && req.method === 'POST') {
    await body(req);
    const by = actor.channel;
    json(res, 200, cleanSession(terminal[2] ? engine.releaseTerminal(terminal[1], { by }) : await engine.openTerminal(terminal[1], { by }), store));
    return true;
  }
  const testSession = url.pathname.match(/^\/api\/sessions\/([^/]+)\/test$/);
  if (testSession && req.method === 'POST') {
    await body(req);
    json(res, 202, cleanSession(engine.testSession(testSession[1]), store));
    return true;
  }
  const invite = url.pathname.match(/^\/api\/sessions\/([^/]+)\/invite$/);
  if (invite && req.method === 'POST') {
    await body(req);
    json(res, 200, engine.invite({ sessionId: invite[1] }));
    return true;
  }
  return false;
}
