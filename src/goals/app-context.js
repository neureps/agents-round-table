// 앱이 목표 본문 끝에 붙이는 맥락 블록(goalAccessContext)의 머리말. 영어 프로젝트는 영어 머리말이다. 떼어 낼 때는 둘 다 알아본다.
export const APP_CONTEXT_HEAD = Object.freeze({ ko: '[앱이 붙인 맥락 — 이 목표에 허용된 접근과 사용자 지시]', en: '[Attached by the app — access allowed for this goal and user instructions]' });
const MARKS = ['\n\n[앱이 붙인 맥락', '\n\n[Attached by the app'];
export const stripAppContext = text => MARKS.reduce((value, mark) => value.split(mark)[0], String(text ?? ''));
