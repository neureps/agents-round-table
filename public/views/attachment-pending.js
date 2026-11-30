// Mark reads synchronously, before file.text() yields, and always release on failure.
export async function withAttachmentRead(state, notify, task) {
  state.attachPending = (state.attachPending || 0) + 1;
  notify();
  try { return await task(); }
  finally { state.attachPending--; notify(); }
}
