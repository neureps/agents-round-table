// Cloudflare Access로 들어온 사용자의 로그인(공개 주소): 서버가 Access 토큰을 검증해 세션을 만든다. 본문도 자격 입력도 없다.
// 화면 모듈(login.js)이 부르며, 응답에 따라 보여 줄 문구만 정한다(DOM을 다루지 않는다).
import { t } from '../i18n/index.js';
export async function accessLogin(fetchImpl = fetch) {
  let response;
  try {
    response = await fetchImpl('/api/access/login', { method: 'POST' });
  } catch {
    return { ok: false, message: t('quiet.login.offline') };
  }
  if (response.ok) return { ok: true };
  if (response.status === 401) return { ok: false, message: t('quiet.login.denied') };
  return { ok: false, message: t('quiet.login.failed') };
}
