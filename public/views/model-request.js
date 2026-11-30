// Only the still-open form and its exact authentication/folder/selection context may accept a reply.
export const modelRequestContext = setup => JSON.stringify([setup?.folder || '', setup?.kind || '', setup?.kind === 'existing' ? setup.sessionId : '', setup?.provider || '']);
export function acceptsModelReply(request, current) {
  return request.generation === current.generation && current.view === 'intake' && request.projectId === current.projectId
    && request.identity === current.identity && request.context === modelRequestContext(current.setup);
}
export function acceptsRolesModelReply(request, current) {
  return current.open && request.generation === current.generation && request.projectId === current.projectId
    && request.identity === current.identity && request.context === current.context;
}
