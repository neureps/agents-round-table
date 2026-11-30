// 접수 요청 ID와 첨부 목록만 탭 안에 보존한다. 파일 본문은 브라우저 저장소에 남기지 않는다.
import { ui } from '../ui.js';
import { currentLocale } from '../i18n/index.js';
const KEY = 'roundtable-intake-request';
export function previousUpload(name, used) {
  try {
    const saved = JSON.parse(sessionStorage.getItem(KEY) || 'null');
    return JSON.parse(saved?.signature || '{}').uploads?.find(u => u.name === name && !used.has(u.id))?.id;
  } catch { return null; }
}
export function intakeRequest(text, items) {
  const uploads = items.map(item => ({ id: item.key, name: item.name })), signature = JSON.stringify({ text, uploads });
  let saved = ui.intakeRequest;
  try { saved ??= JSON.parse(sessionStorage.getItem(KEY) || 'null'); } catch {}
  if (saved?.signature !== signature) saved = { signature, id: crypto.randomUUID() };
  ui.intakeRequest = saved;
  sessionStorage.setItem(KEY, JSON.stringify(saved));      // 실패하면 발송 전 멈춘다: 응답 유실 뒤 중복 프로젝트 방지
  return { requirement: text, uploads, requestId: saved.id, ...(currentLocale() === 'en' ? { currentLocale: 'en' } : {}) };
}
export function clearIntakeRequest() {
  ui.intakeRequest = null;
  sessionStorage.removeItem(KEY);
}
