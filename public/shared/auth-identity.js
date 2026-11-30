// A credential string alone can be reused after reauthentication; include the local authentication generation.
export const authIdentity = ui => JSON.stringify([ui.authGeneration || 0, ui.csrf ?? null]);
