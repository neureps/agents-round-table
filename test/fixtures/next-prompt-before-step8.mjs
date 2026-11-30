// 8번 이전의 nextPrompt(고정 사본): prompt-budget.js로 옮긴 뒤에도 출력이 바이트 단위로 같은지 비교하는 기준이다. 고치지 않는다.
import { check } from '../../src/core/util.js';
import { NEXT_GOALS } from '../../src/goals/autopilot/common.js';
import { TITLE_RULE } from '../../src/goals/plain-report.js';
export function oldNextPrompt(project, runs) {
  const intake = project.intake, spec = Object.entries(intake.spec || {}).filter(([key]) => intake.sources?.[key]?.lost !== true)
    .map(([key, value]) => `- ${key}: ${String(value)}`).join('\n') || '(없음)';
  // 요청이 상한을 넘지 않게 앱이 결정적으로 줄인다(결함 34와 같은 방식): 최근 목표 6개는 근거까지, 오래된 목표는 제목·상태만. 항목 장부도 끝난(verified·excluded·superseded) 항목은 제목·상태·짧은 설명만, 열린 항목은 설명을 남긴다.
  const cut = (value, n) => { const t = String(value ?? '');return t.length > n ? `${t.slice(0, n)}…` : t; };
  const recent = new Set([...runs].sort((a, b) => (a.createdAt || 0) - (b.createdAt || 0)).slice(-6).map(run => run.id));
  const evidence = runs.map(run => (recent.has(run.id) ? { id: run.id, version: run.version, title: run.goal, status: run.status, reason: run.reason,
    criteria: (run.criteria || []).map(c => ({ id: c.id, type: c.type, label: c.label, status: c.status, evidence: c.evidence?.at(-1) || null })) }
    : { id: run.id, version: run.version, title: cut(String(run.goal || '').split('\n')[0], 120), status: run.status, reason: cut(run.reason, 160), note: '오래된 목표: 근거는 앱에 있습니다(제목·상태만)' }));
  const closed = new Set(['verified', 'excluded', 'superseded']);
  const ledger = (project.continuation?.items || []).map(item => (closed.has(item.status)
    ? { id: item.id, title: cut(item.title, 120), status: item.status, runId: item.runId, description: cut(item.description, 200), reason: cut(item.reason, 200) }
    : { ...item, description: cut(item.description, 1500), verification: cut(JSON.stringify(item.verification ?? ''), 600), approval: undefined, reason: cut(item.reason, 600), exclusion: cut(JSON.stringify(item.exclusion ?? ''), 400) }));
  const body = ['당신은 이 프로젝트의 총괄입니다. 지금은 작업하지 말고 "남은 일이 있는지"만 판단합니다.',
    '규칙: 1) 확정된 사양과 끝난 목표를 보고, 사양의 목표가 모두 이루어졌으면 done을 true로 하고 reason에 한 줄로 이유를 적습니다.',
    `2) 더 할 일이 있으면 done을 false로 하고 다음 목표 1~${NEXT_GOALS}개를 goals에 줍니다(title 120자 이내, description 구체적인 한두 문장). 한 번에 안전하게 수정·검증 가능한 작은 작업이면 1개로, 큰 작업이면 30~60분 내 구현·검증 가능한 완결된 단위로 순서대로 분할합니다. 선택적으로 rationale, verifyCommand, files, autonomy, autonomyReason을 포함할 수 있습니다. 이미 끝났거나 실패한 목표를 반복하지 마세요.`,
    '3) 사양에 없는 새 범위를 만들지 않습니다. 접근 허용·권한·테스트 명령은 요청하지 않습니다.',
    '선택적 files는 경로가 확정된 새 소형 문서·로그(각 2MiB 이하)의 작업 폴더 상대경로만 제안합니다. 미정, 첨부 원문, 대형 모델 파일은 생략합니다.',
    '4) 답은 아래 형식의 JSON 블록 하나만 씁니다(설명 문장 없이).', '```json', 'goals의 각 title은 '+TITLE_RULE+'.', '{"done":false,"reason":"...","goals":[{"title":"...","description":"...","rationale":"...","verifyCommand":"npm test","files":["src/example.js"],"autonomy":"auto","autonomyReason":"..."}]}', '```',
    `확정된 사양:\n${spec}`, `작업 폴더: ${intake.folder}`, `현재 목표와 검증 근거:\n${JSON.stringify(evidence)}`,
    `항목별 상태(verified만 실행 검증 완료, skipped는 미완):\n${JSON.stringify(ledger)}`,
    ...(project.quietPlanNarrowed?.deferred?.length ? [`방해금지 중 일부만 먼저 진행하려고 미뤄 둔 후보(자동으로 다시 확인하지 않았고 사용자 몫입니다. 다음 목표를 정할 때 근거로만 보세요):\n${JSON.stringify(project.quietPlanNarrowed.deferred)}`] : []),
    `첨부 출처(완료 주장은 문서 기록이며 미재검증):\n${JSON.stringify(project.continuation?.documentRecords || intake.attachments || [])}`,
    '외부 실험 횟수·재시도 제한은 위 텍스트 계약을 보존합니다. 강제 적용은 검증된 외부 runner의 책임이며 일반 모델 호출 예산이 대신하지 않습니다.'].join('\n');
  check(body.length <= 240000, '완료 판단 근거가 요청 상한을 넘었습니다. 범위를 나눠 확인하세요.', 409);      // 위에서 줄인 뒤에도 넘으면(사양·첨부 자체가 큼) 그대로 알린다
  return body;
}
