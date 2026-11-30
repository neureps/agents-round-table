// 화면 언어(docs/I18N.md). 문장은 ko/·en/ 카탈로그에 두고 화면은 t('키', 값…)로 가져온다. 없는 키는 한국어, 그것도 없으면 키를 보인다.
import ko from './ko/index.js';
import en from './en/index.js';

export const CATALOGS = Object.freeze({ ko, en });
const known = value => value === 'ko' || value === 'en';
const KEPT = 'roundtable-lang';
// 화면 언어: ① 주소의 ?lang=ko|en(그 탭에서 기억) ② 설정에서 고른 값(이 브라우저에 저장) ③ 브라우저 언어(ko로 시작하면 한국어, 아니면 영어). 서버·시험은 한국어.
const stored = storage => { try { const value = storage().getItem(KEPT); return known(value) ? value : null; } catch { return null; } };
export function detectLocale({ search = '', tab = null, saved = null, languages = [] } = {}) {
  let asked = null;
  try { asked = new URLSearchParams(search).get('lang'); } catch {}
  if (known(asked)) return asked;
  if (known(tab)) return tab;
  if (known(saved)) return saved;
  return String(languages[0] || '').toLowerCase().startsWith('ko') || !languages[0] ? 'ko' : 'en';
}
function detect() {
  if (typeof location === 'undefined') return 'ko';      // 서버·시험
  let asked = null;
  try { asked = new URLSearchParams(location.search).get('lang'); if (known(asked)) sessionStorage.setItem(KEPT, asked); } catch {}
  const browser = globalThis.navigator;
  return detectLocale({ search: location.search, tab: stored(() => sessionStorage), saved: stored(() => localStorage), languages: browser?.languages?.length ? browser.languages : [browser?.language].filter(Boolean) });
}
// 설정 화면: 'auto'는 브라우저 언어를 따른다. 고르면 주소와 탭의 임시 값을 지우고 화면을 다시 연다.
export const chosenLocale = () => stored(() => localStorage) ?? 'auto';
export function chooseLocale(value) {
  const url = keepLocale(value);
  location.assign(url);
}
// 고른 값을 저장하고 탭의 임시 값과 주소의 ?lang=을 지운 주소를 돌려준다(주소 값이 저장값보다 앞서므로 지워야 고른 값이 쓰인다).
export function keepLocale(value) {
  try { sessionStorage.removeItem(KEPT); } catch {}
  try { if (known(value)) localStorage.setItem(KEPT, value); else localStorage.removeItem(KEPT); } catch {}
  const url = new URL(location.href);
  url.searchParams.delete('lang');
  return url.href;
}
let locale = detect();
export const currentLocale = () => locale;
export const setLocale = next => { locale = known(next) ? next : 'ko'; };
export const dateLocale = () => (locale === 'en' ? 'en-US' : 'ko-KR');
// 값: 문자열({0}·{1} 자리) 또는 함수(조사·복수형처럼 조립 규칙이 필요한 곳).
function format(lang, key, args) {
  const value = CATALOGS[lang][key] ?? CATALOGS.ko[key];
  if (value === undefined) return key;
  return typeof value === 'function' ? value(...args) : value.replace(/\{(\d+)\}/g, (_, i) => String(args[i] ?? ''));
}
export const t = (key, ...args) => format(locale, key, args);
// 서버가 보내는 「키 + 값」(docs/I18N.md 3절). m()의 결과는 JSON으로는 { k, a }이고, 글자로 쓰면 한국어 문장이다. 값이 다시 m()이면 같은 언어로 풀어 넣는다.
export const isMsg = value => Boolean(value) && typeof value === 'object' && typeof value.k === 'string' && Array.isArray(value.a);
// 영어에서 「Internal error …」 한 문장으로만 보이는 개발자용 단언문인가: 자세한 문장은 서버 기록에 남겨야 한다.
export const isInternalMsg = msg => isMsg(msg) && render(msg, 'en').startsWith('Internal error');
export const render = (msg, lang = locale) => format(lang, msg.k, msg.a.map(arg => (isMsg(arg) ? render(arg, lang) : arg)));
export function m(key, ...args) {
  const msg = { k: key, a: args };
  Object.defineProperty(msg, 'toString', { value: () => render(msg, 'ko') });
  return msg;
}
// 행에 문장과 키를 함께 적는다: row[field]는 한국어 문장, row[field + 'Msg']는 키와 값.
export function setMsg(row, field, msg) {
  row[field] = String(msg);
  row[`${field}Msg`] = msg;
  return row;
}
// 화면: 키를 한국어로 풀었을 때 옆 문자열과 같을 때만 지금 언어로 보인다. 문장만 바꾸고 키를 지우지 않은 행에서 지난 문장이 보이지 않는다.
export function localized(text, msg) {
  if (locale === 'ko' || !isMsg(msg) || !(msg.k in CATALOGS.ko)) return text;
  return render(msg, 'ko') === String(text) ? render(msg) : text;
}
// index.html의 고정 문구: data-i18n="키"는 글자, data-i18n-attr="속성:키;속성:키"는 속성. 한국어는 HTML에 적힌 그대로라 바꾸지 않는다.
export function applyStaticText(root = document) {
  document.documentElement.lang = locale;
  if (locale === 'ko') return;
  for (const el of root.querySelectorAll('[data-i18n]')) el.textContent = t(el.dataset.i18n);
  for (const el of root.querySelectorAll('[data-i18n-attr]')) {
    for (const pair of el.dataset.i18nAttr.split(';')) {
      const [name, key] = pair.split(':');
      if (name && key) el.setAttribute(name.trim(), t(key.trim()));
    }
  }
}
