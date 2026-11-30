// 영어 화면 시험 도우미: 같은 화면 조각을 한국어와 영어로 그려, 영어에서 보이는 글과 속성(title·aria-label·placeholder)에 한글이 남지 않는지 본다.
// 자료(이름·목표 글 등)는 ASCII로 만든다. 사용: assertEnglish(() => [render...].join('\n'), /한국어에서 보여야 하는 말/);
import assert from 'node:assert/strict';
import { setLocale } from '../../public/i18n/index.js';

const HANGUL = /[가-힣]/;
export const koreanLeft = html => [...new Set([...String(html).split(/<[^>]*>/), ...[...String(html).matchAll(/(?:aria-label|title|placeholder|alt)="([^"]*)"/g)].map(m => m[1])].filter(part => HANGUL.test(part)))];
export function assertEnglish(render, korean) {
  if (korean) assert.match(String(render()), korean, 'the Korean screen is drawn');
  setLocale('en');
  try { assert.deepEqual(koreanLeft(render()), []); } finally { setLocale('ko'); }
}
