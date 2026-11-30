// 방해금지 v2: 막힌 사유 분류기. 결정 루프(접근 대안 찾기)와 보호 조건 tick(같은 실패 세기)이 같은 분류를 쓴다.
// 한글·영문 권한 표현을 모두 본다. 접근 부족으로 막힌 목표는 결정 루프가 대안을 찾는다.
const ACCESS = /접근|권한|허가|허락|거절|거부|승인|차단|막혀|permission|denied|not allowed|not permitted|forbidden|unauthori[sz]ed|access|sandbox|approval|read-only|requires? (?:approval|permission)/i;
export const accessBlockedReason = reason => ACCESS.test(String(reason ?? ''));
export const failureCategory = reason => {
  const t = String(reason ?? '');
  if (accessBlockedReason(t) && !/연결 테스트|connection test/i.test(t)) return 'access';
  if (/연결|세션|native|UUID|disconnected|재연결|connect/i.test(t)) return 'connection';
  if (/진척 없음|no progress/i.test(t)) return 'no_progress';
  if (/형식|JSON|파싱|parse/i.test(t)) return 'format';
  if (/시간|한도|상한|limit|timeout/i.test(t)) return 'limit';
  return 'other';
};

// 사유 종류를 목표에 함께 저장한다: reasonKind(분류)와 reasonKindFor(그 분류가 붙은 사유 글). 사유 글이 나중에 바뀌면 reasonKindFor가 달라져 저장된 분류를 쓰지 않는다.
export const REASON_KINDS = Object.freeze(['access', 'connection', 'no_progress', 'format', 'limit', 'other']);
export function setReason(run, reason, kind) {
  run.reason = reason;
  if (REASON_KINDS.includes(kind)) { run.reasonKind = kind;run.reasonKindFor = reason; }
  else { delete run.reasonKind;delete run.reasonKindFor; }
  return run;
}
const storedKind = run => (run?.reasonKind && run.reasonKindFor === run.reason && REASON_KINDS.includes(run.reasonKind) ? run.reasonKind : null);
// 목표의 사유 종류: 저장된 분류가 지금 사유에 붙은 것이면 그것을, 없거나 옛 기록이면 사유 글로 판정한다(지금의 문자열 분류).
export const reasonKindOf = run => storedKind(run) ?? failureCategory(run?.reason);
// 접근·권한 부족으로 막혔는가(저장된 분류가 있으면 그것을 먼저 본다).
export const accessBlockedOf = run => { const kind = storedKind(run);return kind ? kind === 'access' : accessBlockedReason(run?.reason); };
// 아직 통과하지 못한 조건이 모두 사용자가 직접 정한 수동 확인인가(서버가 기본으로 만든 결과 확인 system_*은 제외)
export const manualOnlyRemaining = run => {
  const open = (run.criteria || []).filter(c => c.status !== 'passed');
  return open.length > 0 && open.every(c => c.type === 'manual' && !String(c.origin?.kind || '').startsWith('system_'));
};
// 목표의 방해금지 집계(같은 실패·불확실 전달·도구 거절)는 방해금지 기간(generation)마다 0부터 센다(D16). 다른 기간의 값이 남아 있으면 지운다.
export const scopeRunCounts = (run, generation) => {
  if (run.quietCountsGen === generation) return run;
  run.quietFailures = {};run.quietUncertain = 0;run.quietDenied = {};run.quietCountsGen = generation;
  return run;
};
