// Only an exact current coordinator delivery can hide a human decision.
export function pendingDecision(run, deliveries = []) {
  if(!run || !['awaiting_user','evaluating','pausing'].includes(run.status))return null;
  const notice=run.decisionNotice;
  if(notice && notice.status!=='pending')return null;
  const id=notice?.deliveryId;
  if(notice && !id)return null; // A failed enqueue leaves a pending notice without a delivery.
  return deliveries.find(d=>d.runId===run.id && d.version===run.version && d.kind==='decision'
    && (!id || d.id===id)
    && (['queued','claimed','running'].includes(d.status) || (id && d.status==='succeeded' && d.evaluated!==true && d.evaluated!==1))) || null;
}
