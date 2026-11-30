import { outsideReadsView } from '../../goals/outside-files.js';
import { prepareManualArtifacts } from '../../goals/manual-artifacts.js';
// 프로젝트·목표 생성과 일시정지·재개·중지·수정, 전달 확정·복구 경로.
// server.js의 요청 처리에서 옮겼다. 처리했으면 true, 이 모듈의 경로가 아니면 false를 돌려준다(경로와 응답은 바꾸지 않았다).
import { ATTACH_LIMITS } from '../../goals/attachments.js';
import { check } from '../../core/util.js';
import { guardedManual,manualReceipt,manualRequiresGate } from '../../relay/manual-gate.js';
import { require as requirePermission } from '../../core/permissions.js';
import { m } from '../../../public/i18n/index.js';

async function localManual(engine,runId,input) {
  const request={runId,criterionId:input.criterionId,passed:input.passed,detail:input.detail,
    expectedDeliveryId:input.seen,expectedDecisionVersion:input.decisionVersion,expectedReportHash:input.reportHash,expectedArtifactHash:input.artifactHash};
  if(manualReceipt(engine.store,request))return engine.run(runId);
  const artifactToken = input.passed ? await prepareManualArtifacts(engine,runId,input.artifactHash) : null;
  request.artifactToken = artifactToken;
  return manualRequiresGate(engine.store,engine.run(runId).projectId,engine.now())
    ?guardedManual(engine,request):engine.manual(runId,input.criterionId,input.passed,input.detail,input.seen,input.reportHash,input.artifactHash,artifactToken);
}

