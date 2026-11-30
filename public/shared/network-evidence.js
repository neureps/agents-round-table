// A tool attempt and an agent's written claim are different evidence.
export const sshCommandSeen = commands => Array.isArray(commands) && commands.some(command => /(^|\s)ssh(\s|$)/.test(String(command)));
export const NETWORK_BLOCKED = /Operation not permitted|EPERM/i;
export function networkEvidence(delivery) {
  const sshAttempted = sshCommandSeen(delivery?.commandLog);
  const toolBlocked = sshAttempted && NETWORK_BLOCKED.test(`${delivery?.reason ?? ''}\n${delivery?.diagnostic ?? ''}`);
  return { sshAttempted, toolBlocked, agentClaim: sshAttempted && !toolBlocked && NETWORK_BLOCKED.test(String(delivery?.result ?? '')) };
}
