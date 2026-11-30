// DB가 이미 닫힌 뒤(종료·재기동 중) 늦게 도는 비동기 작업이 던지는 「database is not open」은 데이터를 바꾸지 못한 실패라 무결성에 위험이 없다.
// 그것만 기록하고 넘기고, 다른 미처리 오류는 지금처럼 프로세스를 끝낸다(조용히 삼키지 않는다).
export const isClosedDbError = error => error?.code === 'ERR_INVALID_STATE' && /database is not open/i.test(String(error?.message ?? ''));
export function installClosedDbGuard(proc = process, log = line => console.error(line)) {
  let noted = 0;
  const note = (where, error) => { if (noted++ < 5) log(`[닫힌 DB 무시] ${where}: ${String(error?.message).slice(0, 120)}`); };
  const onRejection = reason => { if (isClosedDbError(reason)) return note('unhandledRejection', reason); throw reason; };
  const onException = error => { if (isClosedDbError(error)) return note('uncaughtException', error); throw error; };
  proc.on('unhandledRejection', onRejection);
  proc.on('uncaughtException', onException);
  return { onRejection, onException, count: () => noted };
}