export async function goalRoutes(ctx) {
  const { req, res, url, engine, json, jsonTagged, body, join, publicReq, actor, defaultCwd, admin, local } = ctx;
  const planFiles = url.pathname.match(/^\/api\/projects\/([^/]+)\/intake\/plan-files\/(\d+)$/);
  if (planFiles && req.method === 'POST') {
    json(res, 200, engine.setPlanFiles(planFiles[1], Number(planFiles[2]), await body(req))); return true;
  }
  const planCandidate = url.pathname.match(/^\/api\/projects\/([^/]+)\/intake\/plan-candidate\/(\d+)$/);
  if (planCandidate && req.method === 'POST') {
    json(res, 200, engine.setPlanCandidate(planCandidate[1], Number(planCandidate[2]), await body(req))); return true;
  }
  const planDrop = url.pathname.match(/^\/api\/projects\/([^/]+)\/intake\/plan-drop$/);      // 대기 중인 목표 후보 빼기(두 번 누르기)
  if (planDrop && req.method === 'POST') {
    const input = await body(req);
    json(res, 200, engine.dropPlanCandidate(planDrop[1], input?.candidateId, { channel: actor.channel })); return true;
  }
  const accessOffer = url.pathname.match(/^\/api\/projects\/([^/]+)\/access-offer$/);      // 새 목표·방해금지 켜기 전에 보일 「허용할 것」
  if (accessOffer && (req.method === 'GET' || req.method === 'POST')) {      // 목표 문장은 주소에 싣지 않고 본문으로 받는다(주소는 기록에 남는다)
    const input = req.method === 'POST' ? await body(req) : {};
    const offer = engine.planAccessOffer(engine.store.get('projects', accessOffer[1]), actor, { scope: req.method === 'GET' ? 'quiet' : 'quick', text: typeof input?.text === 'string' ? input.text : '' });
    json(res, 200, { offer: offer && { digest: offer.digest, pick: offer.pick } }); return true;
  }
  const planAccess = url.pathname.match(/^\/api\/projects\/([^/]+)\/autonomy-policy\/allow-needs$/);      // 계획·정책 화면의 「고른 접근 허용」(사용자 클릭)
  if (planAccess && req.method === 'POST') {
    json(res, 200, await engine.allowPlanAccess(planAccess[1], await body(req), { actor })); return true;
  }
  const closeChat = url.pathname.match(/^\/api\/projects\/([^/]+)\/chat\/([^/]+)\/close$/);
  if(closeChat && req.method==='POST'){await body(req);json(res,200,engine.closeProjectChatUncertain(closeChat[1],closeChat[2]));return true;}
  const chatAction = url.pathname.match(/^\/api\/projects\/([^/]+)\/chat\/actions\/([^/]+)$/);
  if (chatAction && req.method === 'POST') {
    const input = await body(req);
    json(res, 200, await engine.answerChatAction(chatAction[1], decodeURIComponent(chatAction[2]), input?.decision, { actor }));
    return true;
  }
  const chat = url.pathname.match(/^\/api\/projects\/([^/]+)\/chat$/);
  if (chat && req.method === 'GET') {
    const role = url.searchParams.get('role') || 'all';
    const limit = Number(url.searchParams.get('limit')) || 25;
    jsonTagged(res, engine.projectChatView(chat[1], { role, limit, actor }));
    return true;
  }
  if (chat && req.method === 'POST') {
    try { json(res, 200, await engine.sendProjectChat(chat[1], await body(req), { actor })); }
    catch (error) {      // 대화를 전달로 만들지 못한 이유를 남긴다(결함 50: 흔적 없이 사라진 것처럼 보이지 않게). 본문은 적지 않는다.
      try { engine.store.event('project.chat_send_failed', { projectId: chat[1], status: error?.status ?? null, message: String(error?.message ?? error).slice(0, 200) }, engine.now()); } catch { /* 기록 실패는 오류 응답을 막지 않는다 */ }
      throw error;
    }
    return true;
  }
  const managed = url.pathname.match(/^\/api\/projects\/([^/]+)\/intake\/managed-folder$/);
  if (managed && req.method === 'POST') {
    await body(req);
    const created = engine.createManagedFolder(managed[1]);
    json(res, 200, publicReq ? created : { ...created, folder: engine.managedFolderPath(managed[1]) });
    return true;
  }
  const leads = url.pathname.match(/^\/api\/projects\/([^/]+)\/intake\/leads$/);
  if (leads && req.method === 'GET') {
    json(res, 200, engine.intakeLeadOptions(leads[1], url.searchParams.get('folder'), { actor, defaultCwd }));
    return true;
  }
  const backlog = url.pathname.match(/^\/api\/projects\/([^/]+)\/backlog$/);
  if (backlog && req.method === 'GET') {
    json(res, 200, engine.exportBacklog(backlog[1], { actor }));
    return true;
  }
  // 프로젝트 접수(WO-10b): 요구사항 원문 + 폴더 + 총괄 공급자·모델(필수). 폴더 경로를 받으므로 이 기기 앞에서만(공개 주소는 server.js가 막는다).
  // 진행 중 프로젝트의 역할 바꾸기(WO-10e). 폴더를 받지 않으므로 공개 주소에서도 된다(사용자 결정 Q-c).
  const roles = url.pathname.match(/^\/api\/projects\/([^/]+)\/roles(\/cancel|\/config)?$/);
  if (roles && req.method === 'POST') {
    json(res, 200, roles[2] === '/cancel' ? engine.cancelRoleChange(roles[1]) : roles[2] === '/config'
      ? await engine.updateIdleProjectRoles(roles[1], await body(req)) : await engine.requestRoleChange(roles[1], await body(req)));
    return true;
  }
  // 허용된 접근(WO-11c): 목록과 철회는 공개 주소에서도 되고, 추가는 이 기기 앞에서만 된다(서버가 막는다).
  const access = url.pathname.match(/^\/api\/projects\/([^/]+)\/access(?:\/(revoke|add))?$/);
  if (access) {
    if (!access[2] && req.method === 'GET') {
      json(res, 200, { grants: await engine.listAccessGrants(access[1]), safe: await engine.safeCommands(access[1]) });
      return true;
    }
    if (access[2] && req.method === 'POST') {
      const input = await body(req);
      json(res, 200, access[2] === 'revoke' ? await engine.revokeAccessGrant(access[1], input.grantId, { actor })
        : await engine.addAccessGrant(access[1], input, { actor }));
      return true;
    }
  }
  // 사양대로 첫 목표 만들기(모델 호출 0): 공개 주소에서도 된다. 폴더·총괄은 프로젝트의 접수 기록에서 서버가 정한다.
  const fromSpec = url.pathname.match(/^\/api\/projects\/([^/]+)\/goal-from-spec$/);
  if (fromSpec && req.method === 'POST') {
    // 합류 중이면 주관 기기를 자동으로 바꾸지 않는다(위 빠른 시작과 같은 규칙).
    const joined = join ? ['joined', 'waiting'].includes((await join.client.status()).phase) || join.host.status().devices.length > 0 : false;
    json(res, 201, await engine.goalFromSpec(fromSpec[1], await body(req), { joined }));
    return true;
  }
  // 안전 명령 자동 허용 설정(WO-12d): 공개 주소에서도 바꿀 수 있다(허용된 접근 카드와 같은 규칙).
  const safeRoute = url.pathname.match(/^\/api\/projects\/([^/]+)\/safe-commands$/);
  if (safeRoute && req.method === 'POST') {
    json(res, 200, { safe: await engine.setSafeCommands(safeRoute[1], await body(req), { actor }) });
    return true;
  }
  // 수동 추가 칸의 선택 칩: ~/.ssh/config의 Host 별칭(와일드카드 제외). 이 기기 앞에서만 내려주고 공개 주소에는 목록을 내지 않는다.
  if (url.pathname === '/api/ssh-aliases' && req.method === 'GET') {
    json(res, 200, publicReq ? { local: false, aliases: [] } : { local: true, aliases: [...await engine.sshAliases()].sort().slice(0, 60) });
    return true;
  }
  // 홈 입구(WO-10f): 문장 하나로 접수를 연다. 폴더·모델은 받지 않고(결정함이 묻는다) 모델도 부르지 않으므로 공개 주소에서도 된다.
  if (url.pathname === '/api/projects/intake/start' && req.method === 'POST') {
    json(res, 201, engine.startIntakeSetup(await body(req), { actor }));
    return true;
  }
  if (url.pathname === '/api/projects/intake' && req.method === 'POST') {
    json(res, 201, await engine.startIntake(await body(req)));
    return true;
  }
  if (url.pathname === '/api/projects' && req.method === 'POST') {
    json(res, 201, engine.createProject(await body(req)));
    return true;
  }
  // 목표 빠른 시작: 선택지(최근 폴더·최근 문장)와 한 번에 등록·시작하는 요청. 공개 주소에서는 폴더를 고를 수 없다.
  if (url.pathname === '/api/goals/quick/options' && req.method === 'GET') {
    const projectId = url.searchParams.get('projectId'), options = engine.quickOptions(defaultCwd, { actor });
    json(res, 200, projectId && /^[A-Za-z0-9-]{1,80}$/.test(projectId) ? { ...options, specDefaults: engine.specDefaultsFor(projectId),
      projectRoles: engine.projectRolesFor(projectId) } : options);
    return true;
  }
  if (url.pathname === '/api/goals/quick/plan' && req.method === 'POST') {
    json(res, 200, await engine.quickPlan(await body(req), { defaultCwd, actor }));
    return true;
  }
  if (url.pathname === '/api/goals/quick' && req.method === 'POST') {
    // 합류 중이거나 합류 승인(코드 확인) 대기 중이거나 참여 기기가 있으면 주관 기기를 자동으로 바꾸지 않는다.
    const joined = join ? ['joined', 'waiting'].includes((await join.client.status()).phase) || join.host.status().devices.length > 0 : false;
    json(res, 201, await engine.quickGoal(await body(req), { defaultCwd, actor, joined }));
    return true;
  }
  if (url.pathname === '/api/runs' && req.method === 'POST') {
    json(res, 201, await engine.createRunGuarded(await body(req)));
    return true;
  }
  // 접수 페이지(WO-10g): 답 초안·되돌리기·추천 채우기·답 보내기·제안 요청. 폴더를 받지 않으므로 공개 주소에서도 된다.
  const intakeRepair = url.pathname.match(/^\/api\/projects\/([^/]+)\/intake\/repair$/);
  if (intakeRepair && req.method === 'POST') {
    await body(req); json(res, 200, { project: engine.repairUnsentIntake(intakeRepair[1]) }); return true;
  }
  const intakeEdit = url.pathname.match(/^\/api\/projects\/([^/]+)\/(title|language|intake\/requirement)$/);
  if (intakeEdit && req.method === 'POST') {
    const input = await body(req), by = actor.channel;
    json(res, 200, { project: intakeEdit[2] === 'title' ? engine.renameProject(intakeEdit[1], input, { by }) : intakeEdit[2] === 'language' ? engine.setProjectLanguage(intakeEdit[1], input) : await engine.reviseRequirement(intakeEdit[1],
      input, { by }) });
    return true;
  }
  // 이 기기의 경로 첨부 「검사만」: 대기 목록(프로젝트가 생기기 전)에 넣는 순간 stat·확장자·크기·차단 규칙만 본다(내용은 읽지 않는다). 이 기기 앞에서만 된다.
  if (url.pathname === '/api/attachments/check-path' && req.method === 'POST') {
    const input = await body(req);
    json(res, 200, await engine.checkAttachmentPath(input.path, { actor }));
    return true;
  }
  // 접수 첨부(WO-10h): 파일(텍스트 JSON)·이 기기의 경로(링크 첨부는 없앴다). 본문 상한 1.5MB는 이 경로만이다. 공개 주소에서도 되고(경로는 이 기기 앞에서만) 모델은 부르지 않는다.
  const attach = url.pathname.match(/^\/api\/projects\/([^/]+)\/intake\/attachments(?:\/(remove|dismiss|prepare|changes|refresh))?$/);
  if (attach && req.method === 'POST') {
    if (attach[2] === 'dismiss') json(res, 200, engine.dismissAttachmentErrors(attach[1], await body(req)));
    else if (attach[2] === 'prepare') json(res, 200, await engine.prepareAttachments(attach[1], await body(req)));
    else if (attach[2] === 'changes') { requirePermission(actor, 'attachmentChanges');json(res, 200, { changed: await engine.attachmentChanges(attach[1]) }); }
    else if (attach[2] === 'refresh') { requirePermission(actor, 'attachmentRefresh');json(res, 200, await engine.refreshAttachment(attach[1], (await body(req)).id)); }
    else if (attach[2] === 'remove') json(res, 200, await engine.removeAttachment(attach[1], (await body(req)).id));
    else json(res, 201, await engine.addAttachment(attach[1], await body(req, ATTACH_LIMITS.bodyBytes), { actor }));
    return true;
  }
  const intakePage = url.pathname.match(/^\/api\/projects\/([^/]+)\/intake\/(draft|recommended|submit|suggest|finish|outside-move|outside-check|regenerate|spec-proposal)$/);
  if (intakePage && req.method === 'POST') {
    const input = await body(req), [, key, action] = intakePage;
    const done = action === 'draft' ? engine.draftIntake(key, input.questionId, { answer: input.answer, later: input.later === true,
      clear: input.clear === true })
      : action === 'recommended' ? engine.intakeAll(key, 'recommended')
      : action === 'finish' ? engine.finishIntake(key)
      : action === 'spec-proposal' ? engine.specProposal(key, input)
      : action === 'outside-move' ? engine.moveOutsideFile(key, input.id, { actor })
      : action === 'outside-check' ? engine.checkOutsideChanges(key).then(changed => ({ ...engine.intakeOf(key), outsideChanged: changed }))
      : action === 'regenerate' ? engine.regenerateIntakeRound(key)
      : action === 'submit' ? engine.submitIntake(key, { rest: input.rest })
      : engine.suggestIntake(key, input.questionId);
    const result = await done, clean = project => (project?.intake?.outsideReads ? { ...project, intake: { ...project.intake, outsideReads: outsideReadsView(project.intake) } } : project);      // 원본 경로는 응답에 내지 않는다
    json(res, 200, { project: clean(result), ...(result?.outsideChanged ? { outsideChanged: result.outsideChanged } : {}) });
    return true;
  }
  // 지우기와 프로젝트 중지(공개 주소에서도 된다): 시작 전이면 바로 지우고 실행 중이면 먼저 중지해야 한다.
  const projectDelete = url.pathname.match(/^\/api\/projects\/([^/]+)\/(delete-check|delete|stop)$/);
  if (projectDelete) {
    const [, key, action] = projectDelete;
    if (action === 'delete-check' && req.method === 'GET') {
      json(res, 200, engine.deletionCheck(key));
      return true;
    }
    if (action !== 'delete-check' && req.method === 'POST') {
      const input = await body(req);
      json(res, 200, action === 'stop' ? engine.stopProject(key) : await engine.deleteProject(key, { by: actor.channel, stopAuto: input?.stopAuto === true }));
      return true;
    }
  }
  const runDelete = url.pathname.match(/^\/api\/runs\/([^/]+)\/delete$/);
  if (runDelete && req.method === 'POST') {
    await body(req);
    json(res, 200, await engine.deleteRun(runDelete[1], { by: actor.channel }));
    return true;
  }
  // 현황창의 대화 이어받기(WO-16): 한 전달의 저장된 항목(after 뒤). 공개 주소에서도 되지만 도구 입력·출력은 빠진다.
  const deliveryStream = url.pathname.match(/^\/api\/deliveries\/([A-Za-z0-9-]{1,80})\/stream$/);
  if (deliveryStream && req.method === 'GET') {
    json(res, 200, engine.streamView(deliveryStream[1], { after: Math.max(0, Math.floor(Number(url.searchParams.get('after'))) || 0), actor }));
    return true;
  }
  // 프로젝트 활동 목록: 지금 무슨 일이 있었는지 시간순 한 줄씩(공개 주소에서도 되고, 회신 전문은 로컬에만 준다).
  const projectActivity = url.pathname.match(/^\/api\/projects\/([^/]+)\/activity$/);
  if (projectActivity && req.method === 'GET') {
    json(res, 200, engine.projectActivity(projectActivity[1], { actor, summaryOnly: url.searchParams.get('summary') === '1', since: Math.max(0, Number(url.searchParams.get('since')) || 0) }));
    return true;
  }
  // 방해금지 켜기·끄기(v2): 공개 주소에서도 된다. 켜기 전제(정책·폴더·세 역할)가 모자라면 400과 부족한 항목 목록(missing)을 돌려준다.
  const quietMode = url.pathname.match(/^\/api\/projects\/([^/]+)\/quiet-mode$/);
  if (quietMode && req.method === 'POST') {
    const input=await body(req);
    json(res,200,{quietMode:engine.setProjectQuietMode(quietMode[1],input.enabled)});return true;
  }
  // 자율 정책(방해금지 v2): 보기·고치기 모두 공개 주소에서도 된다. 값은 서버가 다시 검사하고, 방해금지 중 편집은 거절한다.
  const autonomy=url.pathname.match(/^\/api\/projects\/([^/]+)\/autonomy-policy$/);
  if(autonomy && req.method==='GET'){json(res,200,await engine.autonomyPolicyView(autonomy[1],{actor}));return true;}
  if(autonomy && req.method==='PUT'){const policyBody=await body(req);if(policyBody?.allowedCommands!==undefined||policyBody?.shell!==undefined||policyBody?.writeFolders!==undefined)requirePermission(actor,'widenPolicy');if(Array.isArray(policyBody?.readExclude)){const cur=engine.store.get('projects',autonomy[1])?.autonomyPolicy?.readExclude||[];if(cur.some(g=>!policyBody.readExclude.includes(g)))requirePermission(actor,'widenPolicy');}const saved=await engine.setAutonomyPolicy(autonomy[1],policyBody);json(res,200,{...saved,...await engine.autonomyPolicyView(autonomy[1],{actor})});return true;}
  // 방해금지 중 결정 기록(v2 §7): 열람은 공개 주소에서도 된다. 처리(resolve)는 방해금지가 꺼진 뒤에만 되고(켜져 있으면 409) 후보 생성까지만 한다.
  const quietList=url.pathname.match(/^\/api\/projects\/([^/]+)\/quiet-decisions$/);
  if(quietList && req.method==='GET'){const q=url.searchParams;
    json(res,200,engine.quietDecisionList(quietList[1],{generation:q.get('generation'),group:q.get('group'),cursor:q.get('cursor'),limit:q.get('limit')}));return true;}
  const quietNeeds=url.pathname.match(/^\/api\/projects\/([^/]+)\/quiet-decisions\/([^/]+)\/add-needs$/);
  if(quietNeeds && req.method==='POST'){await body(req);json(res,200,await engine.addNeedsAndRestart(quietNeeds[1],quietNeeds[2],{actor}));return true;}
  const quietResolve=url.pathname.match(/^\/api\/projects\/([^/]+)\/quiet-decisions\/([^/]+)\/resolve$/);
  if(quietResolve && req.method==='POST'){json(res,200,{decision:await engine.resolveQuietDecision(quietResolve[1],quietResolve[2],await body(req),{actor})});return true;}
  // 자동 진행(WO-14): 모드 전환·멈추기·이어서·예산. 공개 주소에서도 된다(멈추기는 늘 가능해야 한다). 값은 서버가 다시 검사한다.
  const projectAuto = url.pathname.match(/^\/api\/projects\/([^/]+)\/autopilot$/);
  if (projectAuto && req.method === 'POST') {
    const input = await body(req), by = actor.channel, key = projectAuto[1];
    check(['mode', 'stop', 'resume', 'budget', 'nightRun'].includes(input.action), m('srvother.route.checkAction'));
    check(input.action !== 'budget' || input.budget === null || (input.budget && typeof input.budget === 'object'), m('srvother.route.checkBudget'));
    const result = input.action === 'mode' ? engine.setAutopilotMode(key, input.mode, { by })
      : input.action === 'stop' ? engine.stopAutopilot(key, { by }) : input.action === 'resume' ? engine.resumeAutopilot(key, { by })
        : input.action === 'nightRun' ? engine.setAutopilotNightRun(key, input.enabled, { by })
        : engine.setAutopilotBudget(key, input.budget, { by });
    if (input.action === 'mode' && input.mode === 'auto') await engine.autopilotSafeDefaults(key,
      { by }).catch(() => false);      // 안전 명령 기본 세트를 명시한다(끈 항목은 그대로)
    json(res, 200, { autopilot: result });
    return true;
  }
  const projectPause = url.pathname.match(/^\/api\/projects\/([^/]+)\/(pause|resume)$/);
  if (projectPause && req.method === 'POST') {
    await body(req);
    json(res, 200, projectPause[2] === 'pause' ? engine.pauseProject(projectPause[1]) : engine.resumeProject(projectPause[1]));
    return true;
  }
  const runAction = url.pathname.match(/^\/api\/runs\/([^/]+)\/(resume|pause|stop|revise|manual|delegation|approvals|nudge)$/);
  if (runAction && req.method === 'POST') {
    const input = await body(req), [, key, action] = runAction;
    json(
      res,
      200,
      action === 'nudge'
        ? engine.configureNudge(key, input)
        : action === 'delegation'
        ? engine.delegation(key, input.enabled)
        : action === 'approvals'
        ? engine.askApprovals(key, input.enabled)
        : action === 'revise'
        ? (engine.clearAccessBlock(engine.run(key)), await engine.revise(key, input))      // 사람이 누른 수정·다시 시도는 명시적 재개: 연속 무진척을 비운다
        : action === 'manual'
        ? await localManual(engine,key,input)
        : (action === 'resume' && engine.clearAccessBlock(engine.run(key)), engine.change(key, action, { human: true }))
    );
    return true;
  }
  const reconcile = url.pathname.match(/^\/api\/deliveries\/([^/]+)\/reconcile$/);
  if (reconcile && req.method === 'POST') {
    const input = await body(req);
    json(res, 200, engine.reconcile(reconcile[1], input.decision, input.note));
    return true;
  }
  const recover = url.pathname.match(/^\/api\/deliveries\/([^/]+)\/recover$/);
  if (recover && req.method === 'POST') {
    await body(req);
    json(res, 200, await engine.recoverReply(recover[1]));
    return true;
  }
  return false;
}
