// 터미널 글(doctor·CLI·설정 파일 경고)의 언어: ROUNDTABLE_LANG(ko|en)이 먼저이고, 없으면 시스템 로케일이 ko로 시작하면 한국어, 아니면 영어다(docs/I18N.md 4절).
export function systemLocale(env = process.env, fallback = () => Intl.DateTimeFormat().resolvedOptions().locale) {
  const named = env.LC_ALL || env.LC_MESSAGES || env.LANG || '';
  return named && !/^(C|POSIX)(\.|$)/.test(named) ? named : fallback();
}
export function terminalLanguage(env = process.env, fallback) {
  if (env.ROUNDTABLE_LANG === 'ko' || env.ROUNDTABLE_LANG === 'en') return env.ROUNDTABLE_LANG;
  return String(systemLocale(env, fallback)).toLowerCase().startsWith('ko') ? 'ko' : 'en';
}
