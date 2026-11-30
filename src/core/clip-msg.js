// 잘라 쓰는 문장도 화면 언어로 읽히게 한다(docs/I18N.md 3절). 한국어로 푼 글을 앞에서 자른 값이면 「자르는 키」로 감싼다:
// 한국어는 원래와 글자까지 같고, 다른 언어는 번역한 뒤 그 언어의 길이로 자른다. 가린 비밀 값이 있거나 다듬어 달라진 글은 키를 붙이지 않는다.
import { m, render, isMsg } from '../../public/i18n/index.js';
import { maskSecrets } from './diagnostics.js';

export function clipKeep(value, msg) {
  const text = String(value ?? '');
  if (!isMsg(msg)) return text;
  const full = render(msg, 'ko');
  if (full === text) return msg;
  if (text && full.length > text.length && full.startsWith(text) && maskSecrets(full) === full) return m('srvcards.clipTo', text.length, msg);
  return text;
}
