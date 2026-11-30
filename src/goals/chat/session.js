// 프로젝트마다 대화 전용 세션 하나(C4). 목표 작업용 총괄 세션과 사용권이 따로라서 대화와 결정 적용이 같은 에이전트에서 겹치지 않는다(D36·D37의 구조적 해결).
// 처음 대화할 때 만들고, 역할 구성(공급자·모델·추론 강도·인증 방식·작업 폴더·총괄 세션)이 바뀌면 다음 대화 때 새로 만든다. 읽기 전용이다.
import { hash } from '../../core/util.js';
import { readRootsOf } from '../quiet-policy.js';
import { isAppInterface } from '../../agents/providers/index.js';
import { seatName, projectText } from '../../core/reply-language.js';

const leadSessionOf = (engine, project) => engine.store.get('sessions', project.roles?.leadSessionId || project.intake?.lead?.sessionId || '');
// 결함 53: 지문에 총괄 세션의 instance를 넣지 않는다. 재연결·재시작 복귀로 instance가 바뀔 때마다 대화 전용 세션을 새로 만들던(한 프로젝트에 22개, 다른 프로젝트에 7개가 쌓임) 일을 막는다. 대화 세션은 자기 대화를 따로 가지므로 총괄의 instance와 무관하다.
export const fingerprintOf = lead => hash(JSON.stringify([lead.id, lead.provider, lead.model ?? null, lead.effort ?? null, lead.authMode ?? null, lead.cwd]));
export const legacyFingerprintOf = lead => hash(JSON.stringify([lead.id, lead.instance, lead.provider, lead.model ?? null, lead.effort ?? null, lead.authMode ?? null, lead.cwd]));      // 옛 지문(instance 포함): 같은 instance에서 만든 세션은 그대로 이어 쓴다
const sameFingerprint = (current, lead) => Boolean(current) && (current.fingerprint === fingerprintOf(lead) || current.fingerprint === legacyFingerprintOf(lead));

export const chatSession = {
  // 지금 역할 구성에 맞는 대화 전용 세션의 id(아직 없거나 구성이 바뀌었으면 null: 보내기 전에 ensureChatSession이 만든다).
  chatSessionIdFor(project) {
    const lead = leadSessionOf(this, project), current = project.chatSession;
    return lead && sameFingerprint(current, lead) && this.store.get('sessions', current.sessionId) ? current.sessionId : null;
  },
  // 지금 대화에 쓸 대화 전용 세션을 돌려준다(없거나 역할 구성이 바뀌었으면 만든다). 총괄 세션이 없으면 null.
  async ensureChatSession(projectId) {
    const project = this.store.get('projects', projectId), lead = project && leadSessionOf(this, project);
    if (!project || !lead || isAppInterface(lead)) return null;
    const fingerprint = fingerprintOf(lead), current = project.chatSession, existing = current && this.store.get('sessions', current.sessionId);
    if (existing && sameFingerprint(current, lead)) {
      if (current.fingerprint !== fingerprint) this.store.update('projects', projectId, p => { if (p.chatSession?.sessionId === current.sessionId) p.chatSession.fingerprint = fingerprint; });      // 옛 지문을 새 지문으로 고쳐 둔다
      return existing;
    }
    const created = await this.createSession({ provider: lead.provider, cwd: lead.cwd, mode: 'read-only', role: 'coordinator', authMode: lead.authMode, model: lead.model ?? undefined,
      effort: lead.effort ?? undefined, language: project.language, name: `${project.name || projectText(project, '프로젝트', 'Project')} · ${seatName(project, 'chat')}`,
      instructions: projectText(project, '사용자와 직접 대화하며 기록과 파일을 읽고 근거를 붙여 답합니다. 읽기 전용입니다.', 'Talk with the user directly, read records and files, and answer with evidence. This is read-only.') });
    this.store.update('sessions', created.id, session => { session.chatFor = projectId; });
    this.markCreatedFor(created.id, projectId);      // 프로젝트를 지우면 이 세션도 함께 지운다(project-delete가 createdFor로 모은다)
    this.store.update('projects', projectId, p => { p.chatSession = { sessionId: created.id, fingerprint, createdAt: this.now() }; });
    try { this.archiveReplacedChatSessions(); } catch { /* 보관 표시 실패는 대화를 막지 않는다(다음 시작 때 다시) */ }
    return this.store.get('sessions', created.id);
  },
  // 대화 총괄이 읽을 수 있는 곳: 작업 폴더(cwd)와, 읽기 폴더·프로젝트 기록 폴더(readRoots).
  chatReadScope(project, session) {
    const cwd = session?.cwd || project.intake?.folder || project.autonomyPolicy?.folder || null;
    const readRoots = [...readRootsOf(project, cwd)];
    if (this.dataDir) readRoots.push(`${this.dataDir}/projects/${project.id}`);
    return { cwd, readRoots };
  }
};
