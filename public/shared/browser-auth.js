// Only the initial auth check may obtain a direct-local browser session.
export async function authenticateBrowser({ api, location, token, isCurrent = () => true }) {
  try {
    return await api('/auth');
  } catch (error) {
    if (!isCurrent()) return null;
    if (error.status !== 401) throw error;
    if (token) return api('/bootstrap', { token });
    if (location.protocol === 'http:' && location.hostname === '127.0.0.1') return api('/local-session', {});
    throw error;
  }
}
