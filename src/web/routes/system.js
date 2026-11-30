// 폴더·공급자 탐색, 진단, 실행 컨텍스트 갱신, 서버 종료처럼 이 기기의 환경을 다루는 경로.
// server.js의 요청 처리에서 옮겼다. 처리했으면 true, 이 모듈의 경로가 아니면 false를 돌려준다(경로와 응답은 바꾸지 않았다).
import { check, directory } from '../../core/util.js';
import { readdir } from 'node:fs/promises';
import path from 'node:path';
import { isSupportedProvider } from '../../agents/providers/index.js';
import { m } from '../../../public/i18n/index.js';

export async function systemRoutes(ctx) {
  const { req, res, url, engine, admin, defaultCwd, refreshRuntime, onShutdown, json, body } = ctx;
  if (url.pathname === '/api/folders' && req.method === 'GET') {
    const cwd = await directory(url.searchParams.get('path') || defaultCwd);
    const entries = await readdir(cwd, { withFileTypes: true });
    json(
      res,
      200,
      {
        cwd,
        parent: path.dirname(cwd),
        folders: entries.filter(e => e.isDirectory() && !e.name.startsWith('.')).slice(0, 300).map(e => ({ name: e.name, path: path.join(cwd, e.name) }))
      }
    );
    return true;
  }
  if (url.pathname === '/api/discover' && req.method === 'POST') {
    const input = await body(req);
    check(isSupportedProvider(input.provider), m('srvother.route.checkProvider'));
    const cwd = input.cwd ? await directory(input.cwd) : null;
    json(res, 200, await engine.adapters.discover(input.provider, cwd));
    return true;
  }
  if (url.pathname === '/api/app-connections' && req.method === 'GET') {
    json(res, 200, await engine.adapters.appConnections(defaultCwd));
    return true;
  }
  if (url.pathname === '/api/diagnose' && req.method === 'POST') {
    json(res, 200, await engine.adapters.diagnose(await body(req)));
    return true;
  }
  if (url.pathname === '/api/probe' && req.method === 'POST') {
    await body(req);
    json(res, 200, await engine.adapters.probe());
    return true;
  }
  if (url.pathname === '/api/runtime-context' && req.method === 'POST') {
    check(admin && !engine.draining, m('srvother.route.contextLocalOnly'), 403);
    const updated = await refreshRuntime(await body(req));
    engine.wakeContextRecovery();
    json(res, 200, updated);
    return true;
  }
  if (url.pathname === '/api/shutdown' && req.method === 'POST') {
    const input = await body(req);
    const mode = input.mode || 'wait';
    engine.beginShutdown(mode);
    json(res, 200, { stopping: true, mode });
    setImmediate(() => onShutdown(mode));
    return true;
  }
  return false;
}
