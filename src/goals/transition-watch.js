// 표에 없거나 운영에서 타는지 확인할 목표 상태 전이의 기록(D41): 전이마다 한 줄씩 쌓지 않고 「from→to」당 한 줄(횟수·처음·마지막 시각·마지막 목표)로 모은다.
// 며칠 보고 타는 것은 전이 표(run-state.js)에 정식으로 올리고, 타지 않는 것만 오류로 막는다. 이 기록은 아무것도 막지 않는다.
export const transitionWatch = {
  recordTransition({ runId, from, to, listed }) {
    const id = `transition-watch:${from ?? '*'}→${to}`, now = this.now(), row = this.store.get('meta', id);
    this.store.put('meta', { id, kind: 'transition-watch', from, to, listed, count: (row?.count || 0) + 1, firstAt: row?.firstAt ?? now, lastAt: now, lastRunId: runId });
  },
  transitionWatch() { return this.store.where('meta', 'kind', 'transition-watch').map(({ from, to, listed, count, firstAt, lastAt, lastRunId }) => ({ from, to, listed, count, firstAt, lastAt, lastRunId })); }
};
