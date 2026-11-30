// Authorization ports are synchronous. A promise is never proof of permission.
// Consume rejected promises as well, so a miswired async port cannot crash later.
export function isAllowedNow(result) {
  if (result && (typeof result === 'object' || typeof result === 'function') && typeof result.then === 'function') {
    Promise.resolve(result).catch(() => {});
    return false;
  }
  return result === true;
}
