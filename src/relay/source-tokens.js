import fs from 'node:fs/promises';
import path from 'node:path';
import { check, hash, id, secret, uuid } from '../core/util.js';
import { checkPrivateDirectory, readPrivateFile, syncDirectory, writePrivateFile } from '../core/private-files.js';
import { isAllowedNow } from './sync-authorization.js';
import { m } from '../../public/i18n/index.js';

// Source creates one durable secret for each explicit grant revision. The caller
// must provide a current, synchronous consent/connection/share predicate.
export class SourceRelayTokens {
  constructor(directory, { isActive }) {
    check(path.isAbsolute(directory), m('srvdevices.relay.folderAbsolute'));
    this.directory=directory;this.isActive=isActive;
  }
  async getOrCreate(binding) {
    const {grantId,grantRevision,sourceNodeId,hubNodeId,projectId,joinRequestId}=binding;
    check([grantId,sourceNodeId,hubNodeId,projectId,joinRequestId].every(uuid)
      && Number.isSafeInteger(grantRevision)&&grantRevision>0,m('srvdevices.relay.checkSetup'));
    const fields={grantId,grantRevision,sourceNodeId,hubNodeId,projectId,joinRequestId};
    check(isAllowedNow(this.isActive(fields)),m('srvdevices.relay.denied'),403);
    await fs.mkdir(this.directory,{recursive:true,mode:0o700});
    await checkPrivateDirectory(this.directory);
    const file=path.join(this.directory,`${grantId}.${grantRevision}.json`);
    let contents;
    try {contents=await readPrivateFile(file,{maxBytes:4096});}
    catch(error){
      if(error.code!=='ENOENT')throw error;
      const temp=path.join(this.directory,`.relay-${id()}.json`);
      try {
        await writePrivateFile(temp,{...fields,token:secret()});
        try { await fs.link(temp,file);await syncDirectory(this.directory); }
        catch(error){if(error.code!=='EEXIST')throw error;}
      } finally {await fs.unlink(temp).catch(()=>{});}
      contents=await readPrivateFile(file,{maxBytes:4096});
    }
    const saved=JSON.parse(contents.text);
    check(Object.keys(fields).every(k=>saved[k]===fields[k])&&typeof saved.token==='string'
      && /^[A-Za-z0-9_-]{43}$/.test(saved.token),m('srvdevices.relay.savedMismatch'),409);
    check(isAllowedNow(this.isActive(fields)),m('srvdevices.relay.denied'),403);
    return {token:saved.token,tokenHash:hash(saved.token)};
  }
}
