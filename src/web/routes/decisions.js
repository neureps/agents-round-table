// 결정함: 사용자가 답해야 하는 일의 목록과 답 하나, 한도 늘리기 경로.
// 목록 계산과 답 처리는 엔진(src/goals/decisions.js)이 하고, 여기서는 요청을 연결만 한다. 외부 주소에서도 쓸 수 있다(P10).
import {check} from '../../core/util.js';
import { m } from '../../../public/i18n/index.js';
const reported = new Set();
export async function decisionRoutes(ctx) {
  const { req, res, url, engine, join, observer, push, json, body, onDiagnostic, publicReq, actor, defaultCwd } = ctx;
  if (url.pathname === '/api/decisions' && req.method === 'GET') {
    const { problems, ...list } = engine.decisions({ join, observer, actor, defaultCwd });
    // 목표 하나의 항목을 만들지 못했으면 서버 진단에 한 줄(목표 id와 오류 메시지만) 남긴다. 같은 오류는 한 번만.
    for (const { runId, message } of problems) {
      const key = `${runId}:${message}`;
      if (reported.has(key)) continue;
      if (reported.size > 200) reported.clear();
      reported.add(key);
      onDiagnostic?.({ event: 'decisions.item_failed', runId, message });
    }
    // 푸시 알림 링크의 토큰(?focus=)은 서버만 풀 수 있다. 현재 목록에 없으면(이미 처리됨) focus는 null이다.
    const token = url.searchParams.get('focus');
    json(res, 200, token === null ? list : { ...list, focus: push?.resolveFocus(token, list.items) ?? null });
    return true;
  }
  if (url.pathname === '/api/decisions/answer' && req.method === 'POST') {
    const input=await body(req);
    if(/^intake:[0-9a-f-]+:setup$/i.test(input?.id || '') && input.option==='setup') {
      const roles=input.setup?.roles;
      check(roles && ['solo','pair','review','lead'].includes(roles.workMode),m('srvother.route.pickRoles'),409);
      check((!['pair','lead'].includes(roles.workMode) || roles.worker?.provider)
        && (!['review','lead'].includes(roles.workMode) || roles.reviewer?.provider),m('srvother.route.checkTeam'),409);
    }
    json(res, 200, await engine.answerDecision(input, { join, observer, actor, defaultCwd }));
    return true;
  }
  const extend = url.pathname.match(/^\/api\/runs\/([^/]+)\/extend$/);
  if (extend && req.method === 'POST') {
    await body(req);
    json(res, 200, engine.extend(extend[1]));
    return true;
  }
  const addTime = url.pathname.match(/^\/api\/runs\/([^/]+)\/add-time$/);
  if (addTime && req.method === 'POST') {
    json(res,200,engine.addRunTime(addTime[1],await body(req)));return true;
  }
  return false;
}
