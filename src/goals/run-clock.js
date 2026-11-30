// 목표의 시간 계산 한 곳: 경과 시간, 일시정지(제외) 구간, 한도 도달 시각.
// 일시정지·정지·복구로 멈춘 시간은 목표의 시간 한도에 세지 않는다. 열린 구간은 `pausedAt`에서 시작하고(최대 하나), 닫힌 구간의 합은 `pausedMs`에 있다.
// 아래 순수 함수는 목표와 시각만 받는다(저장하지 않는다). `runClock`은 같은 이름의 Engine 메서드를 순수 함수 위에 얹은 얇은 연결이다.

// 열린 제외 구간의 시작 시각(없으면 null). 이전 버전이 저장한 목표는 store.recover가 시작할 때 pausedAt을 채운다.
export const pausedSince = run => run.pausedAt || null;
// 시작 전 목표는 시간이 흐르지 않으므로 구간을 열지 않는다. 이미 열려 있으면 그 시작 시각을 유지한다. 돌려주는 값: 새 pausedAt(바꾸지 않으면 undefined).
export const openedPauseAt = (run, now) => (run.startedAt !== null ? (pausedSince(run) ?? now) : undefined);
// 목표가 지금(또는 열린 구간이 시작한 시각)까지 쓴 시간.
// 사용자를 기다린 시간(userWaitMs와 열려 있는 waitSince 구간)도 뺀다: 실제로 에이전트가 일한 시간만 센다.
export const elapsedMs = (run, now) => {
  const end = pausedSince(run) ?? now, openWait = run.waitSince != null ? Math.max(0, end - run.waitSince) : 0;
  const folder = (run.folderWaitMs || 0) + (run.folderWaitSince != null ? Math.max(0, end - run.folderWaitSince) : 0);      // 같은 폴더의 다른 목표를 기다린 시간(따로 잰다)
  return end - run.startedAt - (run.pausedMs || 0) - (run.userWaitMs || 0) - openWait - folder;
};
// 열린 구간을 닫을 때 더할 길이.
export const pauseDelta = (run, now) => { const since = pausedSince(run);return since ? Math.max(0, now - since) : 0; };
// 한도에 도달한 목표의 시간이 멈춘 시각: 이미 열린 구간이 있으면 그대로 두고(undefined), 없으면 at(없으면 now)을 시작 시각과 now 사이로 맞춘다.
export const limitPausedAt = (run, at, now) => (run.status !== 'limit_reached' || run.startedAt === null || run.pausedAt ? undefined : Math.min(now, Math.max(run.startedAt, at)));

export const runClock = {
  pausedSince(run) { return pausedSince(run); },
  openPause(run) { const at = openedPauseAt(run, this.now());if (at !== undefined) run.pausedAt = at; },      // 시작 전 목표는 시간이 흐르지 않는다
  elapsed(run) { return elapsedMs(run, this.now()); },
  // 열린 제외 구간을 닫아 pausedMs에 더하고 리마인드를 같은 길이만큼 미룬다.
  closeInterval(run) {
    const delta = pauseDelta(run, this.now());
    if (run.waitSince != null && run.pausedAt != null) { run.userWaitMs = (run.userWaitMs || 0) + Math.max(0, run.pausedAt - run.waitSince);run.waitSince = this.now(); }      // 멈추기 전의 사용자 대기는 더하고, 멈춘 뒤 이어지는 대기는 지금부터 다시 센다
    if (run.folderWaitSince != null && run.pausedAt != null) { run.folderWaitMs = (run.folderWaitMs || 0) + Math.max(0, run.pausedAt - run.folderWaitSince);run.folderWaitSince = this.now(); }
    run.pausedMs = (run.pausedMs || 0) + delta;
    run.pausedAt = null;
    if (delta && run.nudge) {
      run.nudge.expiresAt += delta;
      run.nudge.nextDue += delta;
    }
  },
  // 한도에 도달한 시점부터 그 목표의 시간은 흐르지 않는다: 도달한 목표에 제외 구간이 없으면 도달 시각에 연다.
  // 지금 도달하는 곳은 at에 지금 시각을 넘긴다(정확). at이 없으면(tick 안전망, 옛 데이터의 늘리기) 마지막 run.limit 이벤트(늘리기 이벤트보다 늦은 것),
  // 없으면 그 목표의 마지막 전달이 끝난 시각, 그것도 없으면 지금으로 추정한다.
  limitPause(run, at) {
    if (run.status !== 'limit_reached' || run.startedAt === null || run.pausedAt) return;
    if (at === undefined) {
      const extendedAt = this.store.lastEventAt('run.extended', run.id) ?? 0, limitAt = this.store.lastEventAt('run.limit', run.id);
      const finished = Math.max(0, ...this.store.where('deliveries', 'runId', run.id).map(d => d.finishedAt || 0));
      at = limitAt !== null && limitAt > extendedAt ? limitAt : finished > extendedAt ? finished : this.now();
    }
    run.pausedAt = limitPausedAt(run, at, this.now());
  },
  // 저장하지 않고 도달 시각 기준 경과 시간을 계산한다(결정함 카드가 extend와 같은 판정을 하도록).
  limitElapsed(run) {
    const copy = { ...run };
    this.limitPause(copy);
    return this.elapsed(copy);
  }
};
