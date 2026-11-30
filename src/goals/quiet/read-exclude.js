// 정책 readExclude: 방해금지 중 읽지 못하게 할 경로의 글로브 목록(읽기 폴더 안에서도). 봉인된 평가 세트처럼 「읽는 것 자체가 문제」인 자료를 막는다.
//   글로브: `**`(/ 포함 모든 글자) · `*`(/ 없는 글자) · `?`(글자 하나). 절대 경로로 시작하면 전체 경로에, 아니면 어느 폴더 아래의 이름·경로 끝부분에 맞춘다(`**/` 가 앞에 붙은 것과 같다).
//   경로가 맞으면 그 아래 전부가 제외된다. 비교는 심볼릭 링크를 푼 실경로와 쓴 경로 모두에 하고, 대소문자를 구분하지 않는다.
import { m } from '../../../public/i18n/index.js';

export const MAX_READ_EXCLUDE = 40, MAX_EXCLUDE_LENGTH = 300;
const GLOB_CHARS = /^[^\u0000-\u001f\u007f\\]+$/u;
// 거절: 한국어 문장(error)과 그 키(errorMsg)를 함께 돌려준다.
const refuse = msg => ({ error: String(msg), errorMsg: msg });
export function normalizeReadExclude(value) {
  if (!Array.isArray(value) || value.length > MAX_READ_EXCLUDE) return refuse(m('srvquiet.exclude.list', MAX_READ_EXCLUDE));
  const out = [];
  for (const given of value) {
    if (typeof given !== 'string') return refuse(m('srvquiet.exclude.text'));
    const text = given.trim();
    if (!text || text.length > MAX_EXCLUDE_LENGTH || !GLOB_CHARS.test(text)) return refuse(m('srvquiet.exclude.check', text.slice(0, 60)));
    if (/(^|\/)\.\.(\/|$)/.test(text)) return refuse(m('srvquiet.exclude.dotdot', text.slice(0, 60)));
    if (!out.includes(text)) out.push(text);
  }
  return { value: out };
}
const escape = ch => ch.replace(/[.+^${}()|[\]\\]/g, '\\$&');
function globRegex(glob) {
  let body = '';
  for (let i = 0; i < glob.length; i++) {
    const ch = glob[i];
    if (ch === '*') { if (glob[i + 1] === '*') { i++; if (glob[i + 1] === '/') { body += '(?:.*/)?'; i++; } else body += '.*'; } else body += '[^/]*'; }
    else if (ch === '?') body += '[^/]';
    else body += escape(ch);
  }
  return new RegExp(`^${glob.startsWith('/') ? '' : '(?:.*/)?'}${body.replace(/\/$/, '')}$`, 'i');
}
export const compileReadExclude = list => (Array.isArray(list) ? list : []).filter(g => typeof g === 'string' && g).map(globRegex);
// 경로(절대)나 그 위쪽 폴더 어느 하나가 맞으면 제외된 것이다.
export function isReadExcluded(abs, matchers) {
  if (!matchers?.length || typeof abs !== 'string' || !abs) return false;
  const parts = abs.split('/');
  for (let i = 1; i <= parts.length; i++) { const prefix = parts.slice(0, i).join('/') || '/'; if (matchers.some(re => re.test(prefix))) return true; }
  return false;
}
