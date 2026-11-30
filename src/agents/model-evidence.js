// A snapshot belongs to one delivery; never reconstruct old records from a current session.
export function requestedModel(session) {
  const controlled = session.interface !== 'app' || session.connection === 'app-server';
  return { provider: session.provider, controlled, model: controlled ? session.model ?? null : null,
    effort: controlled ? session.effort ?? null : null };
}
