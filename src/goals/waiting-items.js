// 기다리는 항목 장부(구조 개선 3번, 1단계 = 읽기 전용 통합 조회): 사람이 누르거나 답하길 기다리는 일(대화 지시·접근 요청 카드·적용하지 못한 지시·열린 결정)을 한 모양으로 읽는다.
// 쓰기는 아직 옛 저장소(`meta`의 chat-action 행, 결정함 항목)가 그대로 한다. 이 모듈은 읽기만 하고 데이터 형식을 바꾸지 않는다.
//   type: decision(결정함 열린 항목) · access(접근 요청 카드) · chat_action(그 밖의 대화 지시) · chat_failed(적용하지 못한 수정·목표 시작 지시)
//   state: open(누르거나 답할 차례) · clicked(눌렀고 적용 대기) · waiting(조건을 기다리는 중, 예: 앞 목표가 끝나길) — resolved·cancelled는 장부에 올리지 않는다.
const CHAT_ACTION = 'chat-action';

export const chatActionRows = (engine, projectId = null) => engine.store.where('meta', 'kind', CHAT_ACTION).filter(row => !projectId || row.projectId === projectId);

// 대화로 맡긴 새 목표·수정이 진행 중 목표를 기다리는 중인가(결함 51): 있으면 자동 진행은 「남은 일 없음」으로 쉬지 않는다.
export const startWaiting = (engine, projectId) => engine.store.where('meta', 'kind', CHAT_ACTION).some(row => row.projectId === projectId && ['start_goal', 'fix_goal'].includes(row.type) && row.status === 'waiting');

// 적용하지 못한 사용자 지시(수정·목표 시작): 조용히 버리지 않는다. 같은 내용을 뒤에 이미 한 목표가 있으면 끝난 것이다.
export const failedChatActions = (engine, projectId) => engine.store.where('meta', 'kind', CHAT_ACTION)
  .filter(row => row.status === 'refused' && !row.dismissed && ['fix_goal', 'start_goal'].includes(row.type) && (!projectId || row.projectId === projectId) && !engine.chatActionAlreadyDone(row));

const typeOfRow = row => (row.type === 'request_access' ? 'access' : 'chat_action');
const stateOfRow = row => (row.status === 'pending_click' ? 'open' : row.status === 'waiting' ? 'waiting' : row.status === 'pending' && row.clicked ? 'clicked' : null);

// 한 프로젝트의 기다리는 항목 전체. actor는 결정함과 같은 기준(누른 쪽에서 답할 수 있는 항목만).
export function waitingItems(engine, projectId, { actor } = {}) {
  const items = [];
  for (const row of chatActionRows(engine, projectId)) {
    const state = stateOfRow(row);
    if (state) items.push({ id: row.id, projectId, type: typeOfRow(row), state, source: { kind: CHAT_ACTION, id: row.id }, summary: row.summary || '', createdAt: row.at ?? null, surfaces: ['chat'] });
  }
  for (const row of failedChatActions(engine, projectId))
    items.push({ id: `chatfail:${row.id}`, projectId, type: 'chat_failed', state: 'open', source: { kind: CHAT_ACTION, id: row.id }, summary: row.summary || '', createdAt: row.at ?? null, surfaces: ['inbox'] });
  for (const item of engine.chatOpenItems(projectId, actor))
    items.push({ id: item.id, projectId, type: 'decision', state: 'open', source: { kind: 'decision', id: item.id }, summary: item.title || item.summary || '', createdAt: null, surfaces: ['inbox', 'chat'] });
  return items;
}

// 같은 접근을 다시 요청해도 열린 카드는 한 장(3번 2단계): 프로젝트 안에서 같은 필요 목록(종류·값, 순서 무관)의 열린(pending_click) 접근 요청 카드를 찾는다. 키는 행에 `dedupeKey`로 덧붙인다(형식 변경 없음, 없는 행은 키가 없는 것이다).
export const accessDedupeKey = needs => JSON.stringify((Array.isArray(needs) ? needs : []).map(n => [String(n?.kind ?? ''), String(n?.value ?? '')]).sort());
export const openAccessCard = (engine, projectId, key) => chatActionRows(engine, projectId).find(row => row.type === 'request_access' && row.status === 'pending_click' && row.dedupeKey === key) || null;
