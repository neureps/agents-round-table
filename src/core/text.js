// 글 다듬기 도우미 한 벌. 같은 이름이라도 결과가 다른 변형은 합치지 않고 이름으로 구분한다.
import { maskSecrets } from './diagnostics.js';
import { hash } from './util.js';

// 방해금지 기록·요청에 쓰는 한 줄 정리: 제어 문자를 공백으로, 공백을 하나로, 비밀 값을 가리고, max자로 자른다.
export const cleanLine = (value, max) => maskSecrets(String(value ?? '').replace(/[\u0000-\u001f\u007f]+/g, ' ').replace(/\s+/g, ' ').trim()).slice(0, max);
// 앞뒤 공백만 걷고 max자로 자른다(비밀 값은 가리지 않는다).
export const trimTo = (value, max) => String(value ?? '').trim().slice(0, max);
// 비밀 값을 가린 뒤 공백을 하나로 줄이고 max자로 자른다(제어 문자는 그대로 둔다).
export const oneLine = (value, max) => maskSecrets(String(value ?? '')).replace(/\s+/g, ' ').trim().slice(0, max);
// 비밀 값을 가린 뒤 비어 있지 않은 첫 줄만 max자로 자른다.
export const firstLine = (value, max) => maskSecrets(String(value ?? '')).split('\n').find(line => line.trim())?.trim().slice(0, max) ?? '';
// 글의 SHA-256(16진수). core/util.js의 hash와 같다.
export const sha256 = hash;
// 값을 JSON 글로 만든 뒤의 SHA-256. 같은 내용이면 같은 값이다.
export const shaJson = value => hash(JSON.stringify(value));

// 모델 회신에서 JSON 객체 하나를 읽는다: 맨몸 객체나 ```json 펜스 하나. 배열·원시값·못 읽는 글은 null. (core/util.js의 jsonReply와 달리 글 가운데 있는 펜스 하나도 읽는다.)
export function parseJson(text) {
  let body = String(text ?? '').trim();
  const fence = /^```(?:json)?[ \t]*\r?\n([\s\S]*?)\r?\n```$/i.exec(body);
  if (fence) body = fence[1];
  else { const inner = /```(?:json)?[ \t]*\r?\n([\s\S]*?)\r?\n```/i.exec(body);if (inner && (body.match(/```/g) || []).length === 2) body = inner[1]; }
  try { const value = JSON.parse(body);return value && typeof value === 'object' && !Array.isArray(value) ? value : null; } catch { return null; }
}
// 한국 시각(KST) 글자: 2026-11-22 10:17:55 KST. 사람이 읽는 기록과 대화 문맥이 같은 모양을 쓴다.
export const kstTime = ms => `${new Date(ms + 9 * 3600 * 1000).toISOString().replace('T', ' ').slice(0, 19)} KST`;
