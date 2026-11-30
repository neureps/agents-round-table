// 거절된 명령 때문에 멈춘 목표(방해금지 끔)를 사람이 다시 시도할 때의 처리. 권한 규칙은 바꾸지 않는다:
// ① 승인 필요로 남은 에이전트는 「상태 풀기」와 같은 확인을 거쳐 풀고(기록 남음), ② 다음 작업 지시 끝에만 무엇이 거절됐고 어떻게 실행할지 덧붙인다.
import { projectText } from '../core/reply-language.js';
import { clipWords } from '../../public/shared/clip-words.js';
export const COMMAND_CHARS = 80;
// 거절 목록(summarizeDenials)에서 보여 줄 명령 앞부분. Bash 거절이 없으면 null.
export const deniedCommand = denials => {
  const target = Array.isArray(denials) ? denials.find(item => item?.tool === 'Bash' && item.target)?.target : null;
  return target ? clipWords(target, COMMAND_CHARS) : null;
};
export const retryNote = (project, command) => projectText(project,
  `\n\n[다시 시도] 직전 명령이 거절됐습니다: 「${command}」. 명령은 한 번에 하나씩 실행하고, $ 확장과 ;·&&·| 로 묶는 것은 쓰지 마세요.`,
  `\n\n[Retry] The previous command was denied: "${command}". Run one command at a time, without $ expansions and without joining commands with ;, && or |.`);
// 사람이 누른 다시 시도·재개에서만 부른다. 풀 수 없으면(방해금지·진행 중 전달 등) 그대로 두고 이어지는 검사가 이유를 말한다.
export function releaseForRetry(engine, sessionIds) {
  for (const id of sessionIds.filter(Boolean)) {
    if (engine.store.get('sessions', id)?.state !== 'approval_required') continue;
    try { engine.clearApprovalState(id); } catch { /* 지금처럼 막힌 채로 둔다 */ }
  }
}
