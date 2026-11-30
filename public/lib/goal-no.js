// 목표 번호(run.seq): 프로젝트 안에서 만든 순서로 고정된 번호. 목록·목표 화면·홈 카드가 같은 형식을 쓴다.
export const goalNo = run => (run?.seq ? `${run.seq}. ` : '');
