import { check } from '../core/util.js';
import { operationDigest } from './operation-digest.js';
import { m } from '../../public/i18n/index.js';

// Source holds only short-lived verification metadata, never a packet body.
export class ReviewCache {
  constructor({now=Date.now,limit=30}={}) {this.now=now;this.limit=limit;this.entries=new Map();}
  prune() {for(const [key,row] of this.entries)if(row.expiresAt<=this.now())this.entries.delete(key);}
  issue(packet) {
    this.prune();const {packetHash,...signed}=packet||{};
    check(typeof packetHash==='string'&&operationDigest(signed)===packetHash&&typeof signed.stamp==='string'
      &&Number.isSafeInteger(signed.expiresAt)&&signed.expiresAt>this.now()&&signed.expiresAt<=this.now()+300000,
      m('srvdevices.relay.checkReviewData'),409);
    check(this.entries.size<this.limit&&!this.entries.has(signed.stamp),m('srvdevices.relay.cacheLimit'),409);
    const row={stamp:signed.stamp,packetHash,sourceHash:signed.sourceHash,expiresAt:signed.expiresAt,
      sourceNodeId:signed.sourceNodeId,hubNodeId:signed.hubNodeId,projectId:signed.projectId,grantId:signed.grantId,
      grantRevision:signed.grantRevision,joinRequestId:signed.joinRequestId,publicAudience:signed.publicAudience,deliveryId:signed.deliveryId,
      runId:signed.runId,criterionId:signed.criterion?.id,decisionVersion:signed.decisionVersion};
    this.entries.set(row.stamp,row);return {stamp:row.stamp,packetHash};
  }
  consume(payload,currentSourceHash) {
    this.prune();const row=this.entries.get(payload?.reviewStamp);
    if(row&&row.sourceHash!==currentSourceHash){this.entries.delete(row.stamp);return false;}
    const valid=row&&row.packetHash===payload.packetHash&&row.sourceHash===currentSourceHash
      &&row.sourceNodeId===payload.sourceNodeId&&row.hubNodeId===payload.hubNodeId&&row.projectId===payload.projectId
      &&row.grantId===payload.grantId&&row.grantRevision===payload.grantRevision&&row.joinRequestId===payload.joinRequestId
      &&row.publicAudience===payload.publicAudience
      &&row.deliveryId===payload.seen&&row.runId===payload.runId&&row.criterionId===payload.criterionId
      &&row.decisionVersion===payload.decisionVersion;
    if(valid)this.entries.delete(row.stamp);
    return Boolean(valid);
  }
  close(stamp) {return this.entries.delete(stamp);}
  clearGrant(grantId) {for(const [key,row] of this.entries)if(row.grantId===grantId)this.entries.delete(key);}
  clear() {this.entries.clear();}
}
